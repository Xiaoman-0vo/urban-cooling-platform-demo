import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {test} from 'node:test';
import zlib from 'node:zlib';
import {createPropertyExpression, latest} from '@maplibre/maplibre-gl-style-spec';
import {decodeChunk, lzwDecode, readTiffInfo, readWindow} from '../scripts/geotiff-window.mjs';
import {GRID_SOURCE} from '../scripts/prepare-observed-lst.mjs';
import {CELL_M, WORLDPOP_SOURCE, allocatePopulation, buildPopulation, derivePopulation, georeference, nodataTest, overlapArea,
  pixelWindow, polygonArea, serializePopulation, studyCells, utmProjection} from '../scripts/prepare-population.mjs';
import {DEFAULT_LST_SCREEN, OBSERVED_LST_FILE, observedLstCollections, parseObservedLst, screenObservedLst} from '../src/observed-lst.js';
import {POPULATION_CLASSES, POPULATION_FILE, POPULATION_SHA256, formatPeople, formatPeopleTotal, gridReadout, loadPopulation,
  parsePopulation, populationClassOf, populationCollection, populationFillColor, screenGrid, withPopulation} from '../src/population.js';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const plain = value => JSON.parse(JSON.stringify(value));
const nodes = JSON.parse(read('public/data/macro_nodes.geojson').toString('utf8'));
const fileBytes = read(`public/data/${POPULATION_FILE}`);
const derived = () => JSON.parse(fileBytes.toString('utf8'));
const people = parsePopulation(derived(), nodes);
const lst = parseObservedLst(JSON.parse(read(`public/data/${OBSERVED_LST_FILE}`).toString('utf8')), nodes);

// ---- A small TIFF writer, independent of the reader under test ----

/** TIFF LZW as libtiff writes it: clear first, early width change, clear at 4094. */
function lzwEncode(bytes) {
  const out = [];
  let buffer = 0, count = 0, width = 9, table = new Map(), next = 258, current = -1;
  const put = code => {
    buffer = (buffer << width) | code; count += width;
    while (count >= 8) { out.push((buffer >>> (count - 8)) & 0xff); count -= 8; }
    buffer &= (1 << count) - 1;
  };
  const grow = () => {
    if (next === 4094) { put(256); table = new Map(); next = 258; width = 9; }
    else if (next >= 1 << width) width += 1;
  };
  put(256);
  for (const byte of bytes) {
    if (current < 0) { current = byte; continue; }
    const known = table.get(current * 256 + byte);
    if (known !== undefined) { current = known; continue; }
    put(current);
    table.set(current * 256 + byte, next++);
    grow();
    current = byte;
  }
  if (current >= 0) { put(current); next += 1; grow(); }
  put(257);
  if (count) out.push((buffer << (8 - count)) & 0xff);
  return Uint8Array.from(out);
}

const SAMPLE_SETTERS = {
  '1/8': 'setUint8', '1/16': 'setUint16', '1/32': 'setUint32', '2/8': 'setInt8', '2/16': 'setInt16', '2/32': 'setInt32',
  '3/32': 'setFloat32', '3/64': 'setFloat64',
};

function encodeChunk(host, {bits, predictor, little, compression}, columns, rows) {
  const width = bits / 8;
  let bytes = Uint8Array.from(host);
  if (predictor === 2) {
    const ints = width === 1 ? bytes : width === 2 ? new Uint16Array(bytes.buffer) : new Uint32Array(bytes.buffer);
    for (let row = 0; row < rows; row += 1) {
      for (let column = columns - 1; column > 0; column -= 1) ints[row * columns + column] -= ints[row * columns + column - 1];
    }
  }
  if (predictor === 3) {
    const planes = new Uint8Array(bytes.length);
    const rowBytes = columns * width;
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        for (let byte = 0; byte < width; byte += 1) planes[row * rowBytes + byte * columns + column] = bytes[row * rowBytes + column * width + width - 1 - byte];
      }
      for (let index = rowBytes - 1; index > 0; index -= 1) planes[row * rowBytes + index] = (planes[row * rowBytes + index] - planes[row * rowBytes + index - 1]) & 0xff;
    }
    bytes = planes;
  } else if (!little && width > 1) {
    const swapped = new Uint8Array(bytes.length);
    for (let index = 0; index < bytes.length; index += width) {
      for (let byte = 0; byte < width; byte += 1) swapped[index + byte] = bytes[index + width - 1 - byte];
    }
    bytes = swapped;
  }
  if (compression === 5) return lzwEncode(bytes);
  if (compression === 8) return new Uint8Array(zlib.deflateSync(bytes));
  if (compression === 50000) return new Uint8Array(zlib.zstdCompressSync(bytes));
  return bytes;
}

function encodeValues(type, values, little) {
  if (type === 2) return new Uint8Array(Buffer.from(`${values}\0`, 'latin1'));
  const size = {3: 2, 4: 4, 12: 8, 16: 8}[type];
  const view = new DataView(new ArrayBuffer(values.length * size));
  values.forEach((value, index) => {
    if (type === 3) view.setUint16(index * size, value, little);
    else if (type === 4) view.setUint32(index * size, value, little);
    else if (type === 12) view.setFloat64(index * size, value, little);
    else view.setBigUint64(index * size, BigInt(value), little);
  });
  return new Uint8Array(view.buffer);
}

/** A single-band GeoTIFF in memory, IFD written last as GDAL does for large files. */
function buildTiff({big = false, little = true, width, height, values, bits = 32, format = 3, compression = 1, predictor = 1,
  tile = null, rowsPerStrip = 4, west = 104, north = 31, step = 1 / 1200, rasterType = 1, epsg = 4326, nodata = '-99999'}) {
  const size = bits / 8;
  const [chunkWidth, chunkHeight] = tile ?? [width, rowsPerStrip];
  const across = Math.ceil(width / chunkWidth), down = Math.ceil(height / chunkHeight);
  const chunks = [];
  for (let chunkRow = 0; chunkRow < down; chunkRow += 1) {
    for (let chunkCol = 0; chunkCol < across; chunkCol += 1) {
      const rows = tile ? chunkHeight : Math.min(chunkHeight, height - chunkRow * chunkHeight);
      const host = new DataView(new ArrayBuffer(chunkWidth * rows * size));
      for (let row = 0; row < rows; row += 1) {
        for (let column = 0; column < chunkWidth; column += 1) {
          const y = chunkRow * chunkHeight + row, x = chunkCol * chunkWidth + column;
          host[SAMPLE_SETTERS[`${format}/${bits}`]]((row * chunkWidth + column) * size, y < height && x < width ? values[y * width + x] : 0, true);
        }
      }
      chunks.push(encodeChunk(new Uint8Array(host.buffer), {bits, predictor, little, compression}, chunkWidth, rows));
    }
  }
  const head = big ? 16 : 8;
  let offset = head;
  const offsets = chunks.map(chunk => { const at = offset; offset += chunk.length; return at; });
  const offsetType = big ? 16 : 4;
  const tags = [
    [256, 4, [width]], [257, 4, [height]], [258, 3, [bits]], [259, 3, [compression]], [262, 3, [1]], [277, 3, [1]],
    [284, 3, [1]], [317, 3, [predictor]], [339, 3, [format]],
    ...(tile ? [[322, 3, [chunkWidth]], [323, 3, [chunkHeight]], [324, offsetType, offsets], [325, 4, chunks.map(chunk => chunk.length)]]
      : [[273, offsetType, offsets], [278, 3, [rowsPerStrip]], [279, 4, chunks.map(chunk => chunk.length)]]),
    [33550, 12, [step, step, 0]], [33922, 12, [0, 0, 0, west, north, 0]],
    [34735, 3, [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, rasterType, 2048, 0, 1, epsg]],
    ...(nodata == null ? [] : [[42113, 2, nodata]]),
  ].sort((a, b) => a[0] - b[0]);
  const blobs = [];
  const entries = tags.map(([tag, type, values]) => {
    const data = encodeValues(type, values, little);
    const count = type === 2 ? data.length : values.length;
    if (data.length <= (big ? 8 : 4)) return {tag, type, count, data};
    const at = offset; blobs.push(data); offset += data.length;
    if (offset % 2) { blobs.push(new Uint8Array(1)); offset += 1; }
    return {tag, type, count, at};
  });
  const entrySize = big ? 20 : 12;
  const ifd = new Uint8Array((big ? 8 : 2) + entries.length * entrySize + (big ? 8 : 4));
  const view = new DataView(ifd.buffer);
  if (big) view.setBigUint64(0, BigInt(entries.length), little); else view.setUint16(0, entries.length, little);
  entries.forEach(({tag, type, count, data, at}, index) => {
    const base = (big ? 8 : 2) + index * entrySize;
    view.setUint16(base, tag, little); view.setUint16(base + 2, type, little);
    if (big) view.setBigUint64(base + 4, BigInt(count), little); else view.setUint32(base + 4, count, little);
    const slot = base + (big ? 12 : 8);
    if (data) ifd.set(data, slot);
    else if (big) view.setBigUint64(slot, BigInt(at), little);
    else view.setUint32(slot, at, little);
  });
  const header = new Uint8Array(head);
  const headView = new DataView(header.buffer);
  header[0] = header[1] = little ? 0x49 : 0x4d;
  headView.setUint16(2, big ? 43 : 42, little);
  if (big) { headView.setUint16(4, 8, little); headView.setBigUint64(8, BigInt(offset), little); }
  else headView.setUint32(4, offset, little);
  return Buffer.concat([header, ...chunks, ...blobs, ifd]);
}

/** FileHandle stand-in over bytes in memory. */
const memoryHandle = bytes => ({
  async read(buffer, offset, length, position) {
    const end = Math.min(bytes.length, position + length);
    if (end <= position) return {bytesRead: 0};
    bytes.copy(buffer, offset, position, end);
    return {bytesRead: end - position};
  },
});

function pseudoRandom(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
}

async function roundTrip(options, window) {
  const handle = memoryHandle(buildTiff(options));
  const info = await readTiffInfo(handle);
  const got = await readWindow(handle, info, window);
  const expected = [];
  for (let row = window.row0; row < window.row0 + window.rows; row += 1) {
    for (let column = window.col0; column < window.col0 + window.columns; column += 1) expected.push(options.values[row * options.width + column]);
  }
  return {info, got: [...got], expected};
}

test('reader decodes strips and tiles, classic and BigTIFF, both byte orders and every supported codec', async () => {
  const random = pseudoRandom(7);
  const floats = (count, scale = 400) => Array.from({length: count}, () => Math.fround(random() * scale));
  const cases = [
    {name: 'classic LE strips, uncompressed', width: 13, height: 11, rowsPerStrip: 3, values: floats(143),
      window: {col0: 2, row0: 1, columns: 9, rows: 8}},
    {name: 'BigTIFF LE tiles, deflate, float predictor', big: true, width: 21, height: 19, tile: [8, 8], compression: 8, predictor: 3,
      values: floats(399), window: {col0: 5, row0: 3, columns: 14, rows: 13}},
    {name: 'BigTIFF BE tiles, LZW, integer predictor', big: true, little: false, width: 40, height: 33, tile: [16, 16], compression: 5,
      predictor: 2, bits: 16, format: 1, values: Array.from({length: 1320}, () => Math.floor(random() * 65535)),
      window: {col0: 0, row0: 10, columns: 40, rows: 23}},
    {name: 'classic BE strips, LZW past table resets, float predictor', little: false, width: 128, height: 128, rowsPerStrip: 64,
      compression: 5, predictor: 3, values: floats(16384, 1e6), window: {col0: 30, row0: 60, columns: 70, rows: 9}},
    {name: 'BigTIFF LE tiles, LZW, integer predictor on float32 (the WorldPop layout)', big: true, width: 37, height: 29, tile: [16, 16],
      compression: 5, predictor: 2, values: floats(1073), window: {col0: 3, row0: 4, columns: 30, rows: 25}},
    {name: 'classic LE strips, LZW, signed integers', width: 30, height: 9, rowsPerStrip: 9, compression: 5, bits: 32, format: 2,
      values: Array.from({length: 270}, () => Math.floor(random() * 2e9) - 1e9), window: {col0: 1, row0: 2, columns: 28, rows: 7}},
    ...(typeof zlib.zstdCompressSync === 'function' ? [{name: 'classic LE tiles, zstd, integer predictor', width: 20, height: 20,
      tile: [16, 16], compression: 50000, predictor: 2, bits: 32, format: 1, values: Array.from({length: 400}, (_, index) => index * 977),
      window: {col0: 10, row0: 10, columns: 10, rows: 10}}] : []),
  ];
  for (const {name, window, ...options} of cases) {
    const {got, expected} = await roundTrip(options, window);
    assert.deepEqual(got, expected, name);
  }
  const handle = memoryHandle(buildTiff({big: true, width: 21, height: 19, tile: [8, 8], compression: 8, predictor: 3, values: floats(399)}));
  const info = await readTiffInfo(handle);
  assert.equal(info.bigTiff, true); assert.equal(info.tiled, true); assert.equal(info.chunksAcross, 3);
  assert.equal(info.nodata, '-99999'); assert.equal(info.geoKeys.get(2048), 4326); assert.equal(info.geoKeys.get(1025), 1);
  assert.deepEqual(info.pixelScale, [1 / 1200, 1 / 1200, 0]); assert.deepEqual(info.tiepoint, [0, 0, 0, 104, 31, 0]);
  await assert.rejects(readWindow(handle, info, {col0: 15, row0: 0, columns: 7, rows: 2}), /outside the image/);
});

test('reader refuses what it cannot decode instead of guessing', async () => {
  const values = Array.from({length: 16}, (_, index) => index);
  await assert.rejects(readTiffInfo(memoryHandle(buildTiff({width: 4, height: 4, values, compression: 7}))), /compression 7 is not supported/);
  const plain = buildTiff({width: 4, height: 4, values});
  await assert.rejects(readTiffInfo(memoryHandle(Buffer.concat([Buffer.from('XX'), plain.subarray(2)]))), /not a TIFF/);
  assert.throws(() => decodeChunk(Buffer.alloc(8), {compression: 1, predictor: 3, bitsPerSample: 16, sampleFormat: 1, littleEndian: true}, 4, 1),
    /predictor 3 is for floating-point/);
  assert.throws(() => lzwDecode(Uint8Array.from([0x80, 0x7f, 0xff])), /corrupt LZW/);
});

// ---- Area-weighted allocation ----

const projection = utmProjection();
const block = (east, north, size) => {
  const cells = [];
  for (let e = east; e < east + size; e += 1) for (let n = north; n < north + size; n += 1) cells.push({grid_id: `E${e}_N${n}`, e_cell: e, n_cell: n});
  return cells.sort((a, b) => a.grid_id < b.grid_id ? -1 : 1);
};
const GEO = {west: 103.5, north: 31.5, sx: 1 / 1200, sy: 1 / 1200, rasterType: 'PixelIsArea'};
const pixelAreas = window => {
  const areas = [];
  for (let r = 0; r < window.rows; r += 1) {
    for (let c = 0; c < window.columns; c += 1) {
      const corner = (dr, dc) => projection.forward([GEO.west + (window.col0 + c + dc) * GEO.sx, GEO.north - (window.row0 + r + dr) * GEO.sy]);
      areas.push(polygonArea([corner(0, 0), corner(0, 1), corner(1, 1), corner(1, 0)]));
    }
  }
  return areas;
};

test('overlap areas clip convex polygons against a cell square', () => {
  assert.equal(overlapArea([[10, 10], [20, 10], [20, 20], [10, 20]], 0, 0, 100), 100);
  assert.equal(overlapArea([[-10, -10], [10, -10], [10, 10], [-10, 10]], 0, 0, 100), 100);
  assert.equal(overlapArea([[200, 0], [300, 0], [300, 100]], 0, 0, 100), 0);
  // A square turned 45° around the cell corner: a quarter lies inside.
  const diamond = [[0, -10], [10, 0], [0, 10], [-10, 0]];
  assert.ok(Math.abs(overlapArea(diamond, 0, 0, 100) - polygonArea(diamond) / 4) < 1e-9);
});

test('uniform density gives every cell density × area and the two cross-checks agree', () => {
  const cells = block(4100, 33900, 4);
  const window = pixelWindow(cells, GEO, projection, {width: 1e6, height: 1e6});
  const areas = pixelAreas(window);
  const density = 0.05;
  const values = Float64Array.from(areas, area => density * area);
  const result = allocatePopulation({cells, geo: GEO, window, values, isNodata: nodataTest('-99999'), projection, supersample: 10});
  for (const cell of result.cells) {
    assert.ok(Math.abs(cell.people - density * CELL_M * CELL_M) < 1e-6, cell.grid_id);
    assert.ok(Math.abs(cell.settled - CELL_M * CELL_M) < 1e-6);
  }
  assert.ok(result.checks.max_cell_tiling_error_m2 < 1e-6);
  assert.ok(result.checks.max_pixel_share_allocated <= 1 + 1e-9);
  assert.ok(result.checks.point_sampling.max_abs_cell_difference < 1e-6);
  assert.equal(result.window.positive_pixels, values.length);
});

test('a pixel inside the block is conserved exactly and nodata adds no people', () => {
  const cells = block(4100, 33900, 4);
  const window = pixelWindow(cells, GEO, projection, {width: 1e6, height: 1e6});
  const values = new Float64Array(window.columns * window.rows).fill(-99999);
  // The pixel holding the block centre lies wholly inside the 400 m block.
  const [lon, lat] = projection.inverse([4102 * CELL_M, 33902 * CELL_M]);
  const column = Math.floor((lon - GEO.west) / GEO.sx) - window.col0;
  const row = Math.floor((GEO.north - lat) / GEO.sy) - window.row0;
  values[row * window.columns + column] = 123.4;
  const result = allocatePopulation({cells, geo: GEO, window, values, isNodata: nodataTest('-99999'), projection, supersample: 10});
  const total = result.cells.reduce((sum, cell) => sum + cell.people, 0);
  assert.ok(Math.abs(total - 123.4) < 1e-9);
  assert.ok(result.cells.filter(cell => cell.people > 0).length >= 1);
  assert.ok(result.cells.every(cell => cell.settled < CELL_M * CELL_M));
  assert.equal(result.window.nodata_pixels, values.length - 1);
  assert.equal(result.checks.pixel_centre_assignment.total, 123.4);
  assert.throws(() => allocatePopulation({cells, geo: GEO, window, values: Float64Array.of(1), isNodata: Number.isNaN, projection}), /window size/);
  values[0] = -5;
  assert.throws(() => allocatePopulation({cells, geo: GEO, window, values, isNodata: nodataTest('-99999'), projection}), /Unexpected raster value -5/);
});

test('georeference, nodata and grid checks reject what the method does not assume', () => {
  const keys = (model, type, epsg) => new Map([[1024, model], [1025, type], [2048, epsg]]);
  const info = {geoKeys: keys(2, 1, 4326), pixelScale: [1 / 1200, 1 / 1200, 0], tiepoint: [0, 0, 0, 73, 54, 0]};
  assert.deepEqual(georeference(info), {west: 73, north: 54, sx: 1 / 1200, sy: 1 / 1200, rasterType: 'PixelIsArea'});
  const point = georeference({...info, geoKeys: keys(2, 2, 4326)});
  assert.ok(Math.abs(point.west - (73 - 0.5 / 1200)) < 1e-12 && Math.abs(point.north - (54 + 0.5 / 1200)) < 1e-12);
  assert.throws(() => georeference({...info, geoKeys: keys(2, 1, 4490)}), /EPSG:4326/);
  assert.throws(() => georeference({...info, pixelScale: [1 / 120, 1 / 120, 0]}), /3 arc-seconds/);
  assert.equal(nodataTest('-99999')(-99999), true); assert.equal(nodataTest('-99999')(0), false);
  assert.equal(nodataTest('nan')(NaN), true); assert.equal(nodataTest(null)(-99999), false);
  const cell = (east, north, shift = 0) => ({type: 'Feature', properties: {grid_id: `E${east}_N${north}`, e_cell: east, n_cell: north, role: 'inside_full'},
    geometry: {type: 'Polygon', coordinates: [[[east, north], [east + 1, north], [east + 1, north + 1], [east, north + 1], [east, north]]
      .map(([x, y]) => projection.inverse([x * CELL_M + shift, y * CELL_M]))]}});
  assert.deepEqual(studyCells({features: [cell(4101, 33900), cell(4100, 33900)]}, projection).map(item => item.grid_id), ['E4100_N33900', 'E4101_N33900']);
  assert.throws(() => studyCells({features: [cell(4100, 33900, 1)]}, projection), /not the 100 m UTM 48N square/);
  assert.throws(() => studyCells({features: [cell(4100, 33900), cell(4100, 33900)]}, projection), /repeated/);
});

// ---- The committed derived file and its use on the page ----

test('committed population file matches its pinned hash, source raster and grid, and records its self-checks', () => {
  assert.equal(sha256(fileBytes), POPULATION_SHA256);
  const value = derived();
  assert.deepEqual([value.source.url, value.source.bytes, value.source.sha256, value.source.doi, value.source.license],
    [WORLDPOP_SOURCE.url, 927765329, '4bbca922fc1973ced8763dd5282e8b3d792e1b93b27a5015f62a75f116cfba57', '10.5258/SOTON/WP00839', 'CC BY 4.0']);
  assert.deepEqual([value.source.raster.compression, value.source.raster.predictor, value.source.raster.layout, value.source.raster.nodata],
    ['lzw', 2, 'tiles 512×512', '-99999']);
  assert.equal(value.grid.sha256, sha256(read(GRID_SOURCE.path)));
  assert.deepEqual([value.modelled_estimate, value.residential_not_daytime, value.scientifically_adopted, value.used_by_agent_equity_tool],
    [true, true, false, false]);
  assert.equal(people.cells.length, 5871);
  assert.deepEqual(plain(people.meta.summary), {total:1650875.3, min:8, q1:242.1, median:282.2, q3:329.5, max:456.1, cells_below_one:0});
  // Self-checks of the derivation: cells fully tiled, no pixel over-allocated, sampling agrees.
  assert.ok(value.checks.max_cell_tiling_error_m2 < 1e-6);
  assert.ok(value.checks.max_pixel_share_allocated <= 1 + 1e-9);
  assert.ok(Math.abs(value.checks.point_sampling.total - value.checks.area_weighted_total) < 100);
  assert.ok(Math.abs(value.checks.area_weighted_total - people.meta.summary.total) <= 0.05 * people.cells.length);
  assert.deepEqual([value.source.window.nodata_pixels, value.source.window.positive_pixels], [10, 10894]);
  assert.equal(people.byId.get('E4125_N33891').population, 114.9);
});

test('parser rejects any altered row, declaration or count', () => {
  const outer = nodes.features.find(feature => feature.properties.role === 'boundary_intersect').properties.grid_id;
  const cases = {
    duplicate: value => { value.rows.splice(1, 0, value.rows[0]); },
    unsorted: value => { [value.rows[0], value.rows[1]] = [value.rows[1], value.rows[0]]; },
    unknownGrid: value => { value.rows[0][0] = 'E0001_N00001'; },
    outsideCell: value => { value.rows[0][0] = outer; value.rows.sort((a, b) => a[0] < b[0] ? -1 : 1); },
    negative: value => { value.rows[0][1] = -1; },
    notNumber: value => { value.rows[0][1] = '12'; },
    settledShare: value => { value.rows[0][2] = 50.5; },
    settledOver: value => { value.rows[0][2] = 101; },
    fieldOrder: value => { value.fields = [...value.fields].reverse(); },
    notModelled: value => { value.modelled_estimate = false; },
    daytime: value => { value.residential_not_daytime = false; },
    adopted: value => { value.scientifically_adopted = true; },
    agentUse: value => { value.used_by_agent_equity_tool = true; },
    doi: value => { value.source.doi = '10.5258/SOTON/WP00000'; },
    sourceHash: value => { value.source.sha256 = 'unknown'; },
    summary: value => { value.summary.total += 1; },
    missingRow: value => { value.rows.pop(); value.summary = undefined; },
    version: value => { value.version = 'population-worldpop-r2025a-2022-v2'; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const value = derived(); change(value);
    assert.throws(() => parsePopulation(value, nodes), /人口资料未通过核对/, name);
  }
});

test('loader refuses bytes that differ from the pinned hash and keeps load failures readable', async () => {
  const digest = async bytes => sha256(bytes);
  const respond = bytes => async () => ({ok:true, arrayBuffer:async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)});
  assert.equal((await loadPopulation('x', nodes, {fetchImpl:respond(fileBytes), digest})).cells.length, 5871);
  const altered = Buffer.from(fileBytes.toString('utf8').replace('"E4125_N33891",114.9', '"E4125_N33891",115'));
  await assert.rejects(loadPopulation('x', nodes, {fetchImpl:respond(altered), digest}), /登记哈希不一致/);
  await assert.rejects(loadPopulation('x', nodes, {fetchImpl:async () => ({ok:false}), digest}), /尚未准备完成/);
});

test('map collections reuse the grid geometry and put observed temperature beside residents without merging them', () => {
  const before = JSON.stringify(nodes);
  const collection = populationCollection(people, nodes, lst);
  assert.equal(collection.features.length, 5871);
  const byId = new Map(nodes.features.map(feature => [feature.properties.grid_id, feature]));
  for (const feature of collection.features) assert.equal(feature.geometry, byId.get(feature.properties.grid_id).geometry);
  assert.equal(collection.features.filter(feature => 'lst_c' in feature.properties).length, 5059);
  assert.ok(collection.features.every(feature => Object.keys(feature.properties).every(key => !/score|index|weight|rank/i.test(key))));
  const cells = observedLstCollections(lst, nodes).cells;
  const enriched = withPopulation(cells, people);
  assert.notEqual(enriched, cells);
  assert.ok(enriched.features.every((feature, index) => feature.geometry === cells.features[index].geometry
    && feature.properties.population === people.byId.get(feature.properties.grid_id).population));
  assert.ok(cells.features.every(feature => !('population' in feature.properties)), 'inputs are not changed');
  assert.equal(withPopulation(cells, null), cells);
  assert.deepEqual(plain(populationCollection(null, nodes, lst)), {type:'FeatureCollection', features:[]});
  assert.equal(JSON.stringify(nodes), before);
});

test('screening adds an optional resident minimum, sums the matched estimates and never scores', () => {
  const base = screenObservedLst(lst, DEFAULT_LST_SCREEN);
  const open = screenGrid(lst, people, {...DEFAULT_LST_SCREEN, minPopulation:''});
  assert.deepEqual([open.valid, open.count, open.matches, open.minPopulation, open.problem], [true, 212, base.matches, null, null]);
  assert.equal(open.people, base.matches.reduce((sum, cell) => sum + people.byId.get(cell.grid_id).population, 0));
  assert.equal(Math.round(open.people), 56265);
  const dense = screenGrid(lst, people, {...DEFAULT_LST_SCREEN, minPopulation:'300'});
  assert.equal(dense.count, base.matches.filter(cell => people.byId.get(cell.grid_id).population >= 300).length);
  assert.equal(dense.count, 61); assert.equal(dense.share, 61 / 5059);
  assert.ok(dense.matches.every((cell, index) => index === 0 || dense.matches[index - 1].lst_c >= cell.lst_c), 'still hottest first');
  assert.equal(screenGrid(lst, null, {...DEFAULT_LST_SCREEN, minPopulation:''}).people, null);
  assert.equal(screenGrid(lst, null, {...DEFAULT_LST_SCREEN, minPopulation:'10'}).problem, 'population_unavailable');
  assert.equal(screenGrid(lst, people, {...DEFAULT_LST_SCREEN, minPopulation:'abc'}).problem, 'population_threshold');
  assert.equal(screenGrid(lst, people, {...DEFAULT_LST_SCREEN, minLst:''}).problem, 'thresholds');
  assert.equal(screenGrid(null, people, DEFAULT_LST_SCREEN).valid, false);
  for (const result of [open, dense]) assert.ok(result.matches.every(cell => Object.keys(cell).every(key => !/score|weight|rank/i.test(key))));
});

test('classes are one validated blue ramp and the map expression draws the legend classes', () => {
  assert.deepEqual(POPULATION_CLASSES.map(item => item.min), [0, 150, 200, 250, 300, 350]);
  const oklabL = hex => {
    const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  };
  const lightness = POPULATION_CLASSES.map(item => oklabL(item.color));
  assert.ok(lightness.every((value, index) => index === 0 || value - lightness[index - 1] >= 0.06), String(lightness));
  const expression = createPropertyExpression(populationFillColor(), 'paint.fill-color', latest.paint_fill['fill-color']);
  assert.equal(expression.result, 'success');
  for (const value of [0, 8, 149.9, 150, 199.9, 200, 282.2, 300, 349.9, 350, 456.1, 1000]) {
    const color = expression.value.evaluate({zoom:12}, {type:3, properties:{population:value}});
    const hex = `#${[color.r, color.g, color.b].map(channel => Math.round(channel * 255).toString(16).padStart(2, '0')).join('')}`;
    assert.equal(hex, populationClassOf(value).color, String(value));
  }
  assert.equal(populationClassOf(-1), POPULATION_CLASSES[0]); assert.equal(populationClassOf(NaN), null);
  // Every class holds part of the study area, so the legend never shows an empty step.
  const counts = POPULATION_CLASSES.map(item => people.cells.filter(cell => populationClassOf(cell.population) === item).length);
  assert.deepEqual(counts, [366, 394, 937, 2053, 1124, 997]);
});

test('formatting keeps under-one apart from zero and rounds sums so they do not read as counts', () => {
  assert.deepEqual([0, 0.4, 0.95, 42.4, 456.1, NaN].map(formatPeople), ['0 人', '不足 1 人', '不足 1 人', '约 42 人', '约 456 人', '—']);
  assert.deepEqual([56265, 1234, 999.6, 1650875.3, null].map(formatPeopleTotal), ['约 5.6 万人', '约 1,200 人', '约 1,000 人', '约 165.1 万人', '—']);
  const cell = people.byId.get('E4125_N33891');
  const lines = gridReadout({grid_id:cell.grid_id, population:cell.population, settled_pct:cell.settled_pct, lst_c:33.567}, lst.meta.scene, 'population');
  assert.deepEqual(lines, [['strong', '约 115 人'], ['span', '居住人口估算 · WorldPop 2022'], ['span', 'E4125_N33891'], ['span', '当天地表温度 33.6 ℃']]);
  assert.deepEqual(gridReadout({grid_id:'E4125_N33891', population:12, settled_pct:60}, lst.meta.scene, 'population').slice(3),
    [['span', '约 40% 面积在 WorldPop 中无值，未分人口'], ['span', '当天无地表温度数据']]);
});

test('agent tools do not read the population layer and the equity tool still reports it unavailable', () => {
  for (const name of readdirSync(new URL('../server', import.meta.url)).filter(name => /\.m?js$/.test(name))) {
    const text = read(`server/${name}`).toString('utf8');
    assert.ok(!text.includes(POPULATION_FILE) && !text.includes('population.js'), name);
  }
  assert.match(read('server/equity-accessibility.mjs').toString('utf8'), /status: 'unavailable_missing_population_layer'/);
});

test('derivation refuses a grid or raster that differs from the pinned bytes', async () => {
  assert.throws(() => buildPopulation({info:{}, geo:{}, window:{}, values:[], gridBytes:Buffer.from('{}'), sourceSha256:WORLDPOP_SOURCE.sha256}), /grid hash/);
  assert.throws(() => buildPopulation({info:{}, geo:{}, window:{}, values:[], gridBytes:read(GRID_SOURCE.path), sourceSha256:'0'.repeat(64)}), /pinned WorldPop SHA-256/);
  await assert.rejects(derivePopulation(new URL('../package.json', import.meta.url), read(GRID_SOURCE.path)), /expected 927765329/);
});

test('derivation reproduces the committed file byte for byte from the WorldPop raster', async t => {
  const source = process.env.URBANCOOL_WORLDPOP_TIF;
  if (!source) {
    t.skip('set URBANCOOL_WORLDPOP_TIF to the downloaded chn_pop_2022_CN_100m_R2025A_v1.tif to run this check');
    return;
  }
  const text = serializePopulation(await derivePopulation(source, read(GRID_SOURCE.path)));
  assert.equal(sha256(Buffer.from(text)), POPULATION_SHA256);
});

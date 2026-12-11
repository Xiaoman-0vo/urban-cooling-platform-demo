#!/usr/bin/env node
/**
 * Derive public/data/population_worldpop_2022_100m.json from the WorldPop
 * R2025A constrained 2022 raster for China.
 *
 *   curl -O https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A/2022/CHN/v1/100m/constrained/chn_pop_2022_CN_100m_R2025A_v1.tif
 *   node scripts/prepare-population.mjs --source chn_pop_2022_CN_100m_R2025A_v1.tif
 *
 * The raster counts residents per 3 arc-second pixel (about 80 × 92 m here).
 * Each 100 m study cell receives every overlapping pixel's count in
 * proportion to the overlap area, measured in the grid's own UTM 48N plane,
 * so pixel totals are conserved. Pixels without a value (outside mapped
 * settlement in the constrained product) add no people. The result is a
 * modelled residential estimate, never a count of people present in daytime.
 */
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import proj4 from 'proj4';
import {COMPRESSION_NAMES, openGeoTiff} from './geotiff-window.mjs';
import {GRID_SOURCE} from './prepare-observed-lst.mjs';
import {POPULATION_FIELDS, POPULATION_FILE, POPULATION_SCHEMA, POPULATION_VERSION, parsePopulation,
  populationSummary} from '../src/population.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORLDPOP_SOURCE = Object.freeze({
  url: 'https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A/2022/CHN/v1/100m/constrained/chn_pop_2022_CN_100m_R2025A_v1.tif',
  file: 'chn_pop_2022_CN_100m_R2025A_v1.tif',
  bytes: 927765329,
  sha256: '4bbca922fc1973ced8763dd5282e8b3d792e1b93b27a5015f62a75f116cfba57',
  http_last_modified: 'Wed, 16 Jul 2025 22:02:46 GMT',
  http_etag: '"374c9351-63a130d882273"',
  dataset: 'WorldPop Global2 constrained population counts, 3 arc-second, R2025A v1, year 2022, China',
  doi: '10.5258/SOTON/WP00839',
  license: 'CC BY 4.0',
  citation: 'Bondarenko M., Priyatikanto R., Tejedor-Garavito N., Zhang W., McKeen T., Cunningham A., Woods T., Hilton J., Cihan D., Nosatiuk B., Brinkhoff T., Tatem A., Sorichetta A. 2025. Constrained estimates of 2015-2030 total number of people per grid square at a resolution of 3 arc (approximately 100m at the equator) R2025A version v1. Global Demographic Data Project - Funded by The Bill and Melinda Gates Foundation (INV-045237). WorldPop - School of Geography and Environmental Science, University of Southampton. DOI:10.5258/SOTON/WP00839',
});
export const UTM_48N = '+proj=utm +zone=48 +datum=WGS84 +units=m +no_defs';
export const CELL_M = 100;
const ARC_SECONDS_3 = 3 / 3600;
const SUPERSAMPLE = 20;
const fail = message => { throw new Error(message); };
const hex = bytes => createHash('sha256').update(bytes).digest('hex');

export function utmProjection() {
  const converter = proj4('EPSG:4326', UTM_48N);
  return {forward: point => converter.forward(point), inverse: point => converter.inverse(point)};
}

/**
 * Inside cells of the study grid, sorted by id, after checking that every
 * ring is the 100 m UTM square its indices name. The method depends on it.
 */
export function studyCells(nodes, projection, tolerance = 0.01) {
  const cells = [];
  const ids = new Set();
  for (const feature of nodes?.features ?? []) {
    const properties = feature?.properties;
    if (properties?.role !== 'inside_full') continue;
    const {grid_id: id, e_cell: east, n_cell: north} = properties;
    if (id !== `E${east}_N${north}` || ids.has(id)) fail(`Grid ${id} has inconsistent or repeated indices`);
    ids.add(id);
    const ring = feature.geometry?.type === 'Polygon' ? feature.geometry.coordinates[0] : null;
    if (!Array.isArray(ring) || ring.length !== 5) fail(`Grid ${id} is not a four-corner polygon`);
    const corners = [[east, north], [east + 1, north], [east + 1, north + 1], [east, north + 1]].map(([x, y]) => [x * CELL_M, y * CELL_M]);
    for (const vertex of ring.slice(0, 4)) {
      const [x, y] = projection.forward(vertex);
      if (!corners.some(([cx, cy]) => Math.hypot(x - cx, y - cy) <= tolerance)) fail(`Grid ${id} is not the 100 m UTM 48N square of its indices`);
    }
    cells.push({grid_id: id, e_cell: east, n_cell: north});
  }
  if (!cells.length) fail('The grid has no inside cells');
  return cells.sort((a, b) => a.grid_id < b.grid_id ? -1 : 1);
}

/** Pixel-edge georeference of a north-up EPSG:4326 raster. */
export function georeference(info) {
  const keys = info.geoKeys;
  if (keys.get(1024) !== 2 || keys.get(2048) !== 4326) fail('The raster is not in geographic WGS 84 (EPSG:4326)');
  const rasterType = keys.get(1025) ?? 1;
  const [sx, sy] = info.pixelScale ?? [];
  const [i, j, , lon, lat] = info.tiepoint ?? [];
  if (!(sx > 0 && sy > 0) || i !== 0 || j !== 0 || !Number.isFinite(lon) || !Number.isFinite(lat)) fail('The raster has no simple north-up georeference');
  if (Math.abs(sx - ARC_SECONDS_3) > 1e-9 || Math.abs(sy - ARC_SECONDS_3) > 1e-9) fail(`Pixel size ${sx} × ${sy} degrees is not 3 arc-seconds`);
  if (rasterType !== 1 && rasterType !== 2) fail(`Unknown raster type ${rasterType}`);
  // PixelIsPoint ties the centre of the first pixel; move to its outer corner.
  const shift = rasterType === 2 ? 0.5 : 0;
  return {west: lon - shift * sx, north: lat + shift * sy, sx, sy, rasterType: rasterType === 2 ? 'PixelIsPoint' : 'PixelIsArea'};
}

/** Nodata test for the raster's GDAL_NODATA text; NaN is always nodata. */
export function nodataTest(text) {
  if (text == null) return Number.isNaN;
  const value = /^nan$/i.test(text) ? NaN : Number(text);
  if (!Number.isNaN(value) && !Number.isFinite(value)) fail(`Unreadable nodata value ${text}`);
  return Number.isNaN(value) ? Number.isNaN : number => Number.isNaN(number) || number === value || Math.fround(number) === Math.fround(value);
}

/** Pixel window covering every cell plus a margin, in raster row/column units. */
export function pixelWindow(cells, geo, projection, size, margin = 2) {
  let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
  for (const {e_cell: e, n_cell: n} of cells) {
    for (const [x, y] of [[e, n], [e + 1, n], [e + 1, n + 1], [e, n + 1]]) {
      const [lon, lat] = projection.inverse([x * CELL_M, y * CELL_M]);
      west = Math.min(west, lon); east = Math.max(east, lon); south = Math.min(south, lat); north = Math.max(north, lat);
    }
  }
  const col0 = Math.floor((west - geo.west) / geo.sx) - margin;
  const col1 = Math.floor((east - geo.west) / geo.sx) + margin;
  const row0 = Math.floor((geo.north - north) / geo.sy) - margin;
  const row1 = Math.floor((geo.north - south) / geo.sy) + margin;
  if (col0 < 0 || row0 < 0 || col1 >= size.width || row1 >= size.height) fail('The study grid is not inside the raster');
  return {col0, row0, columns: col1 - col0 + 1, rows: row1 - row0 + 1};
}

function clip(polygon, axis, bound, keepAbove) {
  const result = [];
  for (let index = 0; index < polygon.length; index += 1) {
    const current = polygon[index];
    const previous = polygon[(index + polygon.length - 1) % polygon.length];
    const inside = keepAbove ? current[axis] >= bound : current[axis] <= bound;
    const wasInside = keepAbove ? previous[axis] >= bound : previous[axis] <= bound;
    if (inside !== wasInside) {
      const t = (bound - previous[axis]) / (current[axis] - previous[axis]);
      const other = 1 - axis;
      const point = [];
      point[axis] = bound;
      point[other] = previous[other] + t * (current[other] - previous[other]);
      result.push(point);
    }
    if (inside) result.push(current);
  }
  return result;
}

/** Shoelace area, taken about the first vertex: UTM metres are large numbers. */
export function polygonArea(points) {
  if (points.length < 3) return 0;
  const [ox, oy] = points[0];
  let twice = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    const [x1, y1] = points[index];
    const [x2, y2] = points[index + 1];
    twice += (x1 - ox) * (y2 - oy) - (x2 - ox) * (y1 - oy);
  }
  return Math.abs(twice) / 2;
}

/**
 * Area of a convex polygon inside an axis-aligned square (Sutherland–Hodgman).
 * Coordinates move to the square's corner first so rounding stays far below a
 * square millimetre.
 */
export function overlapArea(polygon, x0, y0, size) {
  let points = polygon.map(([x, y]) => [x - x0, y - y0]);
  points = clip(points, 0, 0, true);
  if (points.length) points = clip(points, 0, size, false);
  if (points.length) points = clip(points, 1, 0, true);
  if (points.length) points = clip(points, 1, size, false);
  return points.length >= 3 ? polygonArea(points) : 0;
}

const quantile = (sorted, p) => {
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
};

/**
 * Area-weighted residents per cell, plus two independent cross-checks:
 * K × K point sampling of the same densities, and whole-pixel assignment
 * by pixel centre (a sensitivity measure, not a better answer).
 */
export function allocatePopulation({cells, geo, window, values, isNodata, projection, supersample = SUPERSAMPLE}) {
  const {col0, row0, columns, rows} = window;
  if (values.length !== columns * rows) fail('Window values do not match the window size');
  const vertices = new Float64Array((columns + 1) * (rows + 1) * 2);
  for (let r = 0; r <= rows; r += 1) {
    for (let c = 0; c <= columns; c += 1) {
      const [x, y] = projection.forward([geo.west + (col0 + c) * geo.sx, geo.north - (row0 + r) * geo.sy]);
      const at = (r * (columns + 1) + c) * 2;
      vertices[at] = x; vertices[at + 1] = y;
    }
  }
  const vertex = (r, c) => { const at = (r * (columns + 1) + c) * 2; return [vertices[at], vertices[at + 1]]; };
  const quads = new Array(columns * rows);
  const quadArea = new Float64Array(columns * rows);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < columns; c += 1) {
      const quad = [vertex(r, c), vertex(r, c + 1), vertex(r + 1, c + 1), vertex(r + 1, c)];
      quads[r * columns + c] = quad;
      quadArea[r * columns + c] = polygonArea(quad);
    }
  }
  let nodataPixels = 0, zeroPixels = 0, positivePixels = 0;
  for (const value of values) {
    if (isNodata(value)) nodataPixels += 1;
    else if (!Number.isFinite(value) || value < 0) fail(`Unexpected raster value ${value}`);
    else if (value === 0) zeroPixels += 1;
    else positivePixels += 1;
  }
  const density = index => isNodata(values[index]) ? 0 : values[index] / quadArea[index];
  const coverage = new Float64Array(columns * rows);
  const exact = [];
  let worstCellAreaError = 0;
  for (const cell of cells) {
    const x0 = cell.e_cell * CELL_M, y0 = cell.n_cell * CELL_M;
    let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
    for (const [x, y] of [[x0, y0], [x0 + CELL_M, y0], [x0 + CELL_M, y0 + CELL_M], [x0, y0 + CELL_M]]) {
      const [lon, lat] = projection.inverse([x, y]);
      west = Math.min(west, lon); east = Math.max(east, lon); south = Math.min(south, lat); north = Math.max(north, lat);
    }
    const c0 = Math.max(0, Math.floor((west - geo.west) / geo.sx) - col0 - 1);
    const c1 = Math.min(columns - 1, Math.floor((east - geo.west) / geo.sx) - col0 + 1);
    const r0 = Math.max(0, Math.floor((geo.north - north) / geo.sy) - row0 - 1);
    const r1 = Math.min(rows - 1, Math.floor((geo.north - south) / geo.sy) - row0 + 1);
    let people = 0, settled = 0, covered = 0;
    for (let r = r0; r <= r1; r += 1) {
      for (let c = c0; c <= c1; c += 1) {
        const index = r * columns + c;
        const area = overlapArea(quads[index], x0, y0, CELL_M);
        if (!area) continue;
        covered += area;
        coverage[index] += area / quadArea[index];
        if (isNodata(values[index])) continue;
        settled += area;
        people += values[index] * area / quadArea[index];
      }
    }
    worstCellAreaError = Math.max(worstCellAreaError, Math.abs(covered - CELL_M * CELL_M));
    exact.push({grid_id: cell.grid_id, people, settled});
  }
  let worstCoverage = 0;
  for (const share of coverage) worstCoverage = Math.max(worstCoverage, share);

  // Cross-check 1: point sampling of the same piecewise-constant densities.
  const step = CELL_M / supersample;
  const sampled = exact.map(({grid_id: id}, index) => {
    const {e_cell: e, n_cell: n} = cells[index];
    let people = 0;
    for (let i = 0; i < supersample; i += 1) {
      for (let j = 0; j < supersample; j += 1) {
        const [lon, lat] = projection.inverse([e * CELL_M + (i + 0.5) * step, n * CELL_M + (j + 0.5) * step]);
        const c = Math.floor((lon - geo.west) / geo.sx) - col0;
        const r = Math.floor((geo.north - lat) / geo.sy) - row0;
        if (c < 0 || r < 0 || c >= columns || r >= rows) fail(`Sample point of ${id} is outside the window`);
        people += density(r * columns + c) * step * step;
      }
    }
    return people;
  });
  // Cross-check 2: each pixel's whole count to the cell holding its centre.
  const byId = new Map(exact.map((cell, index) => [cell.grid_id, index]));
  const centred = new Float64Array(exact.length);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < columns; c += 1) {
      const value = values[r * columns + c];
      if (isNodata(value)) continue;
      const [x, y] = projection.forward([geo.west + (col0 + c + 0.5) * geo.sx, geo.north - (row0 + r + 0.5) * geo.sy]);
      const index = byId.get(`E${Math.floor(x / CELL_M)}_N${Math.floor(y / CELL_M)}`);
      if (index !== undefined) centred[index] += value;
    }
  }
  const total = list => list.reduce((sum, value) => sum + value, 0);
  const exactTotal = total(exact.map(cell => cell.people));
  const sampledDiff = sampled.map((value, index) => Math.abs(value - exact[index].people));
  const centreDiff = [...centred].map((value, index) => Math.abs(value - exact[index].people)).sort((a, b) => a - b);
  const pixelArea = [...quadArea].sort((a, b) => a - b);
  const round = (value, digits = 3) => Number(value.toFixed(digits));
  return {
    cells: exact,
    window: {...window, nodata_pixels: nodataPixels, zero_pixels: zeroPixels, positive_pixels: positivePixels,
      pixel_area_m2: {min: round(pixelArea[0], 1), median: round(quantile(pixelArea, 0.5), 1), max: round(pixelArea.at(-1), 1)}},
    checks: {
      max_cell_tiling_error_m2: round(worstCellAreaError, 6),
      max_pixel_share_allocated: round(worstCoverage, 9),
      point_sampling: {points_per_cell: supersample * supersample, total: round(total(sampled), 1),
        max_abs_cell_difference: round(Math.max(...sampledDiff)), mean_abs_cell_difference: round(total(sampledDiff) / sampledDiff.length)},
      pixel_centre_assignment: {total: round(total([...centred]), 1),
        median_abs_cell_difference: round(quantile(centreDiff, 0.5), 1), p90_abs_cell_difference: round(quantile(centreDiff, 0.9), 1)},
      area_weighted_total: round(exactTotal, 1),
    },
  };
}

/** Build the derived document from the checked raster window. */
export function buildPopulation({info, geo, window, values, gridBytes, sourceSha256, projection = utmProjection()}) {
  if (hex(gridBytes) !== GRID_SOURCE.sha256) fail(`${GRID_SOURCE.path} does not match the grid hash used by the temperature layer`);
  if (sourceSha256 !== WORLDPOP_SOURCE.sha256) fail('The raster does not match the pinned WorldPop SHA-256');
  const nodes = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(gridBytes));
  const cells = studyCells(nodes, projection);
  const result = allocatePopulation({cells, geo, window, values, isNodata: nodataTest(info.nodata), projection});
  const rows = result.cells.map(cell => [cell.grid_id, Number(cell.people.toFixed(1)), Math.round(cell.settled / (CELL_M * CELL_M) * 100)]);
  const document = {
    schema: POPULATION_SCHEMA,
    version: POPULATION_VERSION,
    prepared_by: 'scripts/prepare-population.mjs',
    purpose: 'home_map_residential_population_reference',
    source: {
      ...WORLDPOP_SOURCE,
      raster: {width: info.width, height: info.height, big_tiff: info.bigTiff, sample_format: info.sampleFormat,
        bits_per_sample: info.bitsPerSample, compression: COMPRESSION_NAMES[info.compression], predictor: info.predictor,
        layout: info.tiled ? `tiles ${info.chunkWidth}×${info.chunkHeight}` : `strips of ${info.chunkHeight} rows`,
        crs: 'EPSG:4326', raster_type: geo.rasterType, west: geo.west, north: geo.north, pixel_deg: geo.sx, nodata: info.nodata},
      window: result.window,
    },
    grid: {path: GRID_SOURCE.path, sha256: GRID_SOURCE.sha256, crs: 'EPSG:32648 (UTM 48N)', cell_m: CELL_M,
      cells: rows.length, role: 'inside_full'},
    method: {
      allocation: 'Each pixel count is split among the 100 m cells it overlaps in proportion to the overlap area. Pixel corners are projected to UTM 48N and clipped against each cell square, so per-pixel totals are conserved.',
      nodata: 'Pixels without a value are outside mapped settlement in the constrained product and add no people. settled_pct is the share of the cell covered by pixels that have a value.',
      rounding: 'population to 0.1 person, settled_pct to whole percent',
    },
    checks: result.checks,
    fields: POPULATION_FIELDS,
    field_notes: {
      population: 'Estimated residents in the 1 ha cell; a modelled estimate, not a count',
      settled_pct: 'Share of the cell covered by pixels that carry a value in the constrained product',
    },
    summary: populationSummary(rows.map(row => row[1])),
    modelled_estimate: true,
    residential_not_daytime: true,
    scientifically_adopted: false,
    used_by_agent_equity_tool: false,
    limitations: [
      'WorldPop 2022 modelled estimate of where people live, distributed with a random-forest dasymetric model and constrained to mapped settlement; not a census count.',
      'Residential (night-time) population; daytime presence, workers and visitors are not represented.',
      'Single cells are imprecise: use the layer to compare districts, not individual buildings.',
      'Inside the study window almost every pixel carries a value, so cells of parks, squares and rivers also receive residents.',
      'The same year as the 2022-09-28 temperature scene, not the same moment.',
    ],
    rows,
  };
  parsePopulation(document, nodes);
  return document;
}

/** Stable text: metadata indented, one grid row per line. */
export function serializePopulation(document) {
  const {rows, ...meta} = document;
  const head = JSON.stringify(meta, null, 2).replace(/\n}$/, '');
  return `${head},\n  "rows": [\n${rows.map(row => `    ${JSON.stringify(row)}`).join(',\n')}\n  ]\n}\n`;
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Check the raster on disk and return the derived document. */
export async function derivePopulation(source, gridBytes) {
  const {size} = await stat(source);
  if (size !== WORLDPOP_SOURCE.bytes) fail(`${source} has ${size} bytes, expected ${WORLDPOP_SOURCE.bytes}`);
  const sourceSha256 = await hashFile(source);
  const projection = utmProjection();
  const raster = await openGeoTiff(source);
  try {
    const geo = georeference(raster.info);
    const nodes = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(gridBytes));
    const window = pixelWindow(studyCells(nodes, projection), geo, projection, raster.info);
    const values = await raster.read(window);
    return buildPopulation({info: raster.info, geo, window, values, gridBytes, sourceSha256, projection});
  } finally {
    await raster.close();
  }
}

async function main(argv) {
  const value = flag => { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] : undefined; };
  const source = value('--source');
  if (!source) fail(`Pass --source with ${WORLDPOP_SOURCE.file} downloaded from ${WORLDPOP_SOURCE.url}`);
  const output = path.resolve(value('--output') ?? path.join(ROOT, 'public/data', POPULATION_FILE));
  const document = await derivePopulation(source, await readFile(path.join(ROOT, GRID_SOURCE.path)));
  const text = serializePopulation(document);
  await writeFile(output, text);
  console.log(JSON.stringify({output, sha256: hex(Buffer.from(text)), bytes: Buffer.byteLength(text),
    source: document.source.raster, window: document.source.window, checks: document.checks, summary: document.summary}, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}

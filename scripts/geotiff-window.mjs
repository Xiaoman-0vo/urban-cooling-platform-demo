/**
 * Read one rectangular window of a single-band GeoTIFF without GDAL.
 *
 * Enough of TIFF 6.0 and BigTIFF for GDAL-written rasters: one sample per
 * pixel, strips or tiles, no compression, LZW, Deflate or Zstandard, and
 * predictors 1–3. Anything else is refused by name rather than guessed.
 * Only the chunks that intersect the window are read and decoded.
 */
import {open} from 'node:fs/promises';
import zlib from 'node:zlib';

const TYPE_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8};
const TAG = {
  width: 256, height: 257, bitsPerSample: 258, compression: 259, photometric: 262, stripOffsets: 273,
  samplesPerPixel: 277, rowsPerStrip: 278, stripByteCounts: 279, planarConfig: 284, predictor: 317,
  tileWidth: 322, tileLength: 323, tileOffsets: 324, tileByteCounts: 325, sampleFormat: 339,
  pixelScale: 33550, tiepoint: 33922, geoKeys: 34735, geoDoubles: 34736, geoAscii: 34737,
  gdalMetadata: 42112, gdalNodata: 42113,
};
export const COMPRESSION_NAMES = Object.freeze({1: 'none', 5: 'lzw', 8: 'deflate', 32946: 'deflate', 50000: 'zstd'});
const fail = message => { throw new Error(`GeoTIFF: ${message}`); };

function readValue(view, offset, type, little) {
  switch (type) {
    case 1: case 2: case 7: return view.getUint8(offset);
    case 6: return view.getInt8(offset);
    case 3: return view.getUint16(offset, little);
    case 8: return view.getInt16(offset, little);
    case 4: return view.getUint32(offset, little);
    case 9: return view.getInt32(offset, little);
    case 5: return view.getUint32(offset, little) / view.getUint32(offset + 4, little);
    case 10: return view.getInt32(offset, little) / view.getInt32(offset + 4, little);
    case 11: return view.getFloat32(offset, little);
    case 12: return view.getFloat64(offset, little);
    case 16: case 18: return Number(view.getBigUint64(offset, little));
    case 17: return Number(view.getBigInt64(offset, little));
    default: return fail(`unsupported field type ${type}`);
  }
}

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const {bytesRead} = await handle.read(buffer, done, length - done, position + done);
    if (!bytesRead) fail(`file ends before byte ${position + length}`);
    done += bytesRead;
  }
  return buffer;
}

/** Parse the header and first IFD (full resolution; later IFDs are overviews). */
export async function readTiffInfo(handle) {
  const head = await readAt(handle, 0, 16);
  const order = head.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') fail('not a TIFF file');
  const little = order === 'II';
  const headView = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const magic = headView.getUint16(2, little);
  if (magic !== 42 && magic !== 43) fail(`unknown TIFF magic ${magic}`);
  const big = magic === 43;
  if (big && (headView.getUint16(4, little) !== 8 || headView.getUint16(6, little) !== 0)) fail('unexpected BigTIFF header');
  const ifdOffset = big ? Number(headView.getBigUint64(8, little)) : headView.getUint32(4, little);
  const countSize = big ? 8 : 2;
  const entrySize = big ? 20 : 12;
  const inline = big ? 8 : 4;
  const countBytes = await readAt(handle, ifdOffset, countSize);
  const countView = new DataView(countBytes.buffer, countBytes.byteOffset, countSize);
  const count = big ? Number(countView.getBigUint64(0, little)) : countView.getUint16(0, little);
  const entries = await readAt(handle, ifdOffset + countSize, count * entrySize);
  const view = new DataView(entries.buffer, entries.byteOffset, entries.byteLength);
  const tags = new Map();
  for (let index = 0; index < count; index += 1) {
    const at = index * entrySize;
    const tag = view.getUint16(at, little);
    const type = view.getUint16(at + 2, little);
    const size = TYPE_SIZE[type];
    if (!size) { tags.set(tag, null); continue; }
    const items = big ? Number(view.getBigUint64(at + 4, little)) : view.getUint32(at + 4, little);
    const bytes = items * size;
    let source, base;
    if (bytes <= inline) { source = view; base = at + (big ? 12 : 8); }
    else {
      const offset = big ? Number(view.getBigUint64(at + 12, little)) : view.getUint32(at + 8, little);
      const data = await readAt(handle, offset, bytes);
      source = new DataView(data.buffer, data.byteOffset, data.byteLength);
      base = 0;
    }
    if (type === 2) {
      let text = '';
      for (let i = 0; i < items; i += 1) text += String.fromCharCode(source.getUint8(base + i));
      tags.set(tag, text.replace(/\0+$/, ''));
    } else {
      const values = new Array(items);
      for (let i = 0; i < items; i += 1) values[i] = readValue(source, base + i * size, type, little);
      tags.set(tag, values);
    }
  }
  const one = (tag, fallback) => {
    const value = tags.get(tag);
    return Array.isArray(value) ? value[0] : value ?? fallback;
  };
  const width = one(TAG.width);
  const height = one(TAG.height);
  const samples = one(TAG.samplesPerPixel, 1);
  const bits = one(TAG.bitsPerSample, 1);
  const tiled = tags.has(TAG.tileOffsets);
  const info = {
    bigTiff: big, littleEndian: little, ifdOffset, width, height, samplesPerPixel: samples, bitsPerSample: bits,
    sampleFormat: one(TAG.sampleFormat, 1), compression: one(TAG.compression, 1), predictor: one(TAG.predictor, 1),
    planarConfig: one(TAG.planarConfig, 1), tiled,
    chunkWidth: tiled ? one(TAG.tileWidth) : width,
    chunkHeight: tiled ? one(TAG.tileLength) : Math.min(one(TAG.rowsPerStrip, height), height),
    offsets: tags.get(tiled ? TAG.tileOffsets : TAG.stripOffsets),
    byteCounts: tags.get(tiled ? TAG.tileByteCounts : TAG.stripByteCounts),
    pixelScale: tags.get(TAG.pixelScale) ?? null,
    tiepoint: tags.get(TAG.tiepoint) ?? null,
    geoKeys: parseGeoKeys(tags.get(TAG.geoKeys), tags.get(TAG.geoDoubles), tags.get(TAG.geoAscii)),
    nodata: tags.has(TAG.gdalNodata) ? String(tags.get(TAG.gdalNodata)).trim() : null,
    gdalMetadata: tags.get(TAG.gdalMetadata) ?? null,
  };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) fail('missing image size');
  if (samples !== 1) fail(`${samples} samples per pixel; only single-band rasters are supported`);
  if (!COMPRESSION_NAMES[info.compression]) fail(`compression ${info.compression} is not supported`);
  if (![1, 2, 3].includes(info.predictor)) fail(`predictor ${info.predictor} is not supported`);
  if (![1, 2, 3].includes(info.sampleFormat) || ![8, 16, 32, 64].includes(bits)) fail(`sample format ${info.sampleFormat}/${bits} bit is not supported`);
  if (info.sampleFormat === 3 && bits < 32) fail('half-precision floats are not supported');
  if (!Array.isArray(info.offsets) || !Array.isArray(info.byteCounts) || info.offsets.length !== info.byteCounts.length) fail('chunk offsets and byte counts disagree');
  const across = Math.ceil(width / info.chunkWidth);
  const down = Math.ceil(height / info.chunkHeight);
  if (info.offsets.length !== across * down) fail(`expected ${across * down} chunks, found ${info.offsets.length}`);
  info.chunksAcross = across;
  return info;
}

/** GeoKeyDirectory as a Map of key id to value. */
export function parseGeoKeys(directory, doubles, ascii) {
  const keys = new Map();
  if (!Array.isArray(directory) || directory.length < 4) return keys;
  for (let index = 0; index < directory[3]; index += 1) {
    const [id, location, count, value] = directory.slice(4 + index * 4, 8 + index * 4);
    if (location === 0) keys.set(id, value);
    else if (location === 34736) keys.set(id, count === 1 ? doubles?.[value] : doubles?.slice(value, value + count));
    else if (location === 34737) keys.set(id, typeof ascii === 'string' ? ascii.slice(value, value + count).replace(/\|$/, '') : null);
  }
  return keys;
}

/** TIFF-flavoured LZW: MSB-first codes, 9–12 bits, early width change. */
export function lzwDecode(input, expected = 0) {
  const CLEAR = 256, END = 257;
  const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), length = new Int32Array(4096), first = new Uint8Array(4096);
  for (let code = 0; code < 256; code += 1) { prefix[code] = -1; suffix[code] = code; length[code] = 1; first[code] = code; }
  let out = new Uint8Array(Math.max(expected, 1024));
  let size = 0, next = 258, width = 9, bit = 0, previous = -1;
  const totalBits = input.length * 8;
  const ensure = extra => {
    if (size + extra <= out.length) return;
    const grown = new Uint8Array(Math.max(out.length * 2, size + extra));
    grown.set(out.subarray(0, size)); out = grown;
  };
  const emit = code => {
    const run = length[code];
    ensure(run);
    for (let position = size + run - 1, at = code; at >= 0; at = prefix[at]) out[position--] = suffix[at];
    size += run;
  };
  const add = (from, byte) => {
    if (next >= 4096) return;
    prefix[next] = from; suffix[next] = byte; length[next] = length[from] + 1; first[next] = first[from]; next += 1;
  };
  while (bit + width <= totalBits) {
    const byte = bit >>> 3;
    const chunk = (input[byte] << 16) | ((input[byte + 1] ?? 0) << 8) | (input[byte + 2] ?? 0);
    const code = (chunk >>> (24 - (bit & 7) - width)) & ((1 << width) - 1);
    bit += width;
    if (code === END) break;
    if (code === CLEAR) { next = 258; width = 9; previous = -1; continue; }
    if (previous < 0) {
      if (code > 255) fail('corrupt LZW stream');
      emit(code);
    } else if (code < next) {
      emit(code);
      add(previous, first[code]);
    } else if (code === next) {
      add(previous, first[previous]);
      emit(code);
    } else fail('corrupt LZW stream');
    previous = code;
    if (next + 1 >= (1 << width) && width < 12) width += 1;
  }
  return out.subarray(0, size);
}

export function decompress(bytes, compression, expected) {
  switch (compression) {
    case 1: return bytes;
    case 5: return lzwDecode(bytes, expected);
    case 8: case 32946: return zlib.inflateSync(bytes);
    case 50000:
      if (typeof zlib.zstdDecompressSync !== 'function') fail('this Node.js has no Zstandard support');
      return zlib.zstdDecompressSync(bytes);
    default: return fail(`compression ${compression} is not supported`);
  }
}

/**
 * Decoded chunk as a typed array in host order, `columns` samples per row.
 * Predictor 2 undoes horizontal differencing on the sample's integer bits;
 * predictor 3 undoes it on bytes and then reassembles the byte planes.
 */
export function decodeChunk(raw, {compression, predictor, bitsPerSample, sampleFormat, littleEndian}, columns, rows) {
  const width = bitsPerSample / 8;
  const expected = columns * rows * width;
  const bytes = decompress(raw, compression, expected);
  if (bytes.length < expected) fail(`chunk decoded to ${bytes.length} bytes, expected ${expected}`);
  const host = new Uint8Array(expected);
  if (predictor === 3) {
    if (sampleFormat !== 3) fail('predictor 3 is for floating-point samples');
    const rowBytes = columns * width;
    for (let row = 0; row < rows; row += 1) {
      const start = row * rowBytes;
      const line = Uint8Array.from(bytes.subarray(start, start + rowBytes));
      for (let index = 1; index < rowBytes; index += 1) line[index] = (line[index] + line[index - 1]) & 0xff;
      // Planes are stored most significant byte first; write little-endian host order.
      for (let column = 0; column < columns; column += 1) {
        for (let byte = 0; byte < width; byte += 1) host[start + column * width + byte] = line[(width - byte - 1) * columns + column];
      }
    }
  } else if (littleEndian || width === 1) host.set(bytes.subarray(0, expected));
  else {
    for (let index = 0; index < expected; index += width) {
      for (let byte = 0; byte < width; byte += 1) host[index + byte] = bytes[index + width - 1 - byte];
    }
  }
  if (predictor === 2) {
    const bitsView = width === 1 ? host : width === 2 ? new Uint16Array(host.buffer) : width === 4 ? new Uint32Array(host.buffer) : new BigUint64Array(host.buffer);
    for (let row = 0; row < rows; row += 1) {
      const start = row * columns;
      for (let column = 1; column < columns; column += 1) {
        bitsView[start + column] = width === 8 ? BigInt.asUintN(64, bitsView[start + column] + bitsView[start + column - 1])
          : bitsView[start + column] + bitsView[start + column - 1];
      }
    }
  }
  const Type = sampleFormat === 3 ? (width === 4 ? Float32Array : Float64Array)
    : sampleFormat === 2 ? ({1: Int8Array, 2: Int16Array, 4: Int32Array, 8: BigInt64Array})[width]
      : ({1: Uint8Array, 2: Uint16Array, 4: Uint32Array, 8: BigUint64Array})[width];
  return new Type(host.buffer, 0, columns * rows);
}

/**
 * Values of rows [row0, row0 + rows) and columns [col0, col0 + columns) as a
 * row-major Float64Array. The window must lie inside the image.
 */
export async function readWindow(handle, info, {col0, row0, columns, rows}) {
  if (![col0, row0, columns, rows].every(Number.isInteger) || col0 < 0 || row0 < 0 || columns < 1 || rows < 1
    || col0 + columns > info.width || row0 + rows > info.height) fail('window is outside the image');
  const out = new Float64Array(columns * rows);
  const {chunkWidth, chunkHeight, chunksAcross} = info;
  for (let chunkRow = Math.floor(row0 / chunkHeight); chunkRow <= Math.floor((row0 + rows - 1) / chunkHeight); chunkRow += 1) {
    for (let chunkCol = Math.floor(col0 / chunkWidth); chunkCol <= Math.floor((col0 + columns - 1) / chunkWidth); chunkCol += 1) {
      const index = chunkRow * chunksAcross + chunkCol;
      const top = chunkRow * chunkHeight;
      const left = chunkCol * chunkWidth;
      // Tiles are padded to full size; the last strip may be shorter.
      const chunkRows = info.tiled ? chunkHeight : Math.min(chunkHeight, info.height - top);
      const raw = await readAt(handle, info.offsets[index], info.byteCounts[index]);
      const values = decodeChunk(raw, info, chunkWidth, chunkRows);
      for (let row = Math.max(row0, top); row < Math.min(row0 + rows, top + chunkRows); row += 1) {
        for (let column = Math.max(col0, left); column < Math.min(col0 + columns, left + chunkWidth); column += 1) {
          out[(row - row0) * columns + (column - col0)] = Number(values[(row - top) * chunkWidth + (column - left)]);
        }
      }
    }
  }
  return out;
}

/** Open a file and return its first-IFD description plus a window reader. */
export async function openGeoTiff(file) {
  const handle = await open(file, 'r');
  try {
    const info = await readTiffInfo(handle);
    return {info, read: window => readWindow(handle, info, window), close: () => handle.close()};
  } catch (error) {
    await handle.close();
    throw error;
  }
}

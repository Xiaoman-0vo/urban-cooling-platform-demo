#!/usr/bin/env node
/**
 * Derive public/data/observed_lst_v3_20220928.json from the frozen V3 bundle.
 *
 *   git fetch origin release/v3-standalone-20261205
 *   mkdir v3-source && git archive 658da54bb31e26670552770e0eb996814fdc9bb9 CHECKSUMS.sha256 data-v3 | tar -x -C v3-source
 *   node scripts/prepare-observed-lst.mjs --source-dir v3-source
 *
 * Only the 2022-09-28 Landsat 9 rows are copied: the held-out test rows of
 * that date plus its same-day reference band. They are observations. No model
 * output, interpolation or filling is added, and every input is checked
 * against the bundle's pinned SHA-256 before use.
 */
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {OBSERVED_LST_FIELDS, OBSERVED_LST_FILE, OBSERVED_LST_SCENE, OBSERVED_LST_SCHEMA, OBSERVED_LST_SPLITS,
  OBSERVED_LST_VERSION, lstSummary, inSplitBuffer, parseObservedLst} from '../src/observed-lst.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const V3_SOURCE = Object.freeze({
  branch: 'release/v3-standalone-20261205',
  commit: '658da54bb31e26670552770e0eb996814fdc9bb9',
  files: Object.freeze({
    'data-v3/manifest.json': '1ad57cb859bcfa30e9e329d030ed7dbddaad8ed45e62868bbe648b8143a93e54',
    'data-v3/test.jsonl': '1e77970fbbbad0424b29ee7523a6236e50af38f7de43bfee576302e6127461cd',
    'data-v3/reference.jsonl': '7dcf01a2dd9811fddcd1ab4d72bb2e48608f3ae848a353bf76b7d373857c0ef7',
  }),
});
export const GRID_SOURCE = Object.freeze({
  path: 'public/data/macro_nodes.geojson',
  manifest_key: 'public\\data\\macro_nodes.geojson',
  sha256: 'cf2e7722453f7b59ae9c8e3a54dae88df93da76997b6d9fe0a46afb9f805a1c4',
});
const MANIFEST_SCHEMA = 'chengdu-observed-lst-multiscene-v3';
const FEATURE_ORDER = ['ubgg_class_0_pct', 'ubgg_class_1_pct', 'ubgg_class_2_pct', 'ubgg_class_3_pct',
  'ubgg_class_4_pct', 'cnbh_positive_support_pct', 'cnbh_positive_mean_height_m'];
const IMPERVIOUS = FEATURE_ORDER.indexOf('ubgg_class_1_pct');
const TREE_SHRUB = FEATURE_ORDER.indexOf('ubgg_class_2_pct');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error(message); };

/** Parse `sha256  path` lines from the bundle's CHECKSUMS.sha256. */
export function parseChecksums(text) {
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64}) {2}(\S.*)$/.exec(line);
    if (!match) fail(`CHECKSUMS.sha256 has an unreadable line: ${line}`);
    entries.set(match[2], match[1]);
  }
  return entries;
}

function rowsOf(text, file) {
  return text.split('\n').filter(line => line.trim()).map((line, index) => {
    try { return JSON.parse(line); } catch { fail(`${file} line ${index + 1} is not JSON`); }
  });
}

/**
 * Build the derived document from verified bytes. Throws on any mismatch, so
 * a partial or altered bundle cannot produce a file under this version.
 */
export function buildObservedLst({sources, checksumsText, gridBytes}) {
  const listed = parseChecksums(checksumsText);
  for (const [file, expected] of Object.entries(V3_SOURCE.files)) {
    if (listed.get(file) !== expected) fail(`CHECKSUMS.sha256 does not pin ${file} to the expected hash`);
    if (sha256(sources[file]) !== expected) fail(`${file} does not match its pinned SHA-256`);
  }
  if (sha256(gridBytes) !== GRID_SOURCE.sha256) fail(`${GRID_SOURCE.path} does not match the grid hash recorded by the bundle`);
  const decode = bytes => new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  const manifest = JSON.parse(decode(sources['data-v3/manifest.json']));
  const nodes = JSON.parse(decode(gridBytes));
  const {date, scene_id: sceneId} = OBSERVED_LST_SCENE;
  if (manifest.schema !== MANIFEST_SCHEMA) fail('Unexpected V3 manifest schema');
  if (JSON.stringify(manifest.features) !== JSON.stringify(FEATURE_ORDER)) fail('V3 feature order changed');
  if (!manifest.test_dates?.includes(date)) fail(`${date} is not a held-out test date in this bundle`);
  const scene = manifest.sources?.[sceneId];
  if (!scene || !scene.observed_utc?.startsWith(date)) fail(`Scene ${sceneId} is not recorded for ${date}`);
  if (scene.source_sha256?.[GRID_SOURCE.manifest_key] !== GRID_SOURCE.sha256) fail('The scene was built on a different grid file');
  if (manifest.split_sha256?.test !== V3_SOURCE.files['data-v3/test.jsonl']
    || manifest.reference_rows_sha256 !== V3_SOURCE.files['data-v3/reference.jsonl']) fail('Manifest split hashes differ from the files');
  const [anchorMin, anchorMax] = manifest.reference_n_range ?? [];
  const testMax = manifest.area_test_max_n;
  const buffer = manifest.buffer_cells;
  if (![anchorMin, anchorMax, testMax, buffer].every(Number.isInteger)) fail('Manifest split geometry is incomplete');
  // prepare_multiscene.py drops non-reference rows in these northing bands for every date.
  const splitBufferRanges = [[testMax + 1, testMax + buffer], [anchorMin - buffer, anchorMin - 1], [anchorMax + 1, anchorMax + buffer]];

  const grid = new Map();
  for (const feature of nodes.features) {
    const id = feature.properties?.grid_id;
    if (grid.has(id)) fail(`Duplicate grid ${id} in ${GRID_SOURCE.path}`);
    grid.set(id, feature.properties);
  }
  const rows = [];
  const seen = new Set();
  let referenceCount = 0;
  for (const [split, file] of OBSERVED_LST_SPLITS.entries()) {
    for (const row of rowsOf(decode(sources[file]), file)) {
      if (row.date !== date) continue;
      if (row.scene_id !== sceneId) fail(`${file}: ${row.grid_id} comes from ${row.scene_id}`);
      if (split === 0 && row.group !== 'unseen_date') fail(`${file}: ${row.grid_id} is not an unseen-date row`);
      if (split === 1) {
        referenceCount += 1;
        if (row.n_cell < anchorMin || row.n_cell > anchorMax) fail(`${file}: ${row.grid_id} is outside the reference band`);
      }
      if (seen.has(row.grid_id)) fail(`${row.grid_id} appears twice on ${date}`);
      seen.add(row.grid_id);
      const properties = grid.get(row.grid_id);
      if (!properties) fail(`${row.grid_id} is not in ${GRID_SOURCE.path}`);
      if (properties.e_cell !== row.e_cell || properties.n_cell !== row.n_cell) fail(`${row.grid_id} cell indices differ from the grid`);
      if (!Array.isArray(row.center) || row.center.length !== FEATURE_ORDER.length) fail(`${row.grid_id} has incomplete features`);
      rows.push([row.grid_id, row.lst_c, row.valid_thermal_fraction, row.center[IMPERVIOUS], row.center[TREE_SHRUB], split]);
    }
  }
  if (referenceCount !== manifest.reference_anchors?.[date]?.count) fail('Reference row count differs from the manifest anchor');
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

  const inside = [...grid.values()].filter(properties => properties.role === 'inside_full');
  const missing = inside.filter(properties => !seen.has(properties.grid_id));
  const missingBuffer = missing.filter(properties => inSplitBuffer(properties.n_cell, splitBufferRanges)).length;
  const local = new Date(Date.parse(scene.observed_utc) + 8 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, '+08:00');
  const document = {
    schema: OBSERVED_LST_SCHEMA,
    version: OBSERVED_LST_VERSION,
    prepared_by: 'scripts/prepare-observed-lst.mjs',
    purpose: 'home_map_observed_surface_temperature_screening',
    scene: {
      date, scene_id: sceneId, observed_utc: scene.observed_utc, observed_local_utc8: local,
      product: 'Landsat Collection 2 Level-2 surface temperature (ST_B10), aggregated to the 100 m study grid by the V3 bundle',
      thermal_quality_limits: scene.thermal_quality_limits ?? null,
      min_valid_thermal_fraction: 0.8,
    },
    source: {
      bundle_branch: V3_SOURCE.branch, bundle_commit: V3_SOURCE.commit, manifest_schema: MANIFEST_SCHEMA,
      files: Object.entries(V3_SOURCE.files).map(([file, hash]) => ({path: file, sha256: hash, bytes: sources[file].byteLength})),
      grid_file: {path: GRID_SOURCE.path, sha256: GRID_SOURCE.sha256},
      scene_raster_sha256: scene.source_sha256,
      land_cover: 'UBGG 3 m v1.0 (Xu & Zhao, https://zenodo.org/records/8352777); class 1 impervious, class 2 tree/shrub; time alignment with 2022 not validated',
    },
    fields: OBSERVED_LST_FIELDS,
    field_notes: {
      lst_c: 'Observed land surface temperature in degrees Celsius, copied from lst_c',
      valid_thermal_fraction: 'Share of the cell covered by QA-passing thermal pixels, copied',
      impervious_pct: 'center[1] = ubgg_class_1_pct, share of the cell in percent',
      tree_shrub_pct: 'center[2] = ubgg_class_2_pct, share of the cell in percent',
      source_split: 'Index into source_splits',
    },
    source_splits: OBSERVED_LST_SPLITS,
    counts: {
      study_grid_cells: grid.size, inside_full_cells: inside.length, observed_cells: rows.length,
      missing_inside_full: missing.length, missing_split_buffer: missingBuffer, missing_other: missing.length - missingBuffer,
    },
    gaps: {
      split_buffer_n_ranges: splitBufferRanges,
      split_buffer: 'Rows in these northing bands were dropped for every date when the bundle separated its area and reference holdouts; the scene was not checked there',
      other: 'No row for this date in the bundle; the cause is not recorded in the bundle',
    },
    summary_lst_c: lstSummary(rows.map(row => row[1])),
    model_values_included: false,
    interpolated: false,
    research_admission_changed: false,
    limitations: [
      'Land surface temperature of one overpass at about 11:33 local time; not air temperature or thermal comfort.',
      'Early-autumn conditions on one day; other dates and seasons differ.',
      'Land cover shares come from UBGG and were not checked against the 2022 surface.',
      'Missing cells stay missing. No value is interpolated, modelled or filled.',
    ],
    rows,
  };
  parseObservedLst(document, nodes);
  return document;
}

/** Stable text: metadata indented, one grid row per line. */
export function serializeObservedLst(document) {
  const {rows, ...meta} = document;
  const head = JSON.stringify(meta, null, 2).replace(/\n}$/, '');
  return `${head},\n  "rows": [\n${rows.map(row => `    ${JSON.stringify(row)}`).join(',\n')}\n  ]\n}\n`;
}

async function main(argv) {
  const value = flag => { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] : undefined; };
  const sourceDir = value('--source-dir');
  if (!sourceDir) fail('Pass --source-dir with a checkout of release/v3-standalone-20261205 (commit 658da54).');
  const output = path.resolve(value('--output') ?? path.join(ROOT, 'public/data', OBSERVED_LST_FILE));
  const sources = {};
  for (const file of Object.keys(V3_SOURCE.files)) sources[file] = await readFile(path.join(sourceDir, file));
  const document = buildObservedLst({
    sources,
    checksumsText: await readFile(path.join(sourceDir, 'CHECKSUMS.sha256'), 'utf8'),
    gridBytes: await readFile(path.join(ROOT, GRID_SOURCE.path)),
  });
  const text = serializeObservedLst(document);
  await writeFile(output, text);
  console.log(JSON.stringify({output, sha256: sha256(Buffer.from(text)), bytes: Buffer.byteLength(text), counts: document.counts, summary_lst_c: document.summary_lst_c}, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}

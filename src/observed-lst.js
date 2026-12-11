/**
 * Observed Landsat surface temperature on the existing 100 m study grid.
 *
 * One overpass (Landsat 9, 2022-09-28) copied row for row from the frozen V3
 * bundle by scripts/prepare-observed-lst.mjs. The values are observations, not
 * model output. Cells without a row stay empty: nothing is interpolated, filled
 * or combined with 02/03/04 results.
 */
export const OBSERVED_LST_FILE = 'observed_lst_v3_20220928.json';
export const OBSERVED_LST_SCHEMA = 'urbancool-observed-lst-grid-v1';
export const OBSERVED_LST_VERSION = 'observed-lst-v3-20220928-v1';
// Bytes of the committed derived file. Regenerating it must update this value.
export const OBSERVED_LST_SHA256 = 'bf7b4d04320a00caf886174a9caa41b8ba44b3e1a457b39bbdd0b37e7cc28f7f';
export const OBSERVED_LST_SCENE = Object.freeze({
  date: '2022-09-28',
  scene_id: 'LC09_L2SP_129039_20220928_02_T1',
});
export const OBSERVED_LST_FIELDS = Object.freeze(['grid_id', 'lst_c', 'valid_thermal_fraction',
  'impervious_pct', 'tree_shrub_pct', 'source_split']);
// 0: held-out test row of the date, 1: same-day reference band row. Both are observations.
export const OBSERVED_LST_SPLITS = Object.freeze(['data-v3/test.jsonl', 'data-v3/reference.jsonl']);

// One orange hue, dark to light on the dark map: OKLCH L 0.42 to 0.90, adjacent
// steps at least 0.06 apart, the darkest step 2.13:1 on #07111a, hue spread 38°.
// Values outside 30–38 ℃ take the end colours; the legend says so.
export const LST_COLOR_STOPS = Object.freeze([
  Object.freeze([30, '#852b09']), Object.freeze([32, '#b64e00']), Object.freeze([34, '#dd7605']),
  Object.freeze([36, '#fca538']), Object.freeze([38, '#ffd79d']),
]);
export const LST_FILL_OPACITY = 0.82;
export const LST_NO_DATA_COLOR = '#8796a1';
export const LST_NO_DATA_OPACITY = 0.22;
// Starting values for the screening form. They are adjustable, not standards.
export const DEFAULT_LST_SCREEN = Object.freeze({ minLst: 36, minImpervious: 70, maxTree: 10 });

const GRID_ID = /^E(\d{4})_N(\d{5})$/;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const byLstDesc = (a, b) => b.lst_c - a.lst_c || (a.grid_id < b.grid_id ? -1 : a.grid_id > b.grid_id ? 1 : 0);

/** Type-7 (linear) quantile of an ascending array. */
export function quantile(sorted, p) {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

const round3 = value => Math.round(value * 1000) / 1000;

/** Summary of observed values; the derived file stores the same numbers. */
export function lstSummary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return {
    min: round3(sorted[0]), q1: round3(quantile(sorted, 0.25)), median: round3(quantile(sorted, 0.5)),
    q3: round3(quantile(sorted, 0.75)), max: round3(sorted.at(-1)),
  };
}

/** Which inside cells are absent because the bundle dropped its split buffer rows. */
export function inSplitBuffer(northCell, ranges) {
  return ranges.some(([low, high]) => northCell >= low && northCell <= high);
}

function gridIndex(nodes) {
  const index = new Map();
  for (const feature of nodes?.features ?? []) {
    const id = feature?.properties?.grid_id;
    if (typeof id === 'string') index.set(id, feature);
  }
  return index;
}

/**
 * Check the derived file against the loaded grid and return frozen cells.
 * Any mismatch rejects the whole file: the map then shows no temperature.
 */
export function parseObservedLst(value, nodes) {
  const fail = message => { throw new Error(`地表温度资料未通过核对：${message}`); };
  if (!isRecord(value) || value.schema !== OBSERVED_LST_SCHEMA || value.version !== OBSERVED_LST_VERSION) fail('版本或格式不符。');
  if (JSON.stringify(value.fields) !== JSON.stringify(OBSERVED_LST_FIELDS)) fail('字段顺序不符。');
  const scene = value.scene;
  if (!isRecord(scene) || scene.date !== OBSERVED_LST_SCENE.date || scene.scene_id !== OBSERVED_LST_SCENE.scene_id
    || typeof scene.observed_utc !== 'string' || !scene.observed_utc.startsWith(scene.date)) fail('观测景次不符。');
  if (value.model_values_included !== false || value.interpolated !== false || value.research_admission_changed !== false) fail('数据声明不符。');
  const ranges = value.gaps?.split_buffer_n_ranges;
  if (!Array.isArray(ranges) || !ranges.every(range => Array.isArray(range) && range.length === 2
    && range.every(Number.isInteger) && range[0] <= range[1])) fail('缺测分类缺失。');
  if (!Array.isArray(value.rows) || !value.rows.length) fail('缺少网格行。');
  const grid = gridIndex(nodes);
  const cells = [];
  const byId = new Map();
  let previous = '';
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== OBSERVED_LST_FIELDS.length) fail('网格行长度不符。');
    const [gridId, lst, valid, impervious, tree, split] = row;
    const match = typeof gridId === 'string' ? GRID_ID.exec(gridId) : null;
    if (!match) fail('网格编号格式不符。');
    if (gridId <= previous) fail(`网格 ${gridId} 重复或未按编号排序。`);
    previous = gridId;
    const node = grid.get(gridId);
    if (!node) fail(`网格 ${gridId} 不在研究网格中。`);
    if (node.properties.role !== 'inside_full') fail(`网格 ${gridId} 不是研究区完整内格。`);
    if (!within(lst, -30, 80) || !within(valid, 0.8, 1) || !within(impervious, 0, 100) || !within(tree, 0, 100)
      || impervious + tree > 100.000001 || !Number.isInteger(split) || !OBSERVED_LST_SPLITS[split]) fail(`网格 ${gridId} 数值超出范围。`);
    const cell = Object.freeze({ grid_id: gridId, n_cell: Number(match[2]), lst_c: lst, valid_thermal_fraction: valid,
      impervious_pct: impervious, tree_shrub_pct: tree, source_split: split });
    cells.push(cell);
    byId.set(gridId, cell);
  }
  const inside = [...grid.values()].filter(feature => feature.properties?.role === 'inside_full');
  const missing = inside.filter(feature => !byId.has(feature.properties.grid_id));
  const buffer = missing.filter(feature => inSplitBuffer(feature.properties.n_cell, ranges)).length;
  const counts = { study_grid_cells: grid.size, inside_full_cells: inside.length, observed_cells: cells.length,
    missing_inside_full: missing.length, missing_split_buffer: buffer, missing_other: missing.length - buffer };
  if (!isRecord(value.counts) || Object.entries(counts).some(([key, count]) => value.counts[key] !== count)) fail('网格计数与研究网格不一致。');
  const summary = lstSummary(cells.map(cell => cell.lst_c));
  if (!isRecord(value.summary_lst_c) || Object.entries(summary).some(([key, number]) => Math.abs(value.summary_lst_c[key] - number) > 0.0005)) fail('温度统计与网格行不一致。');
  const sortedLst = Float64Array.from(cells.map(cell => cell.lst_c)).sort();
  return Object.freeze({
    meta: Object.freeze({ version: value.version, scene: Object.freeze({ ...scene }), counts: Object.freeze(counts),
      summary: Object.freeze(summary), splitBufferRanges: Object.freeze(ranges.map(range => Object.freeze([...range]))) }),
    cells: Object.freeze(cells), byId, sortedLst,
  });
}

/** Fetch, hash-check and parse the derived file. */
export async function loadObservedLst(url, nodes, { fetchImpl = fetch, digest } = {}) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error('地表温度资料尚未准备完成。');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (digest && await digest(bytes) !== OBSERVED_LST_SHA256) throw new Error('地表温度资料与登记哈希不一致，未显示。');
  return parseObservedLst(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), nodes);
}

/** Map display: observed cells and inside cells without a value, on the original grid geometry. */
export function observedLstCollections(parsed, nodes) {
  const cells = [];
  const gaps = [];
  if (parsed) for (const feature of nodes?.features ?? []) {
    const properties = feature?.properties;
    if (properties?.role !== 'inside_full') continue;
    const cell = parsed.byId.get(properties.grid_id);
    if (cell) cells.push({ type: 'Feature', geometry: feature.geometry, properties: { grid_id: cell.grid_id,
      lst_c: cell.lst_c, impervious_pct: cell.impervious_pct, tree_shrub_pct: cell.tree_shrub_pct,
      valid_thermal_fraction: cell.valid_thermal_fraction } });
    else gaps.push({ type: 'Feature', geometry: feature.geometry, properties: { grid_id: properties.grid_id,
      gap_reason: inSplitBuffer(properties.n_cell, parsed.meta.splitBufferRanges) ? 'split_buffer_not_in_bundle' : 'no_row_in_bundle' } });
  }
  return { cells: { type: 'FeatureCollection', features: cells }, gaps: { type: 'FeatureCollection', features: gaps } };
}

/** Hottest observed cells, one metric only. */
export function lstHotspots(parsed, count = 10) {
  return parsed ? [...parsed.cells].sort(byLstDesc).slice(0, count) : [];
}

/** Read a form value; blank or non-numeric input is not a threshold. */
export function screenValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Cells meeting three user thresholds, hottest first. The thresholds are shown
 * as entered; no composite score or weight is computed.
 */
export function screenObservedLst(parsed, thresholds) {
  const minLst = screenValue(thresholds?.minLst);
  const minImpervious = screenValue(thresholds?.minImpervious);
  const maxTree = screenValue(thresholds?.maxTree);
  if (!parsed || minLst === null || minImpervious === null || maxTree === null) return { valid: false, matches: [], count: 0, share: null };
  const matches = parsed.cells.filter(cell => cell.lst_c >= minLst && cell.impervious_pct >= minImpervious
    && cell.tree_shrub_pct <= maxTree).sort(byLstDesc);
  return { valid: true, matches, count: matches.length, share: matches.length / parsed.cells.length };
}

/** Share of observed cells with a lower value; null without data. */
export function lstShareBelow(parsed, value) {
  const sorted = parsed?.sortedLst;
  if (!sorted?.length || !Number.isFinite(value)) return null;
  let low = 0, high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < value) low = middle + 1; else high = middle;
  }
  return low / sorted.length;
}

/** MapLibre colour for observed cells; the same stops draw the legend. */
export function lstFillColor() {
  return ['interpolate', ['linear'], ['to-number', ['get', 'lst_c']], ...LST_COLOR_STOPS.flat()];
}

const hexRgb = hex => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));

/** The fill colour of one value, interpolated like the map (RGB, clamped at both ends). */
export function lstColorAt(value) {
  if (!Number.isFinite(value)) return LST_NO_DATA_COLOR;
  if (value <= LST_COLOR_STOPS[0][0]) return LST_COLOR_STOPS[0][1];
  if (value >= LST_COLOR_STOPS.at(-1)[0]) return LST_COLOR_STOPS.at(-1)[1];
  const upper = LST_COLOR_STOPS.findIndex(([stop]) => stop >= value);
  const [low, lowColor] = LST_COLOR_STOPS[upper - 1];
  const [high, highColor] = LST_COLOR_STOPS[upper];
  const t = (value - low) / (high - low);
  const [from, to] = [hexRgb(lowColor), hexRgb(highColor)];
  return `#${from.map((channel, index) => Math.round(channel + (to[index] - channel) * t).toString(16).padStart(2, '0')).join('')}`;
}

/** CSS gradient matching the fill stops. */
export function lstLegendGradient() {
  const [first] = LST_COLOR_STOPS[0];
  const span = LST_COLOR_STOPS.at(-1)[0] - first;
  return `linear-gradient(to right, ${LST_COLOR_STOPS.map(([value, color]) => `${color} ${((value - first) / span) * 100}%`).join(', ')})`;
}

const NUMBER = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
export const formatLst = value => Number.isFinite(value) ? value.toFixed(1) : '—';
export const formatCover = value => Number.isFinite(value) ? `${NUMBER.format(Math.round(value))}%` : '—';
export const formatCount = value => Number.isFinite(value) ? NUMBER.format(value) : '—';

/** Beijing time of the overpass, e.g. 11:33. */
export function overpassClock(scene) {
  const time = Date.parse(scene?.observed_utc ?? '');
  if (!Number.isFinite(time)) return '';
  const local = new Date(time + 8 * 3600 * 1000);
  return `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
}

/** Text lines for the hover readout; the value leads. */
export function lstReadout(properties, scene) {
  return {
    value: `${formatLst(properties?.lst_c)} ℃`,
    label: `地表温度 · ${scene?.date ?? OBSERVED_LST_SCENE.date} ${overpassClock(scene)}`.trim(),
    grid: String(properties?.grid_id ?? ''),
    cover: `不透水面 ${formatCover(properties?.impervious_pct)} · 树木/灌木 ${formatCover(properties?.tree_shrub_pct)}`,
  };
}

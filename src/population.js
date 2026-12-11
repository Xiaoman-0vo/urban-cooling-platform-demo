/**
 * Modelled residential population on the existing 100 m study grid.
 *
 * WorldPop R2025A constrained estimates for 2022 (DOI 10.5258/SOTON/WP00839),
 * spread onto the inside cells by overlap area in scripts/prepare-population.mjs.
 * The values estimate where people live: they are not counts and not daytime
 * presence. They are shown beside observed temperature; nothing here combines
 * the two into a score, and the agent's equity tool does not read this file.
 */
import {formatCover, formatLst, lstReadout, screenObservedLst, screenValue} from './observed-lst.js';

export const POPULATION_FILE = 'population_worldpop_2022_100m.json';
export const POPULATION_SCHEMA = 'urbancool-population-grid-v1';
export const POPULATION_VERSION = 'population-worldpop-r2025a-2022-v1';
// Bytes of the committed derived file. Regenerating it must update this value.
export const POPULATION_SHA256 = 'd3061e2bf4679d020b3448679b35d954d42aca89cad314e835d0402fa7747569';
export const POPULATION_FIELDS = Object.freeze(['grid_id', 'population', 'settled_pct']);
export const POPULATION_SOURCE = Object.freeze({
  name: 'WorldPop', release: 'R2025A v1', year: 2022, doi: '10.5258/SOTON/WP00839', license: 'CC BY 4.0',
});

// Classes of estimated residents per 1 ha cell: equal 50-person steps over the
// bulk of the 2022 values (5th–95th percentile 140–416), open at both ends.
// One blue hue, dark to light on the dark map; validated as an ordinal ramp
// against #07111a (monotone lightness, adjacent ΔL ≥ 0.06, darkest step
// 2.71:1, hue spread 6°).
export const POPULATION_CLASSES = Object.freeze([
  Object.freeze({min: 0, color: '#1757ac'}),
  Object.freeze({min: 150, color: '#2370cd'}),
  Object.freeze({min: 200, color: '#338ced'}),
  Object.freeze({min: 250, color: '#6aabf1'}),
  Object.freeze({min: 300, color: '#9dc8f7'}),
  Object.freeze({min: 350, color: '#cce3fd'}),
]);
export const POPULATION_FILL_OPACITY = 0.82;

const GRID_ID = /^E(\d{4})_N(\d{5})$/;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const round1 = value => Math.round(value * 10) / 10;

const quantile = (sorted, p) => {
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
};

/** Summary of cell values; the derived file stores the same numbers. */
export function populationSummary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return {
    total: round1(sorted.reduce((sum, value) => sum + value, 0)),
    min: round1(sorted[0]), q1: round1(quantile(sorted, 0.25)), median: round1(quantile(sorted, 0.5)),
    q3: round1(quantile(sorted, 0.75)), max: round1(sorted.at(-1)),
    cells_below_one: sorted.filter(value => value < 1).length,
  };
}

/**
 * Check the derived file against the loaded grid and return frozen cells.
 * Any mismatch rejects the whole file: the map then shows no population.
 */
export function parsePopulation(value, nodes) {
  const fail = message => { throw new Error(`人口资料未通过核对：${message}`); };
  if (!isRecord(value) || value.schema !== POPULATION_SCHEMA || value.version !== POPULATION_VERSION) fail('版本或格式不符。');
  if (JSON.stringify(value.fields) !== JSON.stringify(POPULATION_FIELDS)) fail('字段顺序不符。');
  const source = value.source;
  if (!isRecord(source) || source.doi !== POPULATION_SOURCE.doi || source.license !== POPULATION_SOURCE.license
    || !/^[0-9a-f]{64}$/.test(source.sha256 ?? '')) fail('来源登记不符。');
  if (value.modelled_estimate !== true || value.residential_not_daytime !== true || value.scientifically_adopted !== false
    || value.used_by_agent_equity_tool !== false) fail('数据声明不符。');
  if (!Array.isArray(value.rows) || !value.rows.length) fail('缺少网格行。');
  const inside = new Set();
  for (const feature of nodes?.features ?? []) {
    if (feature?.properties?.role === 'inside_full') inside.add(feature.properties.grid_id);
  }
  const cells = [];
  const byId = new Map();
  let previous = '';
  for (const row of value.rows) {
    if (!Array.isArray(row) || row.length !== POPULATION_FIELDS.length) fail('网格行长度不符。');
    const [gridId, population, settled] = row;
    if (typeof gridId !== 'string' || !GRID_ID.test(gridId)) fail('网格编号格式不符。');
    if (gridId <= previous) fail(`网格 ${gridId} 重复或未按编号排序。`);
    previous = gridId;
    if (!inside.has(gridId)) fail(`网格 ${gridId} 不是研究区完整内格。`);
    if (typeof population !== 'number' || !Number.isFinite(population) || population < 0 || population > 30000
      || !Number.isInteger(settled) || settled < 0 || settled > 100) fail(`网格 ${gridId} 数值超出范围。`);
    const cell = Object.freeze({grid_id: gridId, population, settled_pct: settled});
    cells.push(cell);
    byId.set(gridId, cell);
  }
  if (cells.length !== inside.size) fail('网格行没有覆盖全部研究区完整内格。');
  const summary = populationSummary(cells.map(cell => cell.population));
  if (!isRecord(value.summary) || Object.entries(summary).some(([key, number]) => Math.abs(value.summary[key] - number) > 0.05)) fail('人口统计与网格行不一致。');
  return Object.freeze({
    meta: Object.freeze({version: value.version, summary: Object.freeze(summary),
      source: Object.freeze({doi: source.doi, license: source.license, citation: String(source.citation ?? ''), sha256: source.sha256})}),
    cells: Object.freeze(cells), byId,
  });
}

/** Fetch, hash-check and parse the derived file. */
export async function loadPopulation(url, nodes, {fetchImpl = fetch, digest} = {}) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error('人口资料尚未准备完成。');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (digest && await digest(bytes) !== POPULATION_SHA256) throw new Error('人口资料与登记哈希不一致，未显示。');
  return parsePopulation(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)), nodes);
}

/**
 * Map display on the original grid geometry. Each feature also carries the
 * cell's observed temperature, if any, so the readout can show both side by side.
 */
export function populationCollection(parsed, nodes, lst) {
  const features = [];
  if (parsed) for (const feature of nodes?.features ?? []) {
    const cell = feature?.properties?.role === 'inside_full' ? parsed.byId.get(feature.properties.grid_id) : null;
    if (!cell) continue;
    const observed = lst?.byId.get(cell.grid_id);
    features.push({type: 'Feature', geometry: feature.geometry, properties: {grid_id: cell.grid_id,
      population: cell.population, settled_pct: cell.settled_pct, ...(observed ? {lst_c: observed.lst_c} : {})}});
  }
  return {type: 'FeatureCollection', features};
}

/** Copy of temperature features with the cell's estimated residents added. */
export function withPopulation(collection, parsed) {
  if (!parsed) return collection;
  return {...collection, features: collection.features.map(feature => {
    const cell = parsed.byId.get(feature.properties?.grid_id);
    return cell ? {...feature, properties: {...feature.properties, population: cell.population}} : feature;
  })};
}

/** MapLibre colour for population cells; the same classes draw the legend. */
export function populationFillColor() {
  const [first, ...rest] = POPULATION_CLASSES;
  return ['step', ['to-number', ['get', 'population']], first.color, ...rest.flatMap(item => [item.min, item.color])];
}

export function populationClassOf(value) {
  if (!Number.isFinite(value)) return null;
  let found = POPULATION_CLASSES[0];
  for (const item of POPULATION_CLASSES) if (value >= item.min) found = item;
  return found;
}

const NUMBER = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 0});

/** One cell: whole people, with "under one" kept distinct from zero. */
export function formatPeople(value) {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0 人';
  if (value < 1) return '不足 1 人';
  return `约 ${NUMBER.format(Math.round(value))} 人`;
}

/** A sum of cells: rounded so it does not look like a count. */
export function formatPeopleTotal(value) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 10000) return `约 ${(value / 10000).toFixed(1)} 万人`;
  if (value >= 1000) return `约 ${NUMBER.format(Math.round(value / 100) * 100)} 人`;
  return formatPeople(value);
}

/**
 * Text lines for the hover readout, as [tag, text] pairs; the value of the
 * shown theme leads and the other theme follows when the cell has it.
 */
export function gridReadout(properties, scene, theme) {
  if (theme === 'population') {
    return [
      ['strong', formatPeople(properties?.population)],
      ['span', `居住人口估算 · WorldPop ${POPULATION_SOURCE.year}`],
      ['span', String(properties?.grid_id ?? '')],
      ...(Number.isFinite(properties?.settled_pct) && properties.settled_pct < 100
        ? [['span', `约 ${formatCover(100 - properties.settled_pct)} 面积在 WorldPop 中无值，未分人口`]] : []),
      ['span', Number.isFinite(properties?.lst_c) ? `当天地表温度 ${formatLst(properties.lst_c)} ℃` : '当天无地表温度数据'],
    ];
  }
  const text = lstReadout(properties, scene);
  return [['strong', text.value], ['span', text.label], ['span', text.grid], ['span', text.cover],
    ...(Number.isFinite(properties?.population) ? [['span', `居住人口估算${formatPeople(properties.population)}`]] : [])];
}

/** Estimated residents of one grid, or null. */
export function populationOf(parsed, gridId) {
  return parsed?.byId.get(gridId)?.population ?? null;
}

/**
 * The temperature screening plus an optional minimum of estimated residents.
 * A blank population field applies no population condition. The matched
 * cells' estimates are summed for display only; no score is formed.
 */
export function screenGrid(lst, population, screen) {
  const empty = problem => ({valid: false, matches: [], count: 0, share: null, people: null, minPopulation: null, problem});
  const base = screenObservedLst(lst, screen);
  if (!base.valid) return empty('thresholds');
  const raw = screen?.minPopulation;
  const blank = raw == null || (typeof raw === 'string' && !raw.trim());
  const minPopulation = blank ? null : screenValue(raw);
  if (!blank && minPopulation === null) return empty('population_threshold');
  if (minPopulation !== null && !population) return empty('population_unavailable');
  const matches = minPopulation === null ? base.matches
    : base.matches.filter(cell => (population.byId.get(cell.grid_id)?.population ?? -1) >= minPopulation);
  const people = population ? matches.reduce((sum, cell) => sum + (population.byId.get(cell.grid_id)?.population ?? 0), 0) : null;
  return {valid: true, matches, count: matches.length, share: matches.length / lst.cells.length, people, minPopulation, problem: null};
}

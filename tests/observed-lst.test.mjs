import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';
import {transformSync} from 'esbuild';
import {createPropertyExpression, latest, validateStyleMin} from '@maplibre/maplibre-gl-style-spec';
import * as observed from '../src/observed-lst.js';
import * as population from '../src/population.js';
import * as pilotComparison from '../src/pilot-candidate-comparison.js';
import * as pilotPreview from '../src/pilot-preview.js';
import {GRID_SOURCE, V3_SOURCE, buildObservedLst, parseChecksums, serializeObservedLst} from '../scripts/prepare-observed-lst.mjs';

const {DEFAULT_LST_SCREEN, LST_COLOR_STOPS, OBSERVED_LST_FILE, OBSERVED_LST_SHA256, loadObservedLst, lstColorAt, lstFillColor,
  lstHotspots, lstLegendGradient, lstReadout, lstShareBelow, observedLstCollections, overpassClock, parseObservedLst, screenObservedLst} = observed;
const read = path => readFileSync(new URL(`../${path}`, import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fileBytes = read(`public/data/${OBSERVED_LST_FILE}`);
const derived = () => JSON.parse(fileBytes.toString('utf8'));
const nodes = JSON.parse(read('public/data/macro_nodes.geojson').toString('utf8'));
const parsed = parseObservedLst(derived(), nodes);
const plain = value => JSON.parse(JSON.stringify(value));

test('committed temperature file matches its pinned hash, the study grid and the documented pilot cell', () => {
  assert.equal(sha256(fileBytes), OBSERVED_LST_SHA256);
  assert.deepEqual(plain(parsed.meta.counts), {study_grid_cells:6567, inside_full_cells:5871, observed_cells:5059,
    missing_inside_full:812, missing_split_buffer:699, missing_other:113});
  assert.deepEqual(plain(parsed.meta.summary), {min:27.807, q1:32.923, median:33.976, q3:34.912, max:40.76});
  assert.equal(parsed.meta.scene.scene_id, 'LC09_L2SP_129039_20220928_02_T1');
  const value = derived();
  assert.equal(value.source.bundle_commit, V3_SOURCE.commit);
  assert.deepEqual(value.source.files.map(file => [file.path, file.sha256]), Object.entries(V3_SOURCE.files));
  assert.equal(value.source.grid_file.sha256, sha256(read(GRID_SOURCE.path)));
  assert.equal(value.model_values_included, false); assert.equal(value.interpolated, false);
  // The pilot write-up quotes the same observation for its grid; keep the two in step.
  const pilot = parsed.byId.get('E4125_N33891');
  assert.deepEqual([pilot.lst_c, pilot.impervious_pct, pilot.tree_shrub_pct], [33.567, 80.11, 19.89]);
  const note = read('documentation/成都落图试点.md').toString('utf8');
  assert.match(note, /不透水面 80\.11%，树木／灌木覆盖 19\.89%/); assert.match(note, /Landsat 33\.567℃/);
});

test('parser rejects any altered row, declaration or count', () => {
  const outer = nodes.features.find(feature => feature.properties.role === 'boundary_intersect').properties.grid_id;
  const cases = {
    duplicate: value => { value.rows.splice(1, 0, value.rows[0]); },
    unsorted: value => { [value.rows[0], value.rows[1]] = [value.rows[1], value.rows[0]]; },
    unknownGrid: value => { value.rows[0][0] = 'E0001_N00001'; },
    outsideCell: value => { value.rows[0][0] = outer; value.rows.sort((a, b) => a[0] < b[0] ? -1 : 1); },
    hotOutlier: value => { value.rows[0][1] = 95; },
    lowQuality: value => { value.rows[0][2] = 0.5; },
    coverOver100: value => { value.rows[0][3] = 90; value.rows[0][4] = 20; },
    splitCode: value => { value.rows[0][5] = 2; },
    fieldOrder: value => { value.fields = [...value.fields].reverse(); },
    modelValues: value => { value.model_values_included = true; },
    interpolated: value => { value.interpolated = true; },
    counts: value => { value.counts.observed_cells += 1; },
    summary: value => { value.summary_lst_c.median += 0.01; },
    scene: value => { value.scene.scene_id = 'LC08_L2SP_129039_20220928_02_T1'; },
    missingRow: value => { value.rows.pop(); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const value = derived(); change(value);
    assert.throws(() => parseObservedLst(value, nodes), /地表温度资料未通过核对/, name);
  }
});

test('loader refuses bytes that differ from the pinned hash and keeps load failures readable', async () => {
  const digest = async bytes => sha256(bytes);
  const respond = bytes => async () => ({ok:true, arrayBuffer:async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)});
  const ok = await loadObservedLst('x', nodes, {fetchImpl:respond(fileBytes), digest});
  assert.equal(ok.cells.length, 5059);
  const altered = Buffer.from(fileBytes.toString('utf8').replace('"E4125_N33891",33.567', '"E4125_N33891",33.568'));
  await assert.rejects(loadObservedLst('x', nodes, {fetchImpl:respond(altered), digest}), /登记哈希不一致/);
  await assert.rejects(loadObservedLst('x', nodes, {fetchImpl:async () => ({ok:false}), digest}), /尚未准备完成/);
});

test('map collections reuse the original grid geometry and classify every gap', () => {
  const before = JSON.stringify(nodes);
  const {cells, gaps} = observedLstCollections(parsed, nodes);
  assert.equal(cells.features.length, 5059); assert.equal(gaps.features.length, 812);
  const reasons = {};
  for (const feature of gaps.features) reasons[feature.properties.gap_reason] = (reasons[feature.properties.gap_reason] ?? 0) + 1;
  assert.deepEqual(reasons, {split_buffer_not_in_bundle:699, no_row_in_bundle:113});
  const byId = new Map(nodes.features.map(feature => [feature.properties.grid_id, feature]));
  for (const feature of [...cells.features, ...gaps.features]) assert.equal(feature.geometry, byId.get(feature.properties.grid_id).geometry);
  assert.ok(gaps.features.every(feature => !parsed.byId.has(feature.properties.grid_id)));
  assert.equal(JSON.stringify(nodes), before);
  assert.deepEqual(plain(observedLstCollections(null, nodes)), {cells:{type:'FeatureCollection', features:[]}, gaps:{type:'FeatureCollection', features:[]}});
});

test('screening applies only the three entered thresholds and never scores cells', () => {
  const result = screenObservedLst(parsed, DEFAULT_LST_SCREEN);
  assert.equal(result.valid, true); assert.equal(result.count, 212); assert.equal(result.share, 212 / 5059);
  const passes = cell => cell.lst_c >= 36 && cell.impervious_pct >= 70 && cell.tree_shrub_pct <= 10;
  assert.equal(parsed.cells.filter(passes).length, 212);
  assert.ok(result.matches.every(passes));
  assert.ok(result.matches.every((cell, index) => index === 0 || result.matches[index - 1].lst_c >= cell.lst_c));
  assert.ok(result.matches.every(cell => Object.keys(cell).every(key => !/score|weight|rank/i.test(key))));
  assert.equal(screenObservedLst(parsed, {minLst:'36', minImpervious:'70', maxTree:'10'}).count, 212);
  for (const bad of [{...DEFAULT_LST_SCREEN, minLst:''}, {...DEFAULT_LST_SCREEN, maxTree:'abc'}, {...DEFAULT_LST_SCREEN, minImpervious:NaN}]) {
    assert.deepEqual(plain(screenObservedLst(parsed, bad)), {valid:false, matches:[], count:0, share:null});
  }
  assert.ok(screenObservedLst(parsed, {...DEFAULT_LST_SCREEN, minLst:37}).count < 212);
  assert.equal(screenObservedLst(null, DEFAULT_LST_SCREEN).valid, false);
});

test('hotspots are the hottest observed cells and shares count lower values', () => {
  const hot = lstHotspots(parsed, 10);
  assert.equal(hot.length, 10); assert.equal(hot[0].grid_id, 'E4133_N33943'); assert.equal(hot[0].lst_c, 40.76);
  const rest = parsed.cells.filter(cell => !hot.includes(cell));
  assert.ok(rest.every(cell => cell.lst_c <= hot.at(-1).lst_c));
  assert.equal(lstShareBelow(parsed, 27.807), 0); assert.equal(lstShareBelow(parsed, 41), 1);
  assert.equal(lstShareBelow(parsed, 33.567), parsed.cells.filter(cell => cell.lst_c < 33.567).length / 5059);
  assert.equal(lstShareBelow(null, 30), null);
});

test('colour ramp is one validated hue, matches the map expression and clamps at both ends', () => {
  assert.deepEqual(LST_COLOR_STOPS.map(([value]) => value), [30, 32, 34, 36, 38]);
  const oklabL = hex => {
    const linear = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const [r, g, b] = linear;
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  };
  const lightness = LST_COLOR_STOPS.map(([, color]) => oklabL(color));
  assert.ok(lightness.every((value, index) => index === 0 || value - lightness[index - 1] >= 0.06), String(lightness));
  assert.equal(lstColorAt(20), LST_COLOR_STOPS[0][1]); assert.equal(lstColorAt(45), LST_COLOR_STOPS.at(-1)[1]);
  for (const [value, color] of LST_COLOR_STOPS) assert.equal(lstColorAt(value), color);
  const expression = createPropertyExpression(lstFillColor(), 'paint.fill-color', latest.paint_fill['fill-color']);
  assert.equal(expression.result, 'success');
  for (const value of [25, 30, 31.3, 33, 34.9, 36.2, 37.7, 38, 41]) {
    const color = expression.value.evaluate({zoom:12}, {type:3, properties:{lst_c:value}});
    const map = [color.r, color.g, color.b].map(channel => Math.round(channel * 255));
    const ours = [1, 3, 5].map(index => parseInt(lstColorAt(value).slice(index, index + 2), 16));
    assert.ok(map.every((channel, index) => Math.abs(channel - ours[index]) <= 1), `${value}: ${map} vs ${ours}`);
  }
  assert.equal(lstLegendGradient(), 'linear-gradient(to right, #852b09 0%, #b64e00 25%, #dd7605 50%, #fca538 75%, #ffd79d 100%)');
});

test('readout leads with the value and labels the overpass in Beijing time', () => {
  const cell = parsed.byId.get('E4125_N33891');
  assert.equal(overpassClock(parsed.meta.scene), '11:33');
  assert.deepEqual(lstReadout(cell, parsed.meta.scene), {value:'33.6 ℃', label:'地表温度 · 2022-09-28 11:33', grid:'E4125_N33891', cover:'不透水面 80% · 树木/灌木 20%'});
  assert.equal(lstReadout({}, null).value, '— ℃');
});

test('derivation refuses sources that differ from the pinned bundle', () => {
  const sources = Object.fromEntries(Object.keys(V3_SOURCE.files).map(file => [file, Buffer.from('{}')]));
  const checksums = Object.entries(V3_SOURCE.files).map(([file, hash]) => `${hash}  ${file}`).join('\n');
  assert.throws(() => buildObservedLst({sources, checksumsText:checksums, gridBytes:read(GRID_SOURCE.path)}), /does not match its pinned SHA-256/);
  assert.throws(() => buildObservedLst({sources, checksumsText:'', gridBytes:read(GRID_SOURCE.path)}), /does not pin/);
  assert.throws(() => parseChecksums('not a checksum line'), /unreadable/);
});

test('derivation reproduces the committed file byte for byte from the V3 release commit', t => {
  const show = file => execFileSync('git', ['show', `${V3_SOURCE.commit}:${file}`], {cwd:new URL('..', import.meta.url), maxBuffer:64 * 1024 * 1024, stdio:['ignore', 'pipe', 'ignore']});
  let sources, checksumsText;
  try {
    sources = Object.fromEntries(Object.keys(V3_SOURCE.files).map(file => [file, show(file)]));
    checksumsText = show('CHECKSUMS.sha256').toString('utf8');
  } catch {
    t.skip(`release commit ${V3_SOURCE.commit.slice(0, 7)} is not in this clone (git fetch origin ${V3_SOURCE.branch})`);
    return;
  }
  const text = serializeObservedLst(buildObservedLst({sources, checksumsText, gridBytes:read(GRID_SOURCE.path)}));
  assert.equal(sha256(Buffer.from(text)), OBSERVED_LST_SHA256);
});

// Compact MapCanvas harness: checks layer descriptors and event wiring, not rendering.
const mapCode = transformSync(read('src/MapCanvas.jsx').toString('utf8'), {loader:'jsx', jsx:'automatic', format:'cjs', target:'es2022',
  define:{'import.meta.env.BASE_URL':'"/"'}}).code;
function mapHarness() {
  const instances = [], popups = [], hooks = [];
  let index = 0, effects = [];
  class FakeSource {
    constructor(spec) { Object.assign(this, spec); }
    setData(data) { this.data = data; return Promise.resolve(); }
    serialize() { const {setData, serialize, getClusterOptions, setClusterOptions, ...rest} = this; return rest; }
    getClusterOptions() { return {cluster:this.cluster}; }
    setClusterOptions(options) { Object.assign(this, options); return Promise.resolve(); }
  }
  class FakeMap {
    constructor(options) { this.sources = new Map(); this.layers = new Map(); this.events = new Map(); this.hits = []; this.zoom = 13;
      this.canvas = {style:{}}; this.removed = false; instances.push(this); this.setStyle(options.style); }
    on(name, fn) { if (!this.events.has(name)) this.events.set(name, new Set()); this.events.get(name).add(fn); }
    off(name, fn) { this.events.get(name)?.delete(fn); }
    once(name, fn) { const wrapped = event => { this.off(name, wrapped); fn(event); }; this.on(name, wrapped); }
    emit(name, event = {}) { for (const fn of [...(this.events.get(name) ?? [])]) fn(event); }
    setStyle(style) { this.sources.clear(); this.layers.clear(); for (const [id, spec] of Object.entries(style.sources)) this.addSource(id, spec);
      for (const layer of style.layers) this.addLayer(layer); queueMicrotask(() => { if (!this.removed) this.emit('style.load'); }); }
    addSource(id, spec) { this.sources.set(id, new FakeSource(spec)); }
    getSource(id) { return this.sources.get(id); }
    removeSource(id) { this.sources.delete(id); }
    getStyle() { return {layers:[...this.layers.values()]}; }
    addLayer(layer) { this.layers.set(layer.id, structuredClone(layer)); }
    moveLayer(id, beforeId) { const layer = this.layers.get(id); this.layers.delete(id); const entries = [...this.layers];
      entries.splice(entries.findIndex(([key]) => key === beforeId), 0, [id, layer]); this.layers = new Map(entries); }
    getLayer(id) { return this.layers.get(id); }
    removeLayer(id) { this.layers.delete(id); }
    setLayoutProperty(id, key, value) { this.layers.get(id).layout ??= {}; this.layers.get(id).layout[key] = value; }
    setPaintProperty(id, key, value) { this.layers.get(id).paint[key] = value; }
    setFilter(id, filter) { this.layers.get(id).filter = filter; }
    getCanvas() { return this.canvas; }
    queryRenderedFeatures(_point, {layers}) { return this.hits.filter(hit => layers.includes(hit.layer.id) && this.getLayer(hit.layer.id)?.layout?.visibility !== 'none'); }
    getZoom() { return this.zoom; } getBearing() { return 0; } isEasing() { return false; }
    jumpTo() {} easeTo() {} triggerRepaint() { queueMicrotask(() => { if (!this.removed) this.emit('render'); }); }
    remove() { this.removed = true; }
  }
  class FakePopup {
    constructor(options) { this.options = options; this.open = false; this.lngLat = null; this.content = null; popups.push(this); }
    setLngLat(lngLat) { this.lngLat = lngLat; return this; }
    setDOMContent(node) { this.content = node; return this; }
    addTo() { this.open = true; return this; }
    isOpen() { return this.open; }
    remove() { this.open = false; return this; }
  }
  const element = tag => ({tag, textContent:'', children:[], replaceChildren(...nodes) { this.children = nodes; }});
  const context = vm.createContext({module:{exports:{}}, console, Error, URL, setTimeout, clearTimeout, queueMicrotask,
    window:{matchMedia:() => ({matches:false, addEventListener() {}, removeEventListener() {}}), location:{href:'http://localhost:5173/'}},
    document:{createElement:element}, requestAnimationFrame:() => 0, cancelAnimationFrame() {},
    require:name => {
      if (name === 'react') return {
        useRef:value => { const position = index++; hooks[position] ??= {current:value}; return hooks[position]; },
        useEffect:(fn, deps) => { const position = index++; const old = hooks[position];
          if (!old || deps.some((item, i) => !Object.is(item, old.deps[i]))) effects.push(() => { old?.cleanup?.(); hooks[position] = {deps, cleanup:fn()}; }); },
      };
      if (name === 'react/jsx-runtime') return {jsx:(_tag, props) => { props.ref.current = {}; return props; }};
      if (name === 'maplibre-gl') return {Map:FakeMap, Popup:FakePopup, setWorkerUrl() {}};
      if (name === './pilot-candidate-comparison.js') return pilotComparison;
      if (name === './pilot-preview.js') return pilotPreview;
      if (name === './observed-lst.js') return observed;
      if (name === './population.js') return population;
      if (name.endsWith('.css')) return {};
      throw new Error(`Unexpected import ${name}`);
    }});
  vm.runInContext(mapCode, context);
  const api = context.module.exports;
  return {api, instances, popups,
    render(props) { index = 0; effects = []; api.default(props); for (const effect of effects) effect(); },
    dispose() { for (const hook of hooks) hook?.cleanup?.(); }};
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const sample = (() => {
  const {cells, gaps} = observedLstCollections(parsed, nodes);
  return {cells:{type:'FeatureCollection', features:cells.features.slice(0, 3)}, gaps:{type:'FeatureCollection', features:gaps.features.slice(0, 2)},
    matches:{type:'FeatureCollection', features:cells.features.slice(0, 1)}, scene:parsed.meta.scene};
})();

test('temperature layers are region-only, follow their toggle and pass the style validator', () => {
  const {api} = mapHarness();
  const visibility = (result, key) => result.items.find(item => item.key === key).layers.map(layer => layer.layout.visibility);
  const region = api.researchDescriptors({observedLst:sample, stage:'region'});
  for (const key of ['observed_lst', 'observed_lst_gaps', 'observed_lst_matches']) {
    assert.ok(visibility(region, key).every(value => value === 'visible'), key);
    assert.ok(visibility(api.researchDescriptors({observedLst:sample, stage:'site'}), key).every(value => value === 'none'), key);
    assert.ok(visibility(api.researchDescriptors({observedLst:sample, stage:'region', visible:{observedLst:false}}), key).every(value => value === 'none'), key);
  }
  const keys = region.items.map(item => item.key);
  assert.ok(keys.indexOf('observed_lst') < keys.indexOf('regional_green_points') && keys.indexOf('observed_lst') < keys.indexOf('core'));
  assert.equal(region.items.find(item => item.key === 'observed_lst').data, sample.cells);
  const style = {...api.localStyle(), sources:{}};
  for (const item of region.items) {
    style.sources[`research-${item.key}`] = {type:'geojson', data:item.data, generateId:true, ...item.sourceOptions};
    style.layers.push(...item.layers);
  }
  assert.deepEqual(validateStyleMin(style).map(error => error.message), []);
  assert.deepEqual(plain(api.researchDescriptors({}).items.find(item => item.key === 'observed_lst').data), {type:'FeatureCollection', features:[]});
});

test('clicking a temperature cell picks its grid when grid outlines are hidden', async () => {
  const h = mapHarness(); const picks = [];
  try {
    h.render({offline:true, stage:'region', locationPicking:true, observedLst:sample, regionalNodes:{type:'FeatureCollection', features:[]}, onPick:(...args) => picks.push(args)});
    await flush(); const map = h.instances[0];
    map.hits = [{id:1, source:'research-observed_lst', layer:{id:'research-observed_lst-fill'}, properties:sample.cells.features[1].properties}];
    map.emit('click', {point:[10, 20], lngLat:{lng:104.08, lat:30.63}});
    assert.equal(picks.length, 1); assert.deepEqual(plain(picks[0][0]), [104.08, 30.63]);
    assert.equal(picks[0][1], sample.cells.features[1]);
    h.render({offline:true, stage:'region', locationPicking:true, observedLst:sample, visible:{observedLst:false}, onPick:(...args) => picks.push(args)});
    await flush();
    map.emit('click', {point:[10, 20], lngLat:{lng:104.08, lat:30.63}});
    assert.equal(picks[1][1], null, 'a hidden temperature layer does not resolve grids');
  } finally { h.dispose(); }
});

test('hover shows a text-only readout over temperature cells and hides it elsewhere', async () => {
  const h = mapHarness();
  try {
    const props = {offline:true, stage:'region', locationPicking:true, observedLst:sample};
    h.render(props); await flush(); const map = h.instances[0];
    const cell = sample.cells.features[0].properties;
    const hit = {id:0, source:'research-observed_lst', layer:{id:'research-observed_lst-fill'}, properties:cell};
    map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    assert.equal(h.popups.length, 0, 'no readout is created before a temperature cell is hovered');
    map.hits = [hit]; map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    const [popup] = h.popups;
    assert.equal(popup.open, true); assert.equal(popup.options.className, 'lst-readout');
    const text = lstReadout(cell, parsed.meta.scene);
    assert.deepEqual(popup.content.children.map(node => [node.tag, node.textContent]),
      [['strong', text.value], ['span', text.label], ['span', cell.grid_id], ['span', text.cover], ['small', '点击预览此网格']]);
    map.hits = [hit, {id:0, source:'research-buildings', layer:{id:'research-buildings-fill'}}];
    map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    assert.equal(popup.open, false, 'site objects take precedence over the readout');
    h.render({...props, stage:'site'}); await flush();
    map.hits = [hit]; map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    assert.equal(popup.open, false, 'site stage hides temperature');
    h.render(props); await flush();
    map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}}); assert.equal(popup.open, true);
    map.emit('mouseout'); assert.equal(popup.open, false);
  } finally { h.dispose(); }
});

// Resident estimates are a second theme on the same cells (values here are made up for the wiring).
const peopleSample = {type:'FeatureCollection', features:sample.cells.features.map((feature, index) => ({...feature,
  properties:{grid_id:feature.properties.grid_id, population:[0, 42.4, 612.7][index], settled_pct:[0, 35, 100][index],
    ...(index ? {lst_c:feature.properties.lst_c} : {})}}))};

test('the population theme swaps only the grid fill, keeps screening outlines and passes the style validator', () => {
  const {api} = mapHarness();
  const visibility = (result, key) => result.items.find(item => item.key === key).layers.map(layer => layer.layout.visibility);
  const themed = {...sample, population:peopleSample, theme:'population'};
  const shown = api.researchDescriptors({observedLst:themed, stage:'region'});
  assert.ok(visibility(shown, 'population').every(value => value === 'visible'));
  for (const key of ['observed_lst', 'observed_lst_gaps']) assert.ok(visibility(shown, key).every(value => value === 'none'), key);
  assert.ok(visibility(shown, 'observed_lst_matches').every(value => value === 'visible'));
  const lstTheme = api.researchDescriptors({observedLst:{...themed, theme:'lst'}, stage:'region'});
  assert.ok(visibility(lstTheme, 'population').every(value => value === 'none'));
  assert.ok(visibility(lstTheme, 'observed_lst').every(value => value === 'visible'));
  assert.ok(visibility(api.researchDescriptors({observedLst:themed, stage:'site'}), 'population').every(value => value === 'none'));
  assert.ok(visibility(api.researchDescriptors({observedLst:themed, stage:'region', visible:{observedLst:false}}), 'population').every(value => value === 'none'));
  const keys = shown.items.map(item => item.key);
  assert.ok(keys.indexOf('observed_lst') < keys.indexOf('population') && keys.indexOf('population') < keys.indexOf('observed_lst_matches'));
  assert.equal(shown.items.find(item => item.key === 'population').data, peopleSample);
  const style = {...api.localStyle(), sources:{}};
  for (const item of shown.items) {
    style.sources[`research-${item.key}`] = {type:'geojson', data:item.data, generateId:true, ...item.sourceOptions};
    style.layers.push(...item.layers);
  }
  assert.deepEqual(validateStyleMin(style).map(error => error.message), []);
});

test('hover and click follow the shown theme; the readout leads with that theme and adds the other', async () => {
  const h = mapHarness(); const picks = [];
  try {
    const props = {offline:true, stage:'region', locationPicking:false, observedLst:{...sample, population:peopleSample, theme:'population'},
      regionalNodes:{type:'FeatureCollection', features:[]}, onPick:(...args) => picks.push(args)};
    h.render(props); await flush(); const map = h.instances[0];
    const cell = peopleSample.features[1].properties;
    const lstHit = {id:1, source:'research-observed_lst', layer:{id:'research-observed_lst-fill'}, properties:sample.cells.features[1].properties};
    map.hits = [lstHit];
    map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    assert.equal(h.popups.length, 0, 'the hidden temperature fill gives no readout in the population theme');
    map.hits = [{id:1, source:'research-population', layer:{id:'research-population-fill'}, properties:cell}];
    map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    const [popup] = h.popups;
    assert.equal(popup.open, true);
    assert.deepEqual(popup.content.children.map(node => [node.tag, node.textContent]), population.gridReadout(cell, parsed.meta.scene, 'population'));
    assert.equal(popup.content.children[0].textContent, '约 42 人');
    assert.match(popup.content.children[4].textContent, /^当天地表温度 \d+\.\d ℃$/);
    map.emit('click', {point:[10, 20], lngLat:{lng:104.08, lat:30.63}});
    assert.equal(picks.length, 1); assert.equal(picks[0][1], peopleSample.features[1], 'a population cell resolves its grid');
    h.render({...props, observedLst:{...props.observedLst, theme:'lst', cells:population.withPopulation(sample.cells, {byId:new Map([[cell.grid_id, {population:42.4}]])})}});
    await flush();
    map.hits = [lstHit];
    map.emit('mousemove', {point:[5, 5], lngLat:{lng:104.07, lat:30.62}});
    assert.equal(popup.open, true);
    assert.equal(popup.content.children[0].textContent, lstReadout(lstHit.properties, parsed.meta.scene).value);
    map.hits = [{...lstHit, properties:{...lstHit.properties, population:42.4}}];
    map.emit('mousemove', {point:[6, 5], lngLat:{lng:104.07, lat:30.62}});
    assert.equal(popup.content.children.at(-1).textContent, '居住人口估算约 42 人');
  } finally { h.dispose(); }
});

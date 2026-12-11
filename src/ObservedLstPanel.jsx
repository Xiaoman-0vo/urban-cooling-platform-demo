import React from 'react';
import {Crosshair, Thermometer, WarningCircle} from '@phosphor-icons/react';
import {LST_COLOR_STOPS, formatCount, formatCover, formatLst, lstColorAt, lstHotspots, lstLegendGradient,
  lstShareBelow, overpassClock, screenObservedLst} from './observed-lst.js';
import './observed-lst.css';

const MATCH_LIMIT = 30;
const percent = share => share == null ? '—' : `${(share * 100).toFixed(1)}%`;
const sceneLabel = scene => `${scene?.date ?? '2022-09-28'} ${overpassClock(scene)}`.trim();

/** Always-visible key for the temperature fill on the region map. */
export function ObservedLstLegend({parsed, error, open, onOpen}) {
  const first = LST_COLOR_STOPS[0][0];
  const span = LST_COLOR_STOPS.at(-1)[0] - first;
  return <section className="lst-legend" aria-label="地表温度图例">
    <header><Thermometer size={16} weight="duotone" aria-hidden="true"/><strong>地表温度</strong><span>{sceneLabel(parsed?.meta.scene)} · Landsat 9</span></header>
    {error ? <p className="lst-legend-error">{error}</p> : <>
      <div className="lst-ramp" role="img" aria-label="颜色由深橙到浅黄，对应 30 到 38 摄氏度；低于 30 或高于 38 取两端颜色"><i style={{backgroundImage:lstLegendGradient()}}/></div>
      <div className="lst-ticks" aria-hidden="true">{LST_COLOR_STOPS.map(([value], index) => <span key={value} style={{left:`${((value - first) / span) * 100}%`}}>
        {index === 0 ? `≤${value}` : index === LST_COLOR_STOPS.length - 1 ? `≥${value}℃` : value}</span>)}</div>
      <p className="lst-nodata"><i aria-hidden="true"/>无当天数据，保持空白</p>
    </>}
    <button type="button" aria-pressed={open} onClick={onOpen}><Crosshair size={15} aria-hidden="true"/>热点与片区筛选</button>
  </section>;
}

function CellList({cells, label, onLocate}) {
  return <ol className="lst-cells" aria-label={label}>{cells.map(cell => <li key={cell.grid_id}>
    <button type="button" onClick={() => onLocate(cell.grid_id)} aria-label={`定位网格 ${cell.grid_id}：地表温度 ${formatLst(cell.lst_c)} 摄氏度，不透水面 ${formatCover(cell.impervious_pct)}，树木灌木 ${formatCover(cell.tree_shrub_pct)}`}>
      <i className="lst-swatch" style={{background:lstColorAt(cell.lst_c)}} aria-hidden="true"/>
      <strong>{formatLst(cell.lst_c)}<small>℃</small></strong>
      <span><b>{cell.grid_id}</b><small>不透水 {formatCover(cell.impervious_pct)} · 树木/灌木 {formatCover(cell.tree_shrub_pct)}</small></span>
    </button>
  </li>)}</ol>;
}

/** Drawer: hottest cells, user-threshold screening and what is not connected yet. */
export default function ObservedLstPanel({parsed, error, screen, onScreen, onReset, onLocate, downloadUrl}) {
  if (error) return <><h2>地表温度</h2><div className="empty-note"><WarningCircle size={22}/><span>{error}</span></div></>;
  if (!parsed) return <><h2>地表温度</h2><p className="muted" role="status">正在读取并核对地表温度资料…</p></>;
  const {counts, summary, scene} = parsed.meta;
  const result = screenObservedLst(parsed, screen);
  const field = (key, label, unit, step) => <label>{label}<span><input type="number" inputMode="decimal" step={step}
    value={screen[key]} onChange={event => onScreen({[key]:event.target.value})}/>{unit}</span></label>;
  return <div className="lst-panel">
    <h2>地表温度热点与片区筛选</h2>
    <p className="muted">Landsat 9 卫星 {sceneLabel(scene)}（北京时间）过境一次，地表温度按 100 米网格汇总。研究区 {formatCount(counts.inside_full_cells)} 个完整网格中 {formatCount(counts.observed_cells)} 个有当天数据，中位数 {formatLst(summary.median)} ℃。</p>
    <ul className="lst-caveats">
      <li>这是地面和屋顶的表面温度，不是气温，也不是人的体感。</li>
      <li>只代表这一天的这一刻；换季节、换天气，分布会不同。</li>
      <li>不透水面和树木/灌木覆盖来自 UBGG 3 米分类，年份还没有和这次观测核对。</li>
      <li>{formatCount(counts.missing_inside_full)} 个网格没有当天数据，保持空白、不插值：{formatCount(counts.missing_split_buffer)} 个在运行包为检验模型留出的三条缓冲带上，包里没有这些行；另 {formatCount(counts.missing_other)} 个当天没有记录，包里未写明原因。</li>
    </ul>
    <h3>温度最高的 10 个网格</h3>
    <CellList cells={lstHotspots(parsed, 10)} label="温度最高的 10 个网格" onLocate={onLocate}/>
    <h3>片区筛选</h3>
    <div className="lst-screen">
      {field('minLst', '地表温度不低于', '℃', 0.5)}
      {field('minImpervious', '不透水面不低于', '%', 5)}
      {field('maxTree', '树木/灌木覆盖不高于', '%', 5)}
    </div>
    <p className="lst-result" role="status">{result.valid
      ? `符合条件的网格 ${formatCount(result.count)} 个，占有数据网格的 ${percent(result.share)}${result.count ? '，地图上以白框标出' : ''}。`
      : '三项条件都要填数字。'}</p>
    {result.count > 0 && <CellList cells={result.matches.slice(0, MATCH_LIMIT)} label="符合筛选条件的网格" onLocate={onLocate}/>}
    {result.count > MATCH_LIMIT && <p className="evidence-note">列表只列出其中最热的 {MATCH_LIMIT} 个，全部结果见地图白框。</p>}
    <p className="evidence-note">三项条件是筛选的起点，可按规划目标调整。这里不合成综合评分，也不表示改造后的降温效果。</p>
    <div className="lst-actions"><button type="button" className="text-button" onClick={onReset}>恢复起始条件</button><a className="text-button" href={downloadUrl} download>下载网格数据（JSON）</a></div>
    <h3>尚未接入</h3>
    <dl className="lst-pending">
      <div><dt>人口与暴露</dt><dd>仓库里没有网格人口数据，还不能说明哪些人受影响。</dd></div>
      <div><dt>02 宏观预测</dt><dd>在线模型服务待接入。</dd></div>
      <div><dt>03 增绿需求、04 冷机会与公平分配</dt><dd>对象和情景口径尚未统一，这里不联算。</dd></div>
    </dl>
  </div>;
}

/** The observed value of the current site grid, if it has one. */
export function ObservedLstSiteFact({parsed, gridId}) {
  if (!parsed || typeof gridId !== 'string') return null;
  const cell = parsed.byId.get(gridId);
  const label = `当天地表温度（${sceneLabel(parsed.meta.scene)}）`;
  if (!cell) return /^E\d{4}_N\d{5}$/.test(gridId)
    ? <p className="evidence-note lst-site-gap">{label}：此网格没有数据，保持空白。</p> : null;
  return <div className="lst-site-fact">
    <span>{label}</span><strong>{formatLst(cell.lst_c)} ℃</strong>
    <small>高于研究区 {percent(lstShareBelow(parsed, cell.lst_c))} 的有数据网格；不透水面 {formatCover(cell.impervious_pct)}，树木/灌木 {formatCover(cell.tree_shrub_pct)}。单次卫星观测，不是气温或体感。</small>
  </div>;
}

import React from 'react';
import {Crosshair, Thermometer, UsersThree, WarningCircle} from '@phosphor-icons/react';
import {LST_COLOR_STOPS, formatCount, formatCover, formatLst, lstColorAt, lstHotspots, lstLegendGradient,
  lstShareBelow, overpassClock} from './observed-lst.js';
import {POPULATION_CLASSES, POPULATION_SOURCE, formatPeople, formatPeopleTotal, screenGrid} from './population.js';
import './observed-lst.css';

const MATCH_LIMIT = 30;
const percent = share => share == null ? '—' : `${(share * 100).toFixed(1)}%`;
const sceneLabel = scene => `${scene?.date ?? '2022-09-28'} ${overpassClock(scene)}`.trim();
const POPULATION_LABEL = `WorldPop ${POPULATION_SOURCE.year}`;
const CLASS_TEXT = POPULATION_CLASSES.map((item, index) => index === 0 ? `少于 ${POPULATION_CLASSES[1].min} 人`
  : index === POPULATION_CLASSES.length - 1 ? `${item.min} 人及以上` : `${item.min} 到 ${POPULATION_CLASSES[index + 1].min} 人`).join('、');

function LstKey({parsed, error}) {
  const first = LST_COLOR_STOPS[0][0];
  const span = LST_COLOR_STOPS.at(-1)[0] - first;
  return <>
    <header><Thermometer size={16} weight="duotone" aria-hidden="true"/><strong>地表温度</strong><span>{sceneLabel(parsed?.meta.scene)} · Landsat 9</span></header>
    {error ? <p className="lst-legend-error">{error}</p> : <>
      <div className="lst-ramp" role="img" aria-label="颜色由深橙到浅黄，对应 30 到 38 摄氏度；低于 30 或高于 38 取两端颜色"><i style={{backgroundImage:lstLegendGradient()}}/></div>
      <div className="lst-ticks" aria-hidden="true">{LST_COLOR_STOPS.map(([value], index) => <span key={value} style={{left:`${((value - first) / span) * 100}%`}}>
        {index === 0 ? `≤${value}` : index === LST_COLOR_STOPS.length - 1 ? `≥${value}℃` : value}</span>)}</div>
      <p className="lst-nodata"><i aria-hidden="true"/>无当天数据，保持空白</p>
    </>}
  </>;
}

function PopulationKey({population, error}) {
  return <>
    <header><UsersThree size={16} weight="duotone" aria-hidden="true"/><strong>居住人口（估算）</strong><span>{POPULATION_LABEL} · 每格 1 公顷</span></header>
    {error ? <p className="lst-legend-error">{error}</p> : !population ? <p className="pop-note" role="status">正在读取人口资料…</p> : <>
      <div className="pop-classes" role="img" aria-label={`每格估算居住人数分六级：${CLASS_TEXT}；颜色由深蓝到浅蓝表示由少到多`}>
        {POPULATION_CLASSES.map(item => <i key={item.min} style={{background:item.color}}/>)}
      </div>
      <div className="pop-ticks" aria-hidden="true">{POPULATION_CLASSES.map((item, index) => <span key={item.min}
        style={{left:`${(index / POPULATION_CLASSES.length) * 100}%`}}>{index === POPULATION_CLASSES.length - 1 ? `${item.min}+` : item.min}</span>)}</div>
      <p className="pop-note">人/格。模型估算的常住人口，不是实测，也不含白天人流。</p>
    </>}
  </>;
}

/** Always-visible key for the grid theme on the region map, with the theme switch. */
export function ObservedLstLegend({parsed, error, population, populationError, theme = 'lst', onTheme, open, onOpen}) {
  const showPopulation = theme === 'population';
  return <section className="lst-legend" aria-label={showPopulation ? '居住人口图例' : '地表温度图例'}>
    <div className="grid-theme" role="group" aria-label="网格专题">
      <button type="button" aria-pressed={!showPopulation} onClick={() => onTheme?.('lst')}><Thermometer size={14} aria-hidden="true"/>地表温度</button>
      <button type="button" aria-pressed={showPopulation} onClick={() => onTheme?.('population')}><UsersThree size={14} aria-hidden="true"/>居住人口</button>
    </div>
    {showPopulation ? <PopulationKey population={population} error={populationError}/> : <LstKey parsed={parsed} error={error}/>}
    <button type="button" className="lst-open" aria-pressed={open} onClick={onOpen}><Crosshair size={15} aria-hidden="true"/>热点与片区筛选</button>
  </section>;
}

function CellList({cells, label, population, onLocate}) {
  return <ol className="lst-cells" aria-label={label}>{cells.map(cell => {
    const people = population?.byId.get(cell.grid_id)?.population;
    const peopleText = Number.isFinite(people) ? `居住${formatPeople(people)}` : '';
    return <li key={cell.grid_id}>
      <button type="button" onClick={() => onLocate(cell.grid_id)} aria-label={`定位网格 ${cell.grid_id}：地表温度 ${formatLst(cell.lst_c)} 摄氏度，不透水面 ${formatCover(cell.impervious_pct)}，树木灌木 ${formatCover(cell.tree_shrub_pct)}${peopleText ? `，${peopleText}（估算）` : ''}`}>
        <i className="lst-swatch" style={{background:lstColorAt(cell.lst_c)}} aria-hidden="true"/>
        <strong>{formatLst(cell.lst_c)}<small>℃</small></strong>
        <span><b>{cell.grid_id}</b><small>不透水 {formatCover(cell.impervious_pct)} · 树木/灌木 {formatCover(cell.tree_shrub_pct)}{peopleText ? ` · ${peopleText}` : ''}</small></span>
      </button>
    </li>;
  })}</ol>;
}

const RESULT_PROBLEMS = {
  thresholds: '温度和两项覆盖条件都要填数字。',
  population_threshold: '人口条件要填数字，或者留空。',
  population_unavailable: '人口资料没有载入，人口条件暂不能用；清空这一项即可继续筛选。',
};

function residentsSentence(people) {
  if (people == null) return '';
  return people >= 1 ? `按 ${POPULATION_LABEL} 估算，这些网格里约住着 ${formatPeopleTotal(people).replace(/^约 /, '')}。`
    : `按 ${POPULATION_LABEL} 估算，这些网格里几乎没有常住人口。`;
}

function PopulationSection({population, error, downloadUrl}) {
  if (error) return <div className="empty-note"><WarningCircle size={22}/><span>{error}</span></div>;
  if (!population) return <p className="muted" role="status">正在读取并核对人口资料…</p>;
  const {summary} = population.meta;
  return <>
    <p className="muted">{POPULATION_LABEL} 居住人口估算（{POPULATION_SOURCE.release}，约 100 米像元），按重叠面积分到研究区 {formatCount(population.cells.length)} 个完整网格，合计{formatPeopleTotal(summary.total)}；每格中位数{formatPeople(summary.median)}。</p>
    <ul className="lst-caveats">
      <li>这是模型估算的常住（夜间）人口，不是普查或实测，也不代表白天在这里上班、路过的人。</li>
      <li>单个网格的数值不精确，适合比较片区，不适合落到具体楼栋。</li>
      <li>二环内几乎每个像元都被当作建成区分到了人口，公园、广场、河道所在的网格也不会是 0。</li>
      <li>与地表温度同为 2022 年，但不是同一时刻。两者并列显示，没有合成评分。</li>
    </ul>
    <p className="evidence-note">来源：WorldPop（{POPULATION_SOURCE.license}），DOI {POPULATION_SOURCE.doi}。</p>
    <div className="lst-actions"><a className="text-button" href={downloadUrl} download>下载人口网格数据（JSON）</a></div>
  </>;
}

/** Drawer: hottest cells, user-threshold screening, residents beside them and what is not connected yet. */
export default function ObservedLstPanel({parsed, error, population, populationError, result, screen, onScreen, onReset, onLocate, downloadUrl, populationUrl}) {
  if (error) return <><h2>地表温度</h2><div className="empty-note"><WarningCircle size={22}/><span>{error}</span></div></>;
  if (!parsed) return <><h2>地表温度</h2><p className="muted" role="status">正在读取并核对地表温度资料…</p></>;
  const {counts, summary, scene} = parsed.meta;
  const outcome = result ?? screenGrid(parsed, population, screen);
  const field = (key, label, unit, step, extra = {}) => <label>{label}<span><input type="number" inputMode="decimal" step={step}
    value={screen[key] ?? ''} onChange={event => onScreen({[key]:event.target.value})} {...extra}/><i className="lst-unit">{unit}</i></span></label>;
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
    <CellList cells={lstHotspots(parsed, 10)} label="温度最高的 10 个网格" population={population} onLocate={onLocate}/>
    <h3>片区筛选</h3>
    <div className="lst-screen">
      {field('minLst', '地表温度不低于', '℃', 0.5)}
      {field('minImpervious', '不透水面不低于', '%', 5)}
      {field('maxTree', '树木/灌木覆盖不高于', '%', 5)}
      {field('minPopulation', '居住人口不低于', '人/格', 10, {placeholder:'可留空', 'aria-describedby':'population-screen-note'})}
    </div>
    <p className="lst-field-note" id="population-screen-note">人口一项可以留空，留空时不按人口筛选。人数是 {POPULATION_LABEL} 模型估算。</p>
    <p className="lst-result" role="status">{outcome.valid
      ? `符合条件的网格 ${formatCount(outcome.count)} 个，占有数据网格的 ${percent(outcome.share)}${outcome.count ? '，地图上以白框标出' : ''}。${outcome.count ? residentsSentence(outcome.people) : ''}`
      : RESULT_PROBLEMS[outcome.problem] ?? RESULT_PROBLEMS.thresholds}</p>
    {outcome.count > 0 && <CellList cells={outcome.matches.slice(0, MATCH_LIMIT)} label="符合筛选条件的网格" population={population} onLocate={onLocate}/>}
    {outcome.count > MATCH_LIMIT && <p className="evidence-note">列表只列出其中最热的 {MATCH_LIMIT} 个，全部结果见地图白框。</p>}
    <p className="evidence-note">这些条件是筛选的起点，可按规划目标调整。这里不合成综合评分，也不表示改造后的降温效果。</p>
    <div className="lst-actions"><button type="button" className="text-button" onClick={onReset}>恢复起始条件</button><a className="text-button" href={downloadUrl} download>下载温度网格数据（JSON）</a></div>
    <h3>居住人口（估算）</h3>
    <PopulationSection population={population} error={populationError} downloadUrl={populationUrl}/>
    <h3>尚未接入</h3>
    <dl className="lst-pending">
      <div><dt>暴露与脆弱性</dt><dd>人口估算只与温度并列显示。还没有年龄、健康等脆弱性资料，也没有计算暴露指数；智能体的公平分析没有使用这份人口数据。</dd></div>
      <div><dt>02 宏观预测</dt><dd>在线模型服务待接入。</dd></div>
      <div><dt>03 增绿需求、04 冷机会与公平分配</dt><dd>对象和情景口径尚未统一，这里不联算。</dd></div>
    </dl>
  </div>;
}

/** The observed value and estimated residents of the current site grid, if it has them. */
export function ObservedLstSiteFact({parsed, population, gridId}) {
  if (typeof gridId !== 'string' || !/^E\d{4}_N\d{5}$/.test(gridId)) return null;
  const people = population?.byId.get(gridId)?.population;
  const peopleText = Number.isFinite(people)
    ? `居住人口估算${formatPeople(people)}（${POPULATION_LABEL}，模型估算，不是实测或白天人流）。` : '';
  const cell = parsed?.byId.get(gridId);
  if (!cell) {
    return <>
      {parsed && <p className="evidence-note lst-site-gap">当天地表温度（{sceneLabel(parsed.meta.scene)}）：此网格没有数据，保持空白。</p>}
      {peopleText && <p className="pop-site-fact">{peopleText}</p>}
    </>;
  }
  return <div className="lst-site-fact">
    <span>当天地表温度（{sceneLabel(parsed.meta.scene)}）</span><strong>{formatLst(cell.lst_c)} ℃</strong>
    <small>高于研究区 {percent(lstShareBelow(parsed, cell.lst_c))} 的有数据网格；不透水面 {formatCover(cell.impervious_pct)}，树木/灌木 {formatCover(cell.tree_shrub_pct)}。单次卫星观测，不是气温或体感。</small>
    {peopleText && <small>{peopleText}</small>}
  </div>;
}

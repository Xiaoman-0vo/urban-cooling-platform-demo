import {evaluationReadiness} from '../src/evaluation-readiness.js';
import {pilotSearchIsCurrent} from '../src/pilot-search-state.js';
import {candidateDecision} from '../src/candidate-decision.js';

export const DIAGNOSE_SPATIAL_HOTSPOTS = 'diagnose_spatial_hotspots';
export const INSPECT_COOLING_EVALUATION = 'inspect_cooling_evaluation';

export const DIAGNOSIS_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: DIAGNOSE_SPATIAL_HOTSPOTS,
      description: '读取当前研究区或指定网格的真实地表覆盖、建筑密度/高度、历史地表温度诊断、邻域拓扑与数据缺项，输出带证据来源的空间诊断摘要。',
      parameters: {
        type: 'object',
        properties: {
          grid_id: {type: 'string', description: '可选，网格编号；默认当前会话研究区'},
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
];

export const COOLING_INSPECT_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: INSPECT_COOLING_EVALUATION,
      description: '读取当前会话已完成的手动地表温度情景评价与候选评价批次，并运行评价适用性与一致性自检（区分观测/基线/方案/差值四类结果及不可比风险），不触发新的模型推理。',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
  },
];

const num = value => {
  const n = Number(value);
  return value !== '' && value !== null && value !== undefined && Number.isFinite(n) ? n : null;
};

export function diagnoseSpatialHotspots(session, catalog, args = {}) {
  const gridId = args.grid_id || session.context?.site_id;
  if (typeof gridId !== 'string' || !catalog.nodes.has(gridId)) {
    return {
      status: 'no_data',
      grid_id: gridId,
      note: '本地索引中无该网格记录；严禁复用成都示例场地数值。',
    };
  }
  const node = catalog.nodes.get(gridId);
  const isSample = gridId === catalog.scene?.site_id;
  const macroRows = catalog.scene?.tables?.macro_joined?.rows || [];
  const row = isSample ? (macroRows.find(r => r.grid_id === gridId && r.variant === 'c4_min0') || macroRows[0]) : null;
  const edges = isSample ? (catalog.scene?.tables?.macro_edges?.rows || []) : [];
  const neighbors = [...new Set(edges.flatMap(e => [e.source_grid_id, e.target_grid_id]).filter(id => id && id !== gridId))];
  const missingMicro = isSample ? (catalog.scene?.tables?.micro_missing_inputs?.rows || []).map(r => `${r.group}:${r.item}`) : [];

  const totalStudyGrids = catalog.nodes.size;
  let insideFullCount = 0;
  for (const f of catalog.nodes.values()) {
    if (f.properties?.role === 'inside_full') insideFullCount++;
  }

  if (!isSample || !row) {
    return {
      status: 'source_metadata_only',
      grid_id: gridId,
      area_m2: num(node.properties?.area_m2),
      role: node.properties?.role || null,
      study_area_index_summary: {total_indexed_grids: totalStudyGrids, inside_full_grids: insideFullCount},
      findings: ['该网格仅包含成都二环全域空间索引与边界角色，缺少完整地表覆盖、建筑支撑与历史温度明细，需补充数据后才能进入精细规划。'],
      references: ['public/data/macro_nodes.geojson'],
    };
  }

  const greenPct = Math.round((num(row.G02) ?? 0) * 10000) / 100;
  const nonGreenPct = Math.round((num(row.L02) ?? 0) * 10000) / 100;
  const buildingPct = Math.round((num(row.B02_observed_union_ratio_diagnostic) ?? 0) * 10000) / 100;
  const meanHeight = num(row.B03_muH_diagnostic_m) != null ? Math.round(num(row.B03_muH_diagnostic_m) * 100) / 100 : null;
  const lst0719 = num(row.label_diagnostic_20200719_qa_clear_st_observed_mean_c);
  const lst0728 = num(row.label_diagnostic_20200728_qa_clear_st_observed_mean_c);

  const findings = [];
  if (greenPct < 25) findings.push(`现状分类绿色投影占比偏低（${greenPct}%），非绿地表占比高达 ${nonGreenPct}%，存在显著增绿空间需求。`);
  if (buildingPct >= 30) findings.push(`建筑屋顶投影密度较高（${buildingPct}%，平均高度约 ${meanHeight}m），空间改造成本与约束较强，须避开既有建筑本体。`);
  if (lst0719 != null) findings.push(`2020-07-19 晴空 Landsat 历史地表温度诊断均值为 ${lst0719.toFixed(2)}℃${lst0728 != null ? `（2020-07-28 为 ${lst0728.toFixed(2)}℃）` : ''}，属于高热暴露典型街区；该数值为历史地表温度，不等同空气温度或人体热舒适。`);
  if (session.pilot?.temperature_area) {
    const b = session.pilot.temperature_area.bounds_utm;
    findings.push(`已登记落图试点试算范围面积 ${(b[2] - b[0]) * (b[3] - b[1])}㎡（EPSG:32648），可供有限空间搜索与覆盖情景试算，但现场权属与植栽条件仍待实地核查。`);
  }

  return {
    status: 'spatial_diagnosis_ready',
    grid_id: gridId,
    study_area_index_summary: {total_indexed_grids: totalStudyGrids, inside_full_grids: insideFullCount},
    baseline_metrics: {
      grid_area_m2: num(node.properties?.area_m2) ?? 10000,
      green_projection_pct: greenPct,
      non_green_surface_pct: nonGreenPct,
      building_footprint_pct: buildingPct,
      mean_building_height_m: meanHeight,
      historical_lst_20200719_c: lst0719 != null ? Math.round(lst0719 * 100) / 100 : null,
      historical_lst_20200728_c: lst0728 != null ? Math.round(lst0728 * 100) / 100 : null,
      neighbor_grid_count: neighbors.length,
      neighbor_grid_ids: neighbors,
    },
    severity_level: greenPct < 25 && (lst0719 ?? 0) >= 40 ? 'high_priority_hot_low_green' : 'moderate',
    findings,
    data_gaps: {
      micro_physical_missing_count: missingMicro.length,
      micro_physical_missing_items: missingMicro,
      macro_model_handover_note: '微观物理模拟缺项与宏观冻结地表温度预测移交项须分别解释，不可混为一谈。',
    },
    references: ['public/data/scene.json#tables.macro_joined', 'public/data/scene.json#tables.macro_edges', 'public/data/macro_nodes.geojson'],
  };
}

export function inspectCoolingEvaluation(session) {
  const pilotScenarios = session.pilot_temperature_scenarios || [];
  const latestSearch = session.pilot_searches?.at(-1) || null;
  const candidateEval = pilotSearchIsCurrent(latestSearch,session) ? latestSearch.evaluations?.at(-1) : null;
  const readiness = latestSearch && candidateEval
    ? evaluationReadiness(candidateDecision(session))
    : null;

  const evaluatedScenarios = pilotScenarios.filter(s => s.result && s.result.status === 'scenario_estimated').map(s => ({
    scenario_id: s.id,
    version: s.version,
    area_m2: s.area_m2,
    goal_version: s.goal_version,
    observed_lst_c: s.result.observed_lst_c,
    baseline_lst_c: s.result.baseline_lst_c,
    scenario_lst_c: s.result.scenario_lst_c,
    predicted_delta_lst_c: s.result.predicted_delta_lst_c,
    cooling_direction: s.result.predicted_delta_lst_c > 0 ? 'predicted_cooling' : s.result.predicted_delta_lst_c < 0 ? 'predicted_warming_or_no_cooling_evidence' : 'zero_change',
    model_version: s.result.model_version,
    date: s.result.date,
  }));

  if (!evaluatedScenarios.length && !candidateEval) {
    return {
      status: 'not_evaluated_yet',
      evaluated_scenario_count: 0,
      candidate_evaluation: null,
      readiness: null,
      note: '当前会话尚未完成手动地表温度试算。预测计算须由用户明确启动，未运行前温度差值保持为空。',
    };
  }

  return {
    status: 'evaluation_inspected',
    evaluated_scenario_count: evaluatedScenarios.length,
    evaluated_scenarios: evaluatedScenarios,
    candidate_evaluation: candidateEval ? {
      id: candidateEval.id,
      search_id:latestSearch.id,
      rows:candidateDecision(session).rows.map(row => ({candidate_id:row.id,
        status:row.comparisonText,predicted_delta_lst_c:row.temperature?.predicted_delta_lst_c ?? null})),
      status: candidateEval.status,
      completed_count: (candidateEval.results || []).filter(r => r.status === 'estimated').length,
      total_count: (candidateEval.results || []).length,
    } : null,
    readiness,
    note: '严格区分历史观测、基线预测、方案预测与同口径差值（基线减情景，正值表示预测降温）；负值或不可比结果必须如实报告，不得按面积排序降温。',
  };
}

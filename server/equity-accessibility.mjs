import {randomUUID} from 'node:crypto';
import {AgentError} from './agent-tools.mjs';
import {decisionScope} from './decision-evidence.mjs';
import {currentPilotProtection} from '../src/protected-areas.js';
import {currentPilotPriority, priorityCoverage, priorityComparison} from '../src/priority-areas.js';

export const ANALYZE_SPATIAL_EQUITY = 'analyze_spatial_equity';
export const ASSESS_COOLING_ACCESSIBILITY = 'assess_cooling_accessibility';

export const EQUITY_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: ANALYZE_SPATIAL_EQUITY,
      description: '分析当前场地现状绿量/高温负担、候选空间改善机会、优先区域获益分配与单位成本公平效率；严格区分空间公平与人口加权公平，不虚构受影响人数。',
      parameters: {
        type: 'object',
        properties: {
          search_id: {type: 'string', description: '可选，指定空间搜索批次 ID；默认读取最新批次或当前目标版本方案'},
          scenario_id: {type: 'string', description: '可选，指定单个温度情景或草案 ID'},
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: ASSESS_COOLING_ACCESSIBILITY,
      description: '核查研究区 5/10/15 分钟潜在冷资源可达性与步行路网/出入口数据支撑状态，输出周边网格邻域关系并明确标注步行网络与人口口径限制。',
      parameters: {
        type: 'object',
        properties: {
          grid_id: {type: 'string', description: '可选，网格编号，默认当前会话场地'},
          thresholds_min: {
            type: 'array',
            items: {type: 'number'},
            description: '可选，步行时间阈值（分钟），默认 [5, 10, 15]',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
];

const round = (n, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

function boxArea(box) {
  if (!Array.isArray(box) || box.length !== 4) return 0;
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
}

function baselineMetrics(catalog, siteId) {
  const macroRows = catalog.scene?.tables?.macro_joined?.rows || [];
  const row = macroRows.find(r => r.grid_id === siteId && r.variant === 'c4_min0') || macroRows.find(r => r.grid_id === siteId);
  if (!row) return null;
  const num = key => {
    const v = Number(row[key]);
    return row[key] !== '' && row[key] !== null && row[key] !== undefined && Number.isFinite(v) ? v : null;
  };
  return {
    green_ratio_g02: num('G02'),
    non_green_ratio_l02: num('L02'),
    building_footprint_ratio_b02: num('B02_observed_union_ratio_diagnostic'),
    mean_building_height_m: num('B03_muH_diagnostic_m'),
    observed_lst_20200719_c: num('label_diagnostic_20200719_qa_clear_st_observed_mean_c'),
    observed_lst_20200728_c: num('label_diagnostic_20200728_qa_clear_st_observed_mean_c'),
    receiver_candidate: row.receiver_candidate === 'True' || row.receiver_candidate === true,
    role: row.role || null,
  };
}

export function analyzeSpatialEquity(session, catalog, args = {}) {
  const siteId = session.context?.site_id;
  const node = catalog.nodes.get(siteId);
  const gridArea = Number(node?.properties?.area_m2) || 10000;
  const baseline = baselineMetrics(catalog, siteId);

  const pilotArea = session.pilot?.temperature_area;
  const pilotTotalArea = pilotArea ? boxArea(pilotArea.bounds_utm) : null;
  const protection = currentPilotProtection(session);
  const priority = currentPilotPriority(session);
  const priorityTotalArea = priority.areas.length
    ? (priorityComparison(session).total_priority_area_m2 ?? priority.areas.reduce((sum, a) => sum + boxArea(a.bounds_utm), 0))
    : 0;
  const protectedTotalArea = protection.areas.reduce((sum, a) => sum + boxArea(a.bounds_utm), 0);

  const candidates = [];
  if (args.scenario_id) {
    const temp = (session.pilot_temperature_scenarios || []).find(s => s.id === args.scenario_id);
    const sc = (session.scenarios || []).find(s => s.id === args.scenario_id);
    if (temp) {
      candidates.push({
        id: temp.id,
        label: `温度情景 v${temp.version}`,
        kind: 'pilot_temperature_scenario',
        area_m2: temp.area_m2,
        cost_rmb: temp.estimated_construction_cost_rmb,
        bounds_utm: temp.bounds_utm,
        strategies: temp.change?.strategies || ['manual'],
        predicted_delta_lst_c: temp.result?.predicted_delta_lst_c ?? null,
      });
    } else if (sc) {
      candidates.push({
        id: sc.id,
        label: sc.title || sc.candidate_id || sc.id,
        kind: sc.kind,
        area_m2: sc.added_green_area_m2,
        cost_rmb: sc.estimated_construction_cost_rmb,
        bounds_utm: sc.bounds_utm || null,
        strategies: [sc.title || 'template'],
        predicted_delta_lst_c: sc.predicted_delta_lst_c ?? null,
      });
    } else {
      throw new AgentError('unknown_scenario', '未找到对应的方案或情景。', 404);
    }
  } else {
    const batch = args.search_id
      ? (session.pilot_searches || []).find(b => b.id === args.search_id)
      : session.pilot_searches?.at(-1);
    if (args.search_id && !batch) throw new AgentError('unknown_search','未找到指定候选批次。',404);
    if (batch) {
      for (const c of batch.candidates) {
        candidates.push({
          id: c.id,
          label: `空间候选（${c.strategies.join('/')}）`,
          kind: 'spatial_search_candidate',
          area_m2: c.area_m2,
          cost_rmb: c.cost_rmb,
          bounds_utm: c.bounds_utm,
          strategies: c.strategies,
          predicted_delta_lst_c: null,
        });
      }
    } else {
      for (const sc of (session.scenarios || []).filter(s => s.goal_version === session.goal.version)) {
        candidates.push({
          id: sc.id,
          label: sc.title || sc.candidate_id || sc.id,
          kind: sc.kind,
          area_m2: sc.added_green_area_m2,
          cost_rmb: sc.estimated_construction_cost_rmb,
          bounds_utm: sc.bounds_utm || null,
          strategies: [sc.title || 'template'],
          predicted_delta_lst_c: sc.predicted_delta_lst_c ?? null,
        });
      }
    }
  }

  const candidateRows = candidates.map(c => {
    const priorityOverlap = c.bounds_utm && priority.areas.length ? priorityCoverage(c.bounds_utm, priority.areas) : 0;
    const priorityCoveragePct = priorityTotalArea > 0 ? round((priorityOverlap / priorityTotalArea) * 100, 2) : null;
    const priorityShareOfInterventionPct = c.area_m2 > 0 ? round((priorityOverlap / c.area_m2) * 100, 2) : 0;
    const pilotSharePct = pilotTotalArea ? round((c.area_m2 / pilotTotalArea) * 100, 2) : null;
    const gridGreenIncrementPct = round((c.area_m2 / gridArea) * 100, 3);
    const costPerM2 = c.area_m2 > 0 && Number.isFinite(c.cost_rmb) ? round(c.cost_rmb / c.area_m2, 2) : null;
    const priorityM2Per10kRmb = c.cost_rmb > 0 ? round((priorityOverlap / c.cost_rmb) * 10000, 2) : null;
    return {
      id: c.id,
      label: c.label,
      strategies: c.strategies,
      intervention_area_m2: c.area_m2,
      estimated_cost_rmb: c.cost_rmb ?? null,
      cost_per_m2_rmb: costPerM2,
      grid_green_increment_pct: gridGreenIncrementPct,
      pilot_capacity_utilization_pct: pilotSharePct,
      priority_overlap_m2: priorityOverlap,
      priority_zone_coverage_pct: priorityCoveragePct,
      priority_share_of_intervention_pct: priorityShareOfInterventionPct,
      priority_m2_per_10k_rmb: priorityM2Per10kRmb,
      predicted_delta_lst_c: c.predicted_delta_lst_c,
    };
  });

  // Identify explicit trade-offs when multiple candidates exist.
  const tradeOffs = [];
  if (candidateRows.length >= 2) {
    const byCost = [...candidateRows].filter(r => r.estimated_cost_rmb != null).sort((a, b) => a.estimated_cost_rmb - b.estimated_cost_rmb);
    const byPriority = [...candidateRows].sort((a, b) => b.priority_overlap_m2 - a.priority_overlap_m2);
    const byArea = [...candidateRows].sort((a, b) => b.intervention_area_m2 - a.intervention_area_m2);
    if (byCost.length && byArea.length && byCost[0].id !== byArea[0].id) {
      tradeOffs.push(`成本与规模取舍：「${byCost[0].label}」投入最低（${byCost[0].estimated_cost_rmb}元），「${byArea[0].label}」增绿面积最大（${byArea[0].intervention_area_m2}㎡，多投入 ${round(byArea[0].estimated_cost_rmb - byCost[0].estimated_cost_rmb, 2)} 元）。`);
    }
    if (priorityTotalArea > 0 && byPriority[0].priority_overlap_m2 > 0) {
      tradeOffs.push(`优先区覆盖取舍：「${byPriority[0].label}」对高温/优先区域覆盖最高（${byPriority[0].priority_overlap_m2}㎡，覆盖率 ${byPriority[0].priority_zone_coverage_pct}%）。`);
    }
  }

  const result = {
    evidence_id:randomUUID(),
    search_id: args.search_id ?? (candidates.some(c => c.kind === 'spatial_search_candidate') ? session.pilot_searches.at(-1).id : null),
    status: candidateRows.length ? 'spatial_equity_evaluated' : 'baseline_equity_only',
    site_id: siteId,
    equity_scope: 'spatial_equity_only',
    population_weighted_equity: {
      status: 'unavailable_missing_population_layer',
      reason: '当前在线会话未挂载逐格人口权重（WorldPop 人口分母需按 04 研究线独立合同接入），严禁将空间覆盖面积直接等同于实际受益人数。',
    },
    baseline_resource_status: baseline
      ? {
          grid_area_m2: gridArea,
          existing_green_ratio_pct: baseline.green_ratio_g02 != null ? round(baseline.green_ratio_g02 * 100, 2) : null,
          non_green_ratio_pct: baseline.non_green_ratio_l02 != null ? round(baseline.non_green_ratio_l02 * 100, 2) : null,
          building_footprint_pct: baseline.building_footprint_ratio_b02 != null ? round(baseline.building_footprint_ratio_b02 * 100, 2) : null,
          observed_lst_20200719_c: baseline.observed_lst_20200719_c,
          observed_lst_20200728_c: baseline.observed_lst_20200728_c,
          heat_green_diagnosis: baseline.green_ratio_g02 != null && baseline.green_ratio_g02 < 0.25 && (baseline.observed_lst_20200719_c ?? 0) >= 40
            ? 'high_heat_low_green_priority_grid'
            : 'standard_grid',
          references: ['public/data/scene.json#tables.macro_joined', 'public/data/macro_nodes.geojson'],
        }
      : {grid_area_m2: gridArea, status: 'metadata_only', note: '非示范网格仅有边界索引，缺少完整现状绿量与观测温度表。'},
    opportunity_and_constraints: {
      registered_pilot_area_m2: pilotTotalArea,
      user_protected_area_m2: protectedTotalArea,
      user_priority_area_m2: priorityTotalArea,
      priority_version: priority.version,
      protection_version: protection.version,
      remaining_unconstrained_ratio_pct: pilotTotalArea ? round(Math.max(0, pilotTotalArea - protectedTotalArea) / pilotTotalArea * 100, 2) : null,
    },
    candidate_distribution: candidateRows,
    trade_offs: tradeOffs,
    note: '空间负担、候选覆盖率与优先区获益均采用各自明确分母；树冠增加与地面增绿口径不混加，未运行人口到访或人体热舒适联算。',
  };

  const targetIds = candidateRows.map(c => c.id);
  const previous = session.latest_equity_analysis;
  if (previous?.source_search_id) {
    const history = session.candidate_equity_reviews ??= {};
    history[previous.source_search_id] ??= previous;
  }
  session.latest_equity_analysis = {
    evidence_id:result.evidence_id,
    scope: decisionScope(session,targetIds),
    target_ids: targetIds,
    source_search_id: args.search_id ?? (candidates.some(c => c.kind === 'spatial_search_candidate') ? session.pilot_searches.at(-1).id : null),
    analyzed_at: new Date().toISOString(),
    goal_version: session.goal?.version ?? 0,
    priority_version: priority.version,
    status: result.status,
    candidate_count: candidateRows.length,
    trade_offs: tradeOffs,
    candidate_distribution: candidateRows,
  };
  if (result.search_id) {
    const history = session.candidate_equity_reviews ??= {};
    history[result.search_id] = session.latest_equity_analysis;
  }
  session.decision_evidence_revision = (session.decision_evidence_revision ?? 0) + 1;
  return result;
}

export function assessCoolingAccessibility(session, catalog, args = {}) {
  const gridId = args.grid_id || session.context?.site_id;
  const thresholds = Array.isArray(args.thresholds_min) && args.thresholds_min.length
    ? args.thresholds_min.filter(n => typeof n === 'number' && n > 0 && n <= 60)
    : [5, 10, 15];
  const node = catalog.nodes.get(gridId);
  if (!node) {
    return {
      status: 'no_data',
      grid_id: gridId,
      note: '本地空间索引中不存在该网格，无法评估冷资源可达性。',
    };
  }
  const edges = (catalog.scene?.tables?.macro_edges?.rows || []).filter(e => e.source_grid_id === gridId || e.target_grid_id === gridId);
  const neighbors = [...new Set(edges.flatMap(e => [e.source_grid_id, e.target_grid_id]).filter(id => id && id !== gridId))];
  const isPilotSite = gridId === catalog.scene?.site_id;
  return {
    status: 'partial_accessibility_evidence',
    grid_id: gridId,
    thresholds_min: thresholds,
    neighbor_graph_context: {
      connected_neighbor_count: neighbors.length,
      neighbor_grid_ids: neighbors,
      source: 'public/data/scene.json#tables.macro_edges',
    },
    walking_network_accessibility: {
      status: 'pending_entrance_and_routing_contract',
      thresholds_min: thresholds,
      available_inputs: isPilotSite ? ['OSM 历史道路中心线（public/data/roads.geojson）', '100m 网格邻接拓扑（macro_edges）'] : ['网格位置索引'],
      missing_inputs: ['公共绿地正式出入口坐标', '围墙/封闭园区通行权限核实', '04 研究线逐位置步行路网可达性合同'],
      proxy_warning: '按项目书第 10.2 节规定，未完成步行路网与出入口核实时，不以直线缓冲距离冒充真实 5/10/15 分钟步行可达性。',
    },
    references: ['public/data/macro_nodes.geojson', 'public/data/scene.json#tables.macro_edges', 'public/data/roads.geojson'],
  };
}

import {readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {AgentError} from './agent-tools.mjs';
import {currentPilotProtection} from '../src/protected-areas.js';
import {decisionScope} from './decision-evidence.mjs';

export const POLICY_RULES_PATH = 'public/data/policy-rules-chengdu.json';
export const QUERY_POLICY_CLAUSES = 'query_policy_clauses';
export const CHECK_POLICY_COMPLIANCE = 'check_policy_compliance';

const VALID_ACTIONS = new Set(['ground_greening', 'tree_planting', 'excavation', 'shade_structure', 'permeable_paving']);
const ACTION_LABELS = {
  ground_greening: '地面增绿/地被改造',
  tree_planting: '乔木种植',
  excavation: '开挖/换土作业',
  shade_structure: '遮阴构筑物',
  permeable_paving: '透水铺装改造',
};

export const POLICY_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: QUERY_POLICY_CLAUSES,
      description: '检索成都本地空间管控与绿化政策条款库（覆盖文物保护范围/建控地带、历史风貌、古树名木、消防通道/设施、燃气保护五类），返回官方条款编号、原文摘要与审批/避让要求。',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['heritage_protection', 'historic_district', 'ancient_trees', 'fire_safety', 'gas_facility'],
            description: '可选，按五类管控分类筛选',
          },
          action_type: {
            type: 'string',
            enum: ['ground_greening', 'tree_planting', 'excavation', 'shade_structure', 'permeable_paving'],
            description: '可选，按拟改造动作类型筛选',
          },
          keyword: {type: 'string', description: '可选，关键词检索（如 文物、消防、燃气、古树、历史街区）'},
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: CHECK_POLICY_COMPLIANCE,
      description: '对当前空间候选、指定方案或指定米制矩形范围执行政策与空间红线碰撞核查，区分禁止冲突（阻断）、附条件情景（单列审批条件）、待核查（缺少红线边界）与当前已覆盖规则通过，并计算避让建议范围。',
      parameters: {
        type: 'object',
        properties: {
          action_type: {
            type: 'string',
            enum: ['ground_greening', 'tree_planting', 'excavation', 'shade_structure', 'permeable_paving'],
            description: '拟实施的改造动作类型，默认 ground_greening',
          },
          candidate_id: {type: 'string', description: '可选，检查当前最新空间搜索中的指定候选 ID'},
          scenario_id: {type: 'string', description: '可选，检查已保存的温度情景或草案 ID'},
          bounds_utm: {
            type: 'array',
            items: {type: 'number'},
            description: '可选，显式检查的米制矩形 [left, bottom, right, top]（EPSG:32648）',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
];

export async function loadPolicyCatalog(root) {
  const bytes = await readFile(resolve(root, POLICY_RULES_PATH));
  const data = JSON.parse(bytes.toString('utf8'));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {data, sha256, path: POLICY_RULES_PATH};
}

function overlapBox(a, b) {
  const left = Math.max(a[0], b[0]);
  const bottom = Math.max(a[1], b[1]);
  const right = Math.min(a[2], b[2]);
  const top = Math.min(a[3], b[3]);
  if (right <= left || top <= bottom) return null;
  return {bounds_utm: [left, bottom, right, top], area_m2: Math.round((right - left) * (top - bottom) * 100) / 100};
}

function validBox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(n => typeof n === 'number' && Number.isFinite(n)) && box[2] > box[0] && box[3] > box[1];
}

function computeAvoidanceBoxes(targetBox, blockingZones) {
  // Compute largest non-overlapping sub-rectangles inside targetBox avoiding prohibited zones.
  const [x1, y1, x2, y2] = targetBox;
  const xs = [...new Set([x1, x2, ...blockingZones.flatMap(z => [z[0], z[2]]).filter(x => x > x1 && x < x2)])].sort((a, b) => a - b);
  const ys = [...new Set([y1, y2, ...blockingZones.flatMap(z => [z[1], z[3]]).filter(y => y > y1 && y < y2)])].sort((a, b) => a - b);
  const blocked = (box) => blockingZones.some(z => overlapBox(box, z) !== null);
  let best = null;
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      for (let k = 0; k < ys.length - 1; k++) {
        for (let l = k + 1; l < ys.length; l++) {
          const box = [xs[i], ys[k], xs[j], ys[l]];
          if (blocked(box)) continue;
          const area = (box[2] - box[0]) * (box[3] - box[1]);
          if (!best || area > best.area_m2) best = {bounds_utm: box, area_m2: Math.round(area * 100) / 100};
        }
      }
    }
  }
  return best;
}

export function queryPolicyClauses(policyCatalog, args = {}) {
  if (!policyCatalog?.data) throw new AgentError('policy_catalog_unavailable', '政策与空间管控条款库尚未加载。', 503);
  const {category, action_type: actionType, keyword} = args || {};
  if (actionType && !VALID_ACTIONS.has(actionType)) throw new AgentError('invalid_arguments', '不支持的改造动作类型。');
  const kw = typeof keyword === 'string' ? keyword.trim() : '';
  const clauses = policyCatalog.data.clauses.filter(clause => {
    if (category && clause.category !== category) return false;
    if (actionType && !clause.applicable_actions.includes(actionType)) return false;
    if (kw) {
      const hay = `${clause.title} ${clause.source_document} ${clause.rule_summary} ${clause.category} ${clause.sub_zone}`.toLowerCase();
      if (!hay.includes(kw.toLowerCase())) return false;
    }
    return true;
  });
  return {
    status: 'policy_clauses_loaded',
    city: policyCatalog.data.city,
    policy_sha256: policyCatalog.sha256,
    source_path: policyCatalog.path,
    matched_count: clauses.length,
    categories: policyCatalog.data.categories,
    official_chengdu_heritage_reference: category === 'heritage_protection' || category === 'historic_district' || /文物|历史|街区|古迹/.test(kw)
      ? policyCatalog.data.official_chengdu_heritage_reference
      : undefined,
    clauses,
    disclaimer: policyCatalog.data.disclaimer,
  };
}

function collectTargets(session, catalog, args) {
  if (args.bounds_utm !== undefined) {
    if (!validBox(args.bounds_utm)) throw new AgentError('invalid_arguments', 'bounds_utm 必须是有效的米制矩形 [left, bottom, right, top]。');
    return [{target_id: 'custom_bounds', label: '指定米制范围', bounds_utm: args.bounds_utm}];
  }
  if (args.scenario_id) {
    const temp = (session.pilot_temperature_scenarios || []).find(s => s.id === args.scenario_id);
    if (temp && validBox(temp.bounds_utm)) return [{target_id: temp.id, label: `温度情景 v${temp.version}`, bounds_utm: temp.bounds_utm}];
    const sc = (session.scenarios || []).find(s => s.id === args.scenario_id);
    if (sc && validBox(sc.bounds_utm)) return [{target_id: sc.id, label: `${sc.title || sc.candidate_id} v${sc.goal_version}`, bounds_utm: sc.bounds_utm}];
    if (sc && !sc.bounds_utm) {
      return [{target_id: sc.id, label: `${sc.title}（无空间几何）`, bounds_utm: null}];
    }
    throw new AgentError('unknown_scenario', '未找到对应的方案或情景。', 404);
  }
  const latestSearch = session.pilot_searches?.at(-1);
  if (args.candidate_id) {
    const cand = latestSearch?.candidates?.find(c => c.id === args.candidate_id);
    if (!cand) throw new AgentError('spatial_candidate_not_found', '当前最新空间搜索中未找到该候选。', 404);
    return [{target_id: cand.id, label: `空间候选（${cand.strategies.join('/')}）`, bounds_utm: cand.bounds_utm}];
  }
  if (latestSearch?.candidates?.length) {
    return latestSearch.candidates.map(c => ({
      target_id: c.id,
      label: `空间候选（${c.strategies.join('/')} · ${c.area_m2}㎡）`,
      bounds_utm: c.bounds_utm,
    }));
  }
  const latestTemp = session.pilot_temperature_scenarios?.at(-1);
  if (latestTemp && validBox(latestTemp.bounds_utm)) {
    return [{target_id: latestTemp.id, label: `当前温度情景 v${latestTemp.version}`, bounds_utm: latestTemp.bounds_utm}];
  }
  if (session.pilot?.temperature_area && validBox(session.pilot.temperature_area.bounds_utm)) {
    return [{target_id: session.pilot.temperature_area.id, label: '试点登记试算范围（全区预检）', bounds_utm: session.pilot.temperature_area.bounds_utm}];
  }
  if (session.scenarios?.length) {
    return session.scenarios.filter(s => s.goal_version === session.goal.version).map(s => ({
      target_id: s.id,
      label: s.title || s.id,
      bounds_utm: validBox(s.bounds_utm) ? s.bounds_utm : null,
    }));
  }
  return [];
}

export function checkPolicyCompliance(session, catalog, args = {}) {
  const policyCatalog = catalog?.policy;
  if (!policyCatalog?.data) throw new AgentError('policy_catalog_unavailable', '政策与空间管控条款库尚未加载。', 503);
  const actionType = args.action_type || 'ground_greening';
  if (!VALID_ACTIONS.has(actionType)) throw new AgentError('invalid_arguments', '不支持的改造动作类型。');
  const clausesById = new Map(policyCatalog.data.clauses.map(c => [c.clause_id, c]));
  const siteId = session.context?.site_id;
  const sitePolicy = policyCatalog.data.pilot_validation_zones?.site_id === siteId
    ? policyCatalog.data.pilot_validation_zones
    : null;
  const activeZones = Array.isArray(session.policy_zones_override)
    ? session.policy_zones_override
    : (sitePolicy?.zones || []);
  const missingCategories = Array.isArray(session.policy_missing_categories_override)
    ? session.policy_missing_categories_override
    : (sitePolicy ? sitePolicy.missing_boundary_categories : policyCatalog.data.categories.map(c => c.id));

  const userProtections = currentPilotProtection(session).areas || [];
  const targets = collectTargets(session, catalog, args);
  if (!targets.length) {
    return {
      status: 'needs_inputs',
      action_type: actionType,
      action_label: ACTION_LABELS[actionType],
      policy_sha256: policyCatalog.sha256,
      note: '当前会话尚无可供空间碰撞检查的候选或方案几何范围；请先生成空间候选或在地图上选定改造范围。',
    };
  }

  const evaluations = targets.map(target => {
    if (!target.bounds_utm) {
      return {
        target_id: target.target_id,
        label: target.label,
        compliance_status: 'pending_verification',
        can_submit: false,
        prohibited_conflicts: [],
        conditional_items: [],
        pending_categories: policyCatalog.data.categories.map(c => ({id: c.id, name: c.name, reason: '该方案尚无落地空间几何，无法执行红线碰撞检查。'})),
        avoidance_suggestion: null,
      };
    }
    const prohibited = [];
    const conditional = [];
    const blockingBoxes = [];

    for (const zone of activeZones) {
      if (!validBox(zone.bounds_utm)) continue;
      const hit = overlapBox(target.bounds_utm, zone.bounds_utm);
      if (!hit) continue;
      const clause = clausesById.get(zone.clause_id);
      if (clause && !clause.applicable_actions.includes(actionType)) continue;
      const severity = zone.severity || clause?.severity || 'conditional';
      const record = {
        zone_id: zone.zone_id,
        zone_name: zone.name,
        category: zone.category,
        clause_id: zone.clause_id,
        clause_title: clause?.title || zone.name,
        source_document: clause?.source_document || '地方专项管控规则',
        severity,
        overlap_bounds_utm: hit.bounds_utm,
        overlap_area_m2: hit.area_m2,
        source_status: zone.source_status || 'registered',
        required_procedures: clause?.required_procedures || [],
        recommended_measures: clause?.recommended_measures || [],
      };
      if (severity === 'prohibited') {
        prohibited.push(record);
        blockingBoxes.push(zone.bounds_utm);
      } else {
        conditional.push(record);
      }
    }

    for (const area of userProtections) {
      if (!validBox(area.bounds_utm)) continue;
      const hit = overlapBox(target.bounds_utm, area.bounds_utm);
      if (!hit) continue;
      prohibited.push({
        zone_id: area.id,
        zone_name: area.label || '用户声明保留范围',
        category: 'user_protection',
        clause_id: 'USER-PROTECTION',
        clause_title: '用户硬性保留范围（不可占用）',
        source_document: '当前会话用户保护约束',
        severity: 'prohibited',
        overlap_bounds_utm: hit.bounds_utm,
        overlap_area_m2: hit.area_m2,
        source_status: 'user_declared',
        required_procedures: ['必须完全避让用户保留范围，不得自行放宽'],
        recommended_measures: ['缩小改造边界或迁移至保留范围外侧'],
      });
      blockingBoxes.push(area.bounds_utm);
    }

    const pendingCategories = missingCategories.map(catId => {
      const cat = policyCatalog.data.categories.find(c => c.id === catId);
      return {
        id: catId,
        name: cat?.name || catId,
        reason: '当前片区尚未导入该类正式法定保护边界矢量，保持待核查，不能据此认定无冲突。',
      };
    });

    let complianceStatus = 'pass_covered_rules';
    if (prohibited.length) complianceStatus = 'prohibited';
    else if (conditional.length) complianceStatus = 'conditional';
    else if (pendingCategories.length === policyCatalog.data.categories.length) complianceStatus = 'pending_verification';

    const avoidance = prohibited.length ? computeAvoidanceBoxes(target.bounds_utm, blockingBoxes) : null;
    return {
      target_id: target.target_id,
      label: target.label,
      bounds_utm: target.bounds_utm,
      area_m2: Math.round((target.bounds_utm[2] - target.bounds_utm[0]) * (target.bounds_utm[3] - target.bounds_utm[1]) * 100) / 100,
      compliance_status: complianceStatus,
      can_submit: complianceStatus !== 'prohibited',
      prohibited_conflicts: prohibited,
      conditional_items: conditional,
      pending_categories: pendingCategories,
      avoidance_suggestion: avoidance
        ? {
            suggested_bounds_utm: avoidance.bounds_utm,
            remaining_area_m2: avoidance.area_m2,
            avoided_zones: prohibited.map(p => p.zone_id),
            note: '按当前已覆盖禁止红线扣除冲突区后得到的最大连续可用矩形，仍须复核预算、最低面积及待核查项。',
          }
        : (prohibited.length ? {suggested_bounds_utm: null, remaining_area_m2: 0, note: '冲突区已覆盖全部候选范围，须更换地块或改用非开挖可逆措施。'} : null),
    };
  });

  const hasProhibited = evaluations.some(e => e.compliance_status === 'prohibited');
  const hasConditional = evaluations.some(e => e.compliance_status === 'conditional');
  const allPending = evaluations.every(e => e.compliance_status === 'pending_verification');
  const overallStatus = hasProhibited ? 'policy_conflict_blocked' : allPending ? 'pending_verification' : hasConditional ? 'conditional_approval_required' : 'pass_covered_rules';

  const result = {
    status: overallStatus,
    evidence_id: randomUUID(),
    site_id: siteId,
    action_type: actionType,
    action_label: ACTION_LABELS[actionType],
    policy_sha256: policyCatalog.sha256,
    source_path: policyCatalog.path,
    boundary_source_status: sitePolicy ? sitePolicy.status : 'missing_official_boundaries',
    search_id: session.pilot_searches?.at(-1)?.candidates.some(c => evaluations.some(e => e.target_id === c.id))
      ? session.pilot_searches.at(-1).id : null,
    checked_count: evaluations.length,
    prohibited_count: evaluations.filter(e => e.compliance_status === 'prohibited').length,
    conditional_count: evaluations.filter(e => e.compliance_status === 'conditional').length,
    pending_category_count: missingCategories.length,
    evaluations,
    note: hasProhibited
      ? '检测到禁止性空间管控冲突，已阻断直接采用/提交；请按避让建议调整方案范围或更换改造措施。'
      : hasConditional
        ? '未发现已覆盖禁止性冲突，但存在附条件管控区，须单列情景并落实相应报批与保护措施；未覆盖边界类别保持待核查。'
        : allPending
          ? '当前片区缺乏正式保护边界或方案几何，全部管控类别保持待核查，不能声称无冲突。'
          : '未发现冲突仅反映当前已覆盖规则的检查结果；缺失边界类别仍保持待核查。',
  };

  const targetIds = evaluations.map(e => e.target_id);
  const previous = session.latest_policy_check;
  const batch = session.pilot_searches?.at(-1);
  const reviews = session.candidate_policy_reviews ??= {};
  if (batch && previous?.scope?.search_id === batch.id) {
    for (const c of batch.candidates) {
      if (previous.target_ids?.includes(c.id)) reviews[c.id] ??= previous;
    }
  }
  session.latest_policy_check = {
    evidence_id:result.evidence_id,
    scope: decisionScope(session,targetIds),
    target_ids: targetIds,
    policy_sha256: policyCatalog.sha256,
    checked_at: new Date().toISOString(),
    goal_version: session.goal?.version ?? 0,
    status: overallStatus,
    action_type: actionType,
    prohibited_count: result.prohibited_count,
    conditional_count: result.conditional_count,
    pending_category_count: result.pending_category_count,
    action_label: result.action_label,
    boundary_source_status: result.boundary_source_status,
    covered_clauses: [...new Set(activeZones.filter(zone => validBox(zone.bounds_utm) &&
      (!clausesById.has(zone.clause_id) || clausesById.get(zone.clause_id).applicable_actions.includes(actionType))).map(zone => zone.clause_id))],
    evaluations: evaluations.map(e => ({
      ...e,
      prohibited_clauses: e.prohibited_conflicts.map(c => c.clause_id),
      conditional_clauses: e.conditional_items.map(c => c.clause_id),
    })),
  };
  session.decision_evidence_revision = (session.decision_evidence_revision ?? 0) + 1;
  // Keep the actions for the current batch separate from its frozen search results.
  if (batch && session.candidate_policy_actions?.search_id !== batch.id) {
    session.candidate_policy_actions = {search_id:batch.id, actions:{}};
  }
  for (const candidate of batch?.candidates ?? []) {
    const review = session.latest_policy_check.evaluations.find(e => e.target_id === candidate.id ||
      (e.target_id === 'custom_bounds' && JSON.stringify(e.bounds_utm) === JSON.stringify(candidate.bounds_utm)));
    if (review) {
      reviews[candidate.id] = {...session.latest_policy_check, scope: decisionScope(session,[candidate.id]),
        target_ids: [candidate.id], evaluations: [{...review,target_id:candidate.id}]};
      session.candidate_policy_actions.actions[candidate.id] = actionType;
    }
  }
  return result;
}

import {candidateQuality} from './candidate-quality.js';
import {candidateEvaluationBasis,validCandidateResult} from './candidate-evaluation-state.js';
import {pilotSearchIsCurrent,SEARCH_STRATEGIES} from './pilot-search-state.js';
import {evaluationReadinessMarkdown} from './evaluation-readiness-report.js';
import {evaluationReadiness} from './evaluation-readiness.js';

const policyLabels = {prohibited:'禁止采用', conditional:'附条件', pass_covered_rules:'已覆盖规则通过', pending_verification:'待核查'};

function reviewColumns(review) {
  const policy = review?.policy ?? null;
  const equity = review?.equity;
  const conflicts = policy?.prohibited_conflicts?.map(c => `${c.zone_name}（${c.clause_id}，重叠 ${c.overlap_area_m2}㎡）`) ?? policy?.prohibited_clauses ?? [];
  const conditions = policy?.conditional_items?.map(c => [c.clause_id,...c.required_procedures].join(' · ')) ?? policy?.conditional_clauses ?? [];
  const pending = policy?.pending_categories?.map(c => c.name) ?? [];
  const policyText = policy ? [policy.action_label || policy.action_type, policyLabels[policy.compliance_status], ...conflicts, ...conditions].join(' · ') :
    review?.errors?.policy || '待核查';
  const coverageText = equity ? (equity.priority_zone_coverage_pct == null ? '未设优先区' :
    `${equity.priority_overlap_m2}㎡（${equity.priority_zone_coverage_pct}%），每万元覆盖 ${equity.priority_m2_per_10k_rmb ?? '待核'}㎡`) :
    review?.errors?.equity || '待分析';
  return {policy,equity:equity ?? null,policyText,coverageText,pending,
    boundaryNote:policy?.boundary_source_status === 'pilot_validation_fixture_not_official_survey' ? '试点验证样例' : null};
}

export function candidateDecision(session,area=session?.pilot?.temperature_area,reviews=session?.candidate_reviews){
  const batch=session?.pilot_searches?.at(-1);
  if(!batch||!area)return {status:'missing',title:'从你的目标开始',detail:'保存预算和单价，再生成可比较的空间候选。',rows:[],comparable:false};
  const fresh=pilotSearchIsCurrent(batch,session,area),evaluation=batch.evaluations?.at(-1);
  const rows=batch.candidates.map((candidate,index)=>({id:candidate.id,search_id:batch.id,label:`候选 ${index+1}`,
    strategies:candidate.strategies.map(s=>SEARCH_STRATEGIES[s]),area_m2:candidate.area_m2,cost_rmb:candidate.cost_rmb,
    bounds_utm:candidate.bounds_utm,priority_overlap_m2:candidate.priority_overlap_m2,...candidateQuality(candidate,batch,session,area),
    ...reviewColumns(fresh ? reviews?.[candidate.id] : null)}));
  const completed=rows.filter(row=>row.valid&&validCandidateResult(row.temperature,row,area,batch.scope.site_id));
  const basis=new Set(completed.map(row=>candidateEvaluationBasis(row.temperature,area)));
  const sameBasis=fresh&&rows.length>0&&completed.length===rows.length&&basis.size===1;
  const readiness=sameBasis?evaluationReadiness({rows,completed:completed.length,comparable:true,status:'evaluated'}):null;
  const inconsistent=readiness?.status==='incomparable';
  const comparable=sameBasis&&readiness?.status==='limited_comparison';
  const baseline=comparable?{label:'现状参考',added_cost_rmb:0,baseline_lst_c:completed[0].temperature.baseline_lst_c,delta_lst_c:0}:null;
  let status,title,detail;
  if(!fresh){status='stale';title='条件变了，需要重新比较';detail='历史候选和结果继续保留。请按当前预算与空间约束重新生成候选。';}
  else if(!rows.length){status='empty';title='本轮条件下没有可行候选';detail=batch.notes.join(' ');}
  else if(evaluation?.status==='running'){status='running';title=`正在评价 ${completed.length}/${rows.length} 个候选`;detail='按固定输入逐个运行。你可停止本轮，已完成的结果会保留。';}
  else if(inconsistent){status='incomparable';title=readiness.title;detail=readiness.detail;}
  else if(!comparable&&completed.length===rows.length){status='incomparable';title='评价基准不一致，不能直接选优';detail='模型、参考数据或基线不同。请在同一输入口径下重新评价。';}
  else if(!comparable){status=completed.length?'partial':'unevaluated';title=completed.length?'评价尚未完整完成':'先比较效果，再决定采用';
    detail=completed.length?`已完成 ${completed.length}/${rows.length} 个候选，保留有效结果；未完成的部分可手动重试。`:'一次手动评价本轮候选，查看新增投入是否有模型改善依据；评价后再选择保存的方案。';}
  else if(completed.every(row=>row.temperature.predicted_delta_lst_c<=0)){
    status='no_improvement';title='本轮未得到降温改善证据';
    detail='这些候选满足登记条件，但本次模型没有显示比现状更凉。若以降温为目标，当前结果不足以支持新增投入；先核查场地和覆盖假设，再调整方案。';
  }else{status='model_improvement';title='模型显示改善，仍需核查方案';
    detail='结合新增费用、覆盖偏好和现场条件选择待复核方案。当前模型尚无温差不确定性区间，不能仅凭微小差异确定实际优劣。';}
  for (const row of rows) {
    row.comparisonText = row.temperatureSummary;
    if (!fresh) row.comparisonText = '历史评价';
    else if (status === 'incomparable') row.comparisonText = title;
    else if (!row.temperature) row.comparisonText = row.evaluationStatus === 'failed' ? '评价失败，待重试' : '待手动评价';
    else if (sameBasis && completed.some(other => other.id !== row.id &&
      JSON.stringify(other.temperature.compiled_features.scenario_center) === JSON.stringify(row.temperature.compiled_features.scenario_center))) {
      row.comparisonText = '当前模型无法区分布局';
    }
  }
  const discussable = rows.filter(row => fresh && row.valid && row.policy?.compliance_status !== 'prohibited');
  const cheapest=discussable.toSorted((a,b)=>a.cost_rmb-b.cost_rmb)[0];
  const largest=discussable.toSorted((a,b)=>b.area_m2-a.area_m2)[0];
  const tradeoff=cheapest&&largest&&cheapest.id!==largest.id?{from:cheapest.label,to:largest.label,
    extra_area_m2:largest.area_m2-cheapest.area_m2,extra_cost_rmb:largest.cost_rmb-cheapest.cost_rmb,
    delta_difference_c:comparable?largest.temperature.predicted_delta_lst_c-cheapest.temperature.predicted_delta_lst_c:null}:null;
  return {status,title,detail,rows,comparable,baseline,tradeoff,completed:completed.length,total:rows.length,
    evaluation_id:evaluation?.id??null,evaluation_run_id:evaluation?.run_id??null,evaluation_status:evaluation?.status??null,search_id:batch.id,
    scientific_scope:'registered_historical_cover_scenario_only',implementation_recommended:false};
}

export function candidateComparisonSummary(state) {
  if (!state.rows.length || state.status === 'stale') return [state.detail];
  const eligible = state.rows.filter(row => row.valid && row.policy && ['conditional','pass_covered_rules'].includes(row.policy.compliance_status));
  const lines = [];
  if (eligible.length) {
    const least = eligible.reduce((a,b) => a.cost_rmb <= b.cost_rmb ? a : b);
    lines.push(`在已有政策核查、可继续讨论的候选中，若优先节省投入，${least.label}（${least.id}）的最低建设费为 ${least.cost_rmb} 元。`);
    if (eligible.every(row => row.equity?.priority_zone_coverage_pct != null)) {
      const best = eligible.toSorted((a,b) => b.equity.priority_overlap_m2 - a.equity.priority_overlap_m2 || a.cost_rmb - b.cost_rmb)[0];
      lines.push(`若优先覆盖已登记优先区，${best.label}（${best.id}）覆盖 ${best.equity.priority_overlap_m2}㎡，建设费 ${best.cost_rmb} 元。`);
    }
  }
  return lines;
}

export function candidateDecisionMarkdown(session,reviews){
  const state=candidateDecision(session,session?.pilot?.temperature_area,reviews);
  if(state.status==='missing')return [];
  if(state.status==='stale')return ['', '## 候选比较与本轮判断', state.detail];
  const amount=value=>Number.isFinite(value)?String(value):'未评价';
  return ['', '## 候选比较与本轮判断','',`**${state.title}**`,state.detail,'',
    '| 比较对象 | 面积㎡ | 新增建设费元 | 优先区覆盖 | 政策与待核事项 | 模型温差℃ | 温度依据 |','| --- | ---: | ---: | --- | --- | ---: | --- |',
    `| 现状参考 | — | 0 | — | — | ${state.baseline ? '0（相对自身）' : '—'} | ${state.baseline ? '模型基线 '+state.baseline.baseline_lst_c+'℃' : '无统一模型基线'} |`,
    ...state.rows.map(row=>`| ${row.label}（${row.id}） | ${row.area_m2} | ${row.cost_rmb} | ${row.coverageText} | ${[row.policyText,row.boundaryNote,row.pending.length && '待核：'+row.pending.join('、')].filter(Boolean).join(' · ')} | ${row.temperature?row.temperature.predicted_delta_lst_c.toFixed(3):'未评价'} | ${row.comparisonText} |`),
    ...candidateComparisonSummary(state),
    ...state.rows.map(row => `- ${row.label} 取向：${row.strategies.join('、')}。工具记录：政策 ${row.policy?.evidence_id || '待核查'}，公平性 ${row.equity?.evidence_id || '待分析'}，温度 ${row.evaluationId || (row.temperatureVersion ? '情景 v'+row.temperatureVersion : '未评价')}。`),
    ...state.rows.filter(row => row.policy).map(row => `- ${row.label}（${row.id}）政策依据：${row.policy.policy_sha256}；覆盖条款：${row.policy.covered_clauses?.join('、') || '详见核查记录'}；适用范围 EPSG:32648 [${row.bounds_utm.join(', ')}]。`),
    ...(state.tradeoff?[`新增 ${state.tradeoff.extra_area_m2}㎡需要多投入 ${state.tradeoff.extra_cost_rmb} 元；模型温差变化 ${amount(state.tradeoff.delta_difference_c)}℃。`]:[]),
    '',`候选批次 ${state.search_id}；评价批次 ${state.evaluation_id||'沿用已保存情景的实际结果或待评价'}。`,
    '温差按模型基线减情景预测；负数表示模型预测升温。费用不含养护。现状参照不表示现场无需改善。',
    '结果仅适用于登记的历史覆盖假设；现场实施、人体热舒适和公平性尚待验证。',
    ...evaluationReadinessMarkdown(state)];
}

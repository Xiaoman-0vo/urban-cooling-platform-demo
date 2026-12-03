import {candidateDecision} from '../src/candidate-decision.js';
import {currentCandidateReference,pilotSearchIsCurrent} from '../src/pilot-search-state.js';
import {currentCandidateReviews} from './decision-evidence.mjs';

const actions = new Map([
  ['种乔木','tree_planting'], ['种植乔木','tree_planting'], ['乔木种植','tree_planting'],
  ['地面增绿','ground_greening'], ['开挖','excavation'], ['遮阴构筑物','shade_structure'], ['透水铺装','permeable_paving'],
]);
const budgetChange = /^(?:请|帮我)?(?:把|将)?预算(?:降到|降至|改成|改为|提高到|调整到|调整为|调到|调至)\s*(\d+(?:\.\d+)?)\s*(万|千)?\s*元?(?:\s*[,、]?\s*最低(?:改造)?(?:面积)?(?:还是|仍为|仍是|保持|为)?\s*(\d+)\s*(?:m2|平方米|平米))?$/i;
const choose = /^(?:我选|就选|选|讨论)?\s*候选\s*(\d+)$/;
const ordinal = /候选\s*(\d+)/;
const explain = /^(?:(?:刚才|刚刚)?(?:这|那)?两个(?:候选)?都覆盖(?:了)?\s*(\d+(?:\.\d+)?)\s*(?:m2|平方米|平米)\s*[,、]\s*)?(?:为什么|为啥)(?:推荐|选择|要选|选)(?:了)?(?:择)?(?:这个(?:候选|方案)?|它|候选\s*\d+)$/i;
const changeAction = /^(?:如果|那|请)?(?:把(?:这个(?:候选|方案)?|它|候选\s*\d+))?(?:改成|改为|换成)(.+?)(?:呢|怎么样)?$/;

function interpret(text) {
  const value = text.normalize('NFKC').trim().replace(/[?。!]+$/,'').trim();
  const budget = budgetChange.exec(value);
  if (budget && !/[?？]\s*$/.test(text)) {
    const amount = Number(budget[1]) * ({万:10000,千:1000}[budget[2]] ?? 1);
    return {type:'budget',amount,minimum:budget[3] ? Number(budget[3]) : null};
  }
  const selection = choose.exec(value);
  if (selection) return {type:'select',index:Number(selection[1])-1};
  const named = ordinal.exec(value);
  const index = named ? Number(named[1])-1 : undefined;
  const comparison = explain.exec(value);
  if (comparison) return {type:'explain',index,coverage:comparison[1] == null ? null : Number(comparison[1])};
  const action = changeAction.exec(value);
  if (action && actions.has(action[1])) return {type:'policy',index,action:actions.get(action[1])};
  return null;
}

export function candidateFollowup(session,text,reference) {
  const batch = session.pilot_searches?.at(-1);
  if (!batch) return null;
  const request = interpret(text);
  if (!request) return null;
  if (request.type === 'budget') return {...request,minimum:request.minimum ?? batch.scope.minimum_area_m2};
  if (!pilotSearchIsCurrent(batch,session) || !batch.candidates.length)
    return {type:'unavailable',reply:'当前条件下没有可讨论的候选。请在工作台核对预算和最低面积，再生成候选。'};
  let intent = request;
  if (request.type === 'select' && session.pending_candidate_question?.search_id === batch.id)
    intent = {...session.pending_candidate_question.intent,index:request.index};
  const focused = currentCandidateReference(reference ?? session.discussed_candidate, session);
  const candidate = intent.index !== undefined ? batch.candidates[intent.index] :
    batch.candidates.find(c => c.id === focused?.candidate_id) ?? (batch.candidates.length === 1 ? batch.candidates[0] : null);
  if (!candidate) return {type:'clarify',search_id:batch.id,intent,
    reply:`想讨论哪一个？请回复${batch.candidates.map((c,i) => `“候选 ${i+1}”`).join('、')}，我会接着回答。`};
  return {...intent,reference:{search_id:batch.id,candidate_id:candidate.id}};
}

export function candidateFollowupReply(session,catalog,request) {
  const decision = candidateDecision(session,session.pilot.temperature_area,currentCandidateReviews(session,catalog));
  const row = decision.rows.find(r => r.id === request.reference.candidate_id);
  const name = r => `${r.label}（${r.id}）`;
  if (request.type === 'select') return `现在讨论${name(row)}，改造面积 ${row.area_m2}㎡，建设费 ${row.cost_rmb} 元。`;
  const policy = r => [r.policyText,r.boundaryNote,r.pending.length && `待核实 ${r.pending.join('、')}`].filter(Boolean).join('。');
  if (request.type === 'policy') return `${name(row)}的政策复核结果为${policy(row)}。优先区覆盖沿用本批记录：${row.coverageText}。原温度评价状态：${row.temperatureSummary} 本轮只复核了改造动作。`;
  const coverage = r => r.equity?.priority_zone_coverage_pct != null ? r.equity.priority_overlap_m2 : null;
  const overlap = coverage(row);
  const peers = decision.rows.filter(r => r.id !== row.id && overlap != null && coverage(r) === overlap);
  const lines = [`${name(row)}按“${row.strategies.join('、')}”生成，改造 ${row.area_m2}㎡，建设费 ${row.cost_rmb} 元。优先区覆盖：${row.coverageText}。`];
  if (request.coverage != null && request.coverage !== overlap)
    lines.push(`当前覆盖记录不能证实所选候选覆盖 ${request.coverage}㎡。`);
  for (const other of peers) {
    const diff = Math.round((row.cost_rmb-other.cost_rmb)*100)/100;
    lines.push(`${name(other)}同样覆盖 ${overlap}㎡，改造 ${other.area_m2}㎡，建设费 ${other.cost_rmb} 元。覆盖相同时，${row.label}${diff === 0 ? '与它投入相同' : (diff < 0 ? '少投入 ' : '多投入 ')+Math.abs(diff)+' 元'}。${other.label}政策核查：${policy(other)}。`);
  }
  lines.push(`${row.label}政策核查：${policy(row)}。`, `温度依据：${row.temperatureSummary}`);
  if (row.policy?.compliance_status === 'prohibited') lines.push('现有政策核查结论为禁止采用。');
  else if (peers.length && peers.every(other => row.cost_rmb < other.cost_rmb))
    lines.push(`若优先覆盖与建设费是当前取舍依据，可优先讨论${row.label}，并落实政策核查要求。`);
  return lines.join('\n\n');
}

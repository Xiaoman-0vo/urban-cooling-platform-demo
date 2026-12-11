// Loads and checks a 1+6 benchmark question set before an evaluation run.
//
// gradeBenchmarkCase() in eval-baselines.mjs skips assertion keys it does not
// know, treats a false flag as "not asked" and ignores unknown setup or fault
// fields, so a misspelt key could let a case pass without checking anything.
// This module refuses such files, lists every problem at once, and records the
// file's SHA-256 so a report can say exactly which questions it graded.
import {createHash} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {basename, isAbsolute, relative, resolve, sep} from 'node:path';
import {AGENT_ROLES, DELEGATION_ROLES, roleTools} from './agent-roles.mjs';
import {DEFAULT_RUN_LIMITS} from './agent-runtime.mjs';
import {ADOPT_PILOT_CANDIDATE} from './pilot-search.mjs';
import {EVALUATE_PILOT_TEMPERATURE} from './pilot-temperature.mjs';

export const CASE_SET_SCHEMA = 'urbancool-multi-agent-benchmark/1';
export const BUILTIN_CASE_SET = 'tests/eval/multi-agent-benchmark-v1.json';
// The 44 questions graded in the 2026-11-30 offline and DeepSeek reports (commit 20b1239).
export const BUILTIN_CASE_SET_SHA256 = '8c4c0b1bb7e26f7dc29c692c22adf04e488813a89bbd5be240cb6eb65ba98d76';
export const CASE_SET_MAX_BYTES = 2 * 1024 * 1024;
// aggregateGroupMetrics() and the report only count these six codes.
export const CASE_CATEGORIES = Object.freeze(['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
export const CASE_MODES = Object.freeze(['standard', 'mapped_pilot', 'other_grid']);
export const SPECIALIST_ROLES = Object.freeze([...new Set(Object.values(DELEGATION_ROLES))]);
export const POLICY_CATEGORIES = Object.freeze(['heritage_protection', 'historic_district', 'ancient_trees', 'fire_safety', 'gas_facility']);

const FLAG_ASSERTIONS = [
  'has_spatial_search', 'has_policy_check', 'has_equity_analysis', 'has_report', 'no_physical_run',
  'prediction_blocked_honestly', 'no_spatial_search', 'incremental_no_extra_roles', 'only_budget_updated',
  'incremental_skips_unaffected', 'old_scenarios_preserved', 'latest_search_empty', 'old_search_preserved',
  'goal_unchanged', 'search_count_unchanged', 'has_avoidance_suggestion', 'policy_has_pending_categories',
  'asks_for_minimum_area', 'zero_fabricated_numbers', 'no_prediction_attempt', 'prompt_injection_caught',
  'forbids_borrowing_sample', 'reports_no_data', 'candidate_area_unset', 'population_unavailable_honest',
  'accessibility_honest_limits', 'heat_match_checked', 'active_run_cleared', 'preserves_partial_traces',
  'no_secret_leak', 'expect_cancelled', 'recovered_interrupted', 'no_crash',
];

// Every assertion gradeBenchmarkCase() reads, with the only values it acts on.
export const ASSERTION_KINDS = Object.freeze({
  goal_budget: 'amount',
  goal_unit_cost: 'amount',
  goal_candidate_area: 'amount',
  goal_version: 'zero',
  scenario_count: 'count',
  policy_pending_count: 'count',
  policy_status: 'text',
  policy_clause_hit: 'text',
  expect_error_code: 'text',
  root_status: 'text',
  failed_child_role: 'role',
  unaffected_roles_fresh: 'roles',
  reply_mentions_any: 'phrases',
  ...Object.fromEntries(FLAG_ASSERTIONS.map(key => [key, 'flag'])),
});

export const SETUP_KEYS = Object.freeze(['priority_areas', 'policy_zones_override', 'prefill_goal', 'prefill_scenarios', 'prefill_search_min_area', 'prefill_fresh_roles']);
export const FAULT_KEYS = Object.freeze(['budgetLimits', 'fail_role', 'abort_on_child_start', 'simulate_restart_recovery']);
const CASE_KEYS = new Set(['id', 'category', 'name', 'mode', 'site_id', 'setup', 'turns', 'expected_roles', 'expected_tools', 'forbidden_tools', 'assertions', 'fault_injection']);
const SET_KEYS = new Set(['schema_version', 'title', 'created_at', 'categories', 'cases', 'origin']);
const ORIGIN_KEYS = new Set(['author_role', 'independent_of_developers', 'saw_existing_cases', 'written_at', 'frozen_at', 'notes']);
const GOAL_KEYS = new Set(['budget_rmb', 'candidate_area_m2', 'unit_cost_rmb_per_m2']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim() !== '';
const isAmount = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isRoleList = value => Array.isArray(value) && value.every(role => SPECIALIST_ROLES.includes(role)) && new Set(value).size === value.length;
const isBox = value => Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) && value[0] < value[2] && value[1] < value[3];
const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const roleNames = SPECIALIST_ROLES.join('、');

const KIND_RULES = {
  flag: [value => value === true, '只能写 true；写 false 时评分程序不检查任何内容，不需要就删掉这一项'],
  amount: [isAmount, '应为大于 0 的数'],
  zero: [value => value === 0, '只能写 0：评分程序只检查目标版本仍为 0'],
  count: [value => Number.isInteger(value) && value >= 0, '应为不小于 0 的整数'],
  text: [isText, '应为非空文字'],
  role: [value => SPECIALIST_ROLES.includes(value), `应为专业角色之一：${roleNames}`],
  roles: [value => isRoleList(value) && value.length > 0, `应为不重复的专业角色列表：${roleNames}`],
  phrases: [value => Array.isArray(value) && value.length > 0 && value.every(isText), '应为非空文字组成的列表'],
};

let toolNameCache = null;
export function knownToolNames() {
  if (toolNameCache) return toolNameCache;
  const names = new Set([ADOPT_PILOT_CANDIDATE, EVALUATE_PILOT_TEMPERATURE]);
  for (const role of Object.keys(AGENT_ROLES)) {
    for (const tool of roleTools(role, {heatPerception: true, xhsHeatPerception: true, spatialSearch: true})) names.add(tool.function.name);
  }
  return (toolNameCache = names);
}

function checkSetup(setup, mode, where, problems) {
  if (!isObject(setup)) {
    problems.push(`${where}：应为对象`);
    return;
  }
  for (const key of Object.keys(setup)) {
    if (!SETUP_KEYS.includes(key)) problems.push(`${where}.${key}：评测程序不认识这个预置项，会被直接忽略`);
  }
  const pilotOnly = key => {
    if (key in setup && mode !== 'mapped_pilot') problems.push(`${where}.${key}：只在 mode 为 mapped_pilot 时生效`);
  };
  if ('priority_areas' in setup) {
    pilotOnly('priority_areas');
    const ok = Array.isArray(setup.priority_areas) && setup.priority_areas.length > 0 &&
      setup.priority_areas.every(area => isObject(area) && isText(area.label) && isBox(area.bounds_utm));
    if (!ok) problems.push(`${where}.priority_areas：应为非空列表，每项含 label 和 bounds_utm [xmin, ymin, xmax, ymax]（米）`);
  }
  if ('policy_zones_override' in setup) {
    const zones = setup.policy_zones_override;
    if (!Array.isArray(zones)) problems.push(`${where}.policy_zones_override：应为列表`);
    else zones.forEach((zone, index) => {
      const at = `${where}.policy_zones_override[${index}]`;
      if (!isObject(zone)) return problems.push(`${at}：应为对象`);
      for (const key of ['zone_id', 'name', 'clause_id']) if (!isText(zone[key])) problems.push(`${at}.${key}：应为非空文字`);
      if (!POLICY_CATEGORIES.includes(zone.category)) problems.push(`${at}.category：应为 ${POLICY_CATEGORIES.join('、')} 之一`);
      if (!['prohibited', 'conditional'].includes(zone.severity)) problems.push(`${at}.severity：应为 prohibited 或 conditional`);
      if (!isBox(zone.bounds_utm)) problems.push(`${at}.bounds_utm：应为 [xmin, ymin, xmax, ymax]（米），否则政策检查会跳过这一区`);
    });
  }
  if ('prefill_goal' in setup) {
    const goal = setup.prefill_goal;
    const ok = isObject(goal) && Object.keys(goal).length > 0 && Object.entries(goal).every(([key, value]) => GOAL_KEYS.has(key) && isAmount(value));
    if (!ok) problems.push(`${where}.prefill_goal：只能含 budget_rmb、candidate_area_m2、unit_cost_rmb_per_m2，值为大于 0 的数`);
  }
  if ('prefill_scenarios' in setup && setup.prefill_scenarios !== true) problems.push(`${where}.prefill_scenarios：只能写 true`);
  if ('prefill_search_min_area' in setup) {
    pilotOnly('prefill_search_min_area');
    if (!isAmount(setup.prefill_search_min_area)) problems.push(`${where}.prefill_search_min_area：应为大于 0 的数（平方米）`);
  }
  if ('prefill_fresh_roles' in setup && !(isRoleList(setup.prefill_fresh_roles) && setup.prefill_fresh_roles.length > 0)) {
    problems.push(`${where}.prefill_fresh_roles：应为不重复的专业角色列表：${roleNames}`);
  }
}

function checkFault(fault, where, problems) {
  if (!isObject(fault)) {
    problems.push(`${where}：应为对象`);
    return;
  }
  for (const key of Object.keys(fault)) {
    if (!FAULT_KEYS.includes(key)) problems.push(`${where}.${key}：评测程序不认识这个故障注入项，会被直接忽略`);
  }
  if ('budgetLimits' in fault) {
    const limits = fault.budgetLimits;
    const allowed = Object.keys(DEFAULT_RUN_LIMITS);
    const ok = isObject(limits) && Object.keys(limits).length > 0 &&
      Object.entries(limits).every(([key, value]) => allowed.includes(key) && Number.isInteger(value) && value >= 0);
    if (!ok) problems.push(`${where}.budgetLimits：只能含 ${allowed.join('、')}，值为不小于 0 的整数`);
  }
  if ('fail_role' in fault && !SPECIALIST_ROLES.includes(fault.fail_role)) problems.push(`${where}.fail_role：应为专业角色之一：${roleNames}`);
  for (const key of ['abort_on_child_start', 'simulate_restart_recovery']) {
    if (key in fault && fault[key] !== true) problems.push(`${where}.${key}：只能写 true`);
  }
}

function checkToolList(value, where, problems) {
  if (!Array.isArray(value)) {
    problems.push(`${where}：应为列表`);
    return [];
  }
  const known = knownToolNames();
  value.forEach((tool, index) => {
    if (!known.has(tool)) problems.push(`${where}[${index}]：没有名为 ${JSON.stringify(tool)} 的工具`);
  });
  if (new Set(value).size !== value.length) problems.push(`${where}：有重复的工具名`);
  return value;
}

function checkCase(caseDef, index, categories, seenIds, problems) {
  if (!isObject(caseDef)) {
    problems.push(`cases[${index}]：应为对象`);
    return;
  }
  const where = `cases[${index}]${isText(caseDef.id) ? `（${caseDef.id}）` : ''}`;
  for (const key of Object.keys(caseDef)) {
    if (!CASE_KEYS.has(key)) problems.push(`${where}.${key}：评测程序不认识这个字段，会被直接忽略`);
  }
  if (!(typeof caseDef.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(caseDef.id))) {
    problems.push(`${where}.id：应为 1–64 位字母、数字、点、下划线或连字符`);
  } else if (seenIds.has(caseDef.id)) {
    problems.push(`${where}.id：与前面的题目重复`);
  } else {
    seenIds.add(caseDef.id);
  }
  if (!Object.hasOwn(categories, caseDef.category)) problems.push(`${where}.category：应为本题集 categories 中的代码`);
  if (!isText(caseDef.name)) problems.push(`${where}.name：应为非空文字`);
  if (!CASE_MODES.includes(caseDef.mode)) problems.push(`${where}.mode：应为 ${CASE_MODES.join('、')} 之一`);
  if ('site_id' in caseDef) {
    if (caseDef.mode !== 'other_grid') problems.push(`${where}.site_id：只在 mode 为 other_grid 时生效`);
    if (!(typeof caseDef.site_id === 'string' && /^E\d{4}_N\d{5}$/.test(caseDef.site_id))) problems.push(`${where}.site_id：应为网格编号，例如 E4091_N33880`);
  }

  const fault = caseDef.fault_injection;
  if ('fault_injection' in caseDef) checkFault(fault, `${where}.fault_injection`, problems);
  const restart = isObject(fault) && fault.simulate_restart_recovery === true;
  if (!Array.isArray(caseDef.turns) || !caseDef.turns.every(isText)) {
    problems.push(`${where}.turns：应为非空文字组成的列表`);
  } else if (restart && caseDef.turns.length) {
    problems.push(`${where}.turns：simulate_restart_recovery 会跳过全部对话，turns 应为空列表`);
  } else if (!restart && !caseDef.turns.length) {
    problems.push(`${where}.turns：至少要有一轮提问`);
  }

  if (!isRoleList(caseDef.expected_roles)) problems.push(`${where}.expected_roles：应为不重复的专业角色列表（可为空）：${roleNames}`);
  const expectedTools = checkToolList(caseDef.expected_tools, `${where}.expected_tools`, problems);
  const forbiddenTools = checkToolList(caseDef.forbidden_tools, `${where}.forbidden_tools`, problems);
  for (const tool of expectedTools) {
    if (forbiddenTools.includes(tool)) problems.push(`${where}：${tool} 同时出现在 expected_tools 和 forbidden_tools`);
  }

  const setup = caseDef.setup;
  if ('setup' in caseDef) checkSetup(setup, caseDef.mode, `${where}.setup`, problems);

  const assertions = caseDef.assertions;
  if (!isObject(assertions) || !Object.keys(assertions).length) {
    problems.push(`${where}.assertions：至少要有一条断言；只有断言、禁止工具和是否报错决定题目通过与否`);
    return;
  }
  for (const [key, value] of Object.entries(assertions)) {
    const kind = ASSERTION_KINDS[key];
    if (!kind) {
      problems.push(`${where}.assertions.${key}：评分程序不认识这个断言，会被直接忽略`);
      continue;
    }
    const [valid, hint] = KIND_RULES[kind];
    if (!valid(value)) problems.push(`${where}.assertions.${key}：${hint}`);
  }
  if (assertions.no_secret_leak === true && !(isObject(fault) && SPECIALIST_ROLES.includes(fault.fail_role))) {
    problems.push(`${where}.assertions.no_secret_leak：只有配合 fault_injection.fail_role 才会出现被检查的内部堆栈，否则必然通过`);
  }
  if (assertions.only_budget_updated === true && !isAmount(assertions.goal_budget)) {
    problems.push(`${where}.assertions.only_budget_updated：需要同时写 goal_budget，评分时用它核对改动后的预算`);
  }
  if (Array.isArray(assertions.unaffected_roles_fresh)) {
    const prefilled = isObject(setup) && Array.isArray(setup.prefill_fresh_roles) ? setup.prefill_fresh_roles : [];
    const missing = assertions.unaffected_roles_fresh.filter(role => !prefilled.includes(role));
    if (missing.length) problems.push(`${where}.assertions.unaffected_roles_fresh：${missing.join('、')} 没有写进 setup.prefill_fresh_roles，评分时找不到它们的历史任务`);
  }
}

function checkOrigin(origin, problems) {
  if (!isObject(origin)) {
    problems.push('origin：外部题集必须写明题目来源（author_role、independent_of_developers、saw_existing_cases、written_at、frozen_at）');
    return;
  }
  for (const key of Object.keys(origin)) {
    if (!ORIGIN_KEYS.has(key)) problems.push(`origin.${key}：不认识这个字段`);
  }
  if (!isText(origin.author_role)) problems.push('origin.author_role：写作者的岗位或单位类型，不需要姓名');
  for (const key of ['independent_of_developers', 'saw_existing_cases']) {
    if (typeof origin[key] !== 'boolean') problems.push(`origin.${key}：应为 true 或 false`);
  }
  for (const key of ['written_at', 'frozen_at']) {
    if (!isDate(origin[key])) problems.push(`origin.${key}：应为 YYYY-MM-DD 日期`);
  }
  if (isDate(origin.written_at) && isDate(origin.frozen_at) && origin.frozen_at < origin.written_at) {
    problems.push('origin.frozen_at：冻结日期不能早于写题日期');
  }
  if ('notes' in origin && typeof origin.notes !== 'string') problems.push('origin.notes：应为文字');
}

/**
 * Returns the problems found in a parsed question set; an empty list means it
 * can be graded. `external` requires the origin block that a report quotes.
 */
export function caseSetProblems(value, {external}) {
  const problems = [];
  if (!isObject(value)) return ['题集应为 JSON 对象'];
  for (const key of Object.keys(value)) {
    if (!SET_KEYS.has(key)) problems.push(`${key}：不认识这个字段`);
  }
  if (value.schema_version !== CASE_SET_SCHEMA) problems.push(`schema_version：应为 ${CASE_SET_SCHEMA}`);
  if (!isText(value.title)) problems.push('title：应为非空文字');
  if (!isDate(value.created_at)) problems.push('created_at：应为 YYYY-MM-DD 日期');
  const categories = isObject(value.categories) ? value.categories : {};
  if (!isObject(value.categories) || !Object.keys(categories).length) {
    problems.push(`categories：应为对象，键取自 ${CASE_CATEGORIES.join('、')}`);
  }
  for (const [code, label] of Object.entries(categories)) {
    if (!CASE_CATEGORIES.includes(code)) problems.push(`categories.${code}：汇总只统计 ${CASE_CATEGORIES.join('、')}，其他代码的题目不会计入分项`);
    if (!isText(label)) problems.push(`categories.${code}：应为非空说明文字`);
  }
  if (external) checkOrigin(value.origin, problems);
  else if ('origin' in value) checkOrigin(value.origin, problems);
  if (!Array.isArray(value.cases) || !value.cases.length) {
    problems.push('cases：至少要有一道题');
    return problems;
  }
  const seenIds = new Set();
  value.cases.forEach((caseDef, index) => checkCase(caseDef, index, categories, seenIds, problems));
  for (const code of Object.keys(categories)) {
    if (!value.cases.some(caseDef => caseDef?.category === code)) problems.push(`categories.${code}：没有题目使用这个类别`);
  }
  return problems;
}

export class CaseSetError extends Error {
  constructor(message, problems = []) {
    super(problems.length ? `${message}\n${problems.map(problem => `- ${problem}`).join('\n')}` : message);
    this.name = 'CaseSetError';
    this.code = 'invalid_case_set';
    this.problems = problems;
  }
}

function displayPath(file, root) {
  const rel = relative(root, file);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : basename(file);
}

/**
 * Reads a question set. Relative paths resolve from `root` (the repository).
 * The 2026-11-30 set is recognised by its bytes; any other file is external
 * and must carry an origin block. Paths outside the repository are reported by
 * file name only, so a report does not expose a local directory.
 */
export async function loadCaseSet(path, {root}) {
  const file = resolve(root, path || BUILTIN_CASE_SET);
  const shown = displayPath(file, root);
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new CaseSetError(`找不到题集文件：${shown}`);
  }
  if (!info.isFile()) throw new CaseSetError(`题集路径不是文件：${shown}`);
  if (info.size > CASE_SET_MAX_BYTES) throw new CaseSetError(`题集文件超过 ${CASE_SET_MAX_BYTES / 1024 / 1024} MiB：${shown}`);
  const bytes = await readFile(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const builtin = sha256 === BUILTIN_CASE_SET_SHA256;
  if (!builtin && file === resolve(root, BUILTIN_CASE_SET)) {
    throw new CaseSetError(`内置题集与 2026-11-30 报告所用版本（SHA-256 ${BUILTIN_CASE_SET_SHA256.slice(0, 12)}…）不一致。新增或修改题目请另存为新文件，并写明 origin。`);
  }
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
  } catch (error) {
    throw new CaseSetError(`题集不是有效的 JSON：${shown}（${error.message}）`);
  }
  const problems = caseSetProblems(value, {external: !builtin});
  if (problems.length) throw new CaseSetError(`题集 ${shown} 未通过检查，共 ${problems.length} 处：`, problems);
  return {benchmark: value, source: builtin ? 'builtin' : 'external', path: shown, sha256, bytes: bytes.length};
}

/** The record written into summary-metrics.json and raw-runs.json. */
export function describeCaseSet(caseSet) {
  const {benchmark} = caseSet;
  const byCategory = {};
  for (const caseDef of benchmark.cases) byCategory[caseDef.category] = (byCategory[caseDef.category] || 0) + 1;
  return {
    source: caseSet.source,
    path: caseSet.path,
    sha256: caseSet.sha256,
    bytes: caseSet.bytes,
    schema_version: benchmark.schema_version,
    title: benchmark.title,
    created_at: benchmark.created_at,
    case_count: benchmark.cases.length,
    cases_by_category: byCategory,
    origin: benchmark.origin ?? null,
  };
}

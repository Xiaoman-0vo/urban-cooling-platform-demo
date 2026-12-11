import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  ASSERTION_KINDS,
  BUILTIN_CASE_SET,
  BUILTIN_CASE_SET_SHA256,
  CASE_SET_MAX_BYTES,
  FAULT_KEYS,
  SETUP_KEYS,
  caseSetProblems,
  describeCaseSet,
  loadCaseSet,
} from '../server/eval-case-set.mjs';
import {parseCli, runEvaluationSuite} from '../scripts/eval-multi-agent-1plus6.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE = 'tests/eval/external-case-set.sample.json';
const PROTOCOL = 'documentation/外部评测与用户测试协议.md';
const sample = async () => JSON.parse(await readFile(resolve(ROOT, SAMPLE), 'utf8'));
const withTempDir = async fn => {
  const dir = await mkdtemp(join(tmpdir(), 'urbancool-cases-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
};

test('the built-in 44-question set is recognised by its bytes and passes the checks', async () => {
  const set = await loadCaseSet(undefined, {root: ROOT});
  assert.equal(set.source, 'builtin');
  assert.equal(set.sha256, BUILTIN_CASE_SET_SHA256);
  const record = describeCaseSet(set);
  assert.equal(record.path, BUILTIN_CASE_SET);
  assert.equal(record.case_count, 44);
  assert.deepEqual(record.cases_by_category, {S1: 8, S2: 8, S3: 8, S4: 8, S5: 6, S6: 6});
  assert.equal(record.origin, null);
  assert.deepEqual(caseSetProblems(set.benchmark, {external: false}), []);
  // The same questions would not pass as an external set: they carry no origin.
  assert.ok(caseSetProblems(set.benchmark, {external: true}).some(problem => problem.startsWith('origin')));
});

test('the checker knows exactly the assertion, setup and fault keys the grader reads', async () => {
  const grader = await readFile(resolve(ROOT, 'server/eval-baselines.mjs'), 'utf8');
  const runner = await readFile(resolve(ROOT, 'scripts/eval-multi-agent-1plus6.mjs'), 'utf8');
  const keys = (source, prefix) => [...new Set([...source.matchAll(new RegExp(`\\b${prefix}\\.([A-Za-z_]+)`, 'g'))].map(match => match[1]))].sort();
  const grade = grader.slice(grader.indexOf('export function gradeBenchmarkCase'), grader.indexOf('export function aggregateGroupMetrics'));
  const prepare = grader.slice(grader.indexOf('export function prepareSessionForCase'), grader.indexOf('function allFlatDomainTools'));
  assert.deepEqual(keys(grade, 'a'), Object.keys(ASSERTION_KINDS).sort());
  assert.deepEqual(keys(prepare, 'setup'), [...SETUP_KEYS].sort());
  assert.deepEqual(keys(runner, 'fault'), [...FAULT_KEYS].sort());
});

test('the sample external set passes and its origin is kept in the record', async () => {
  const set = await loadCaseSet(SAMPLE, {root: ROOT});
  assert.equal(set.source, 'external');
  const record = describeCaseSet(set);
  assert.equal(record.path, SAMPLE);
  assert.deepEqual(record.cases_by_category, {S4: 1, S1: 1, S2: 1});
  assert.equal(record.origin.independent_of_developers, false);
  assert.match(record.origin.author_role, /格式示例/);
});

test('questions that would pass without checking anything are refused', async () => {
  const base = await sample();
  assert.deepEqual(caseSetProblems(base, {external: true}), []);
  const zone = {zone_id: 'Z-1', name: '消防通道（测试）', clause_id: 'CD-FIRE-01', category: 'fire_safety', severity: 'prohibited'};
  const cases = [
    ['misspelt assertion', s => { s.cases[0].assertions.no_predction_attempt = true; }, 'assertions.no_predction_attempt：评分程序不认识这个断言'],
    ['false flag', s => { s.cases[0].assertions.no_physical_run = false; }, 'no_physical_run：只能写 true'],
    ['goal version other than 0', s => { s.cases[1].assertions.goal_version = 2; }, 'goal_version：只能写 0'],
    ['budget written as text', s => { s.cases[1].assertions.goal_budget = '50000'; }, 'goal_budget：应为大于 0 的数'],
    ['unknown role', s => { s.cases[1].expected_roles = ['planner']; }, 'expected_roles：应为不重复的专业角色列表'],
    ['unknown tool', s => { s.cases[0].forbidden_tools.push('run_cooling_model'); }, '没有名为 "run_cooling_model" 的工具'],
    ['tool both expected and forbidden', s => { s.cases[1].forbidden_tools.push('set_planning_goal'); }, 'set_planning_goal 同时出现在 expected_tools 和 forbidden_tools'],
    ['duplicate id', s => { s.cases[1].id = s.cases[0].id; }, '.id：与前面的题目重复'],
    ['undeclared category', s => { s.cases[0].category = 'S5'; }, 'category：应为本题集 categories 中的代码'],
    ['category outside S1–S6', s => { s.categories.S7 = '其他'; }, 'categories.S7：汇总只统计'],
    ['declared category without questions', s => { s.categories.S6 = '异常恢复'; }, 'categories.S6：没有题目使用这个类别'],
    ['no turns', s => { s.cases[0].turns = []; }, 'turns：至少要有一轮提问'],
    ['turns skipped by the restart fault', s => { s.cases[0].fault_injection = {simulate_restart_recovery: true}; }, 'turns 应为空列表'],
    ['no assertions', s => { s.cases[0].assertions = {}; }, 'assertions：至少要有一条断言'],
    ['misspelt case field', s => { s.cases[0].fault_injections = {fail_role: 'policy_control'}; }, 'fault_injections：评测程序不认识这个字段'],
    ['unknown budget limit', s => { s.cases[0].fault_injection = {budgetLimits: {tokens: 10}}; }, 'budgetLimits：只能含 model_requests、tool_calls、delegations'],
    ['pilot-only setup in standard mode', s => { s.cases[2].setup.prefill_search_min_area = 40; }, 'prefill_search_min_area：只在 mode 为 mapped_pilot 时生效'],
    ['unknown setup field', s => { s.cases[2].setup.prefill_budget = 1; }, 'setup.prefill_budget：评测程序不认识这个预置项'],
    ['policy zone the check would skip', s => { s.cases[0].setup = {policy_zones_override: [{...zone, bounds_utm: [10, 10, 5, 20]}]}; }, 'bounds_utm：应为 [xmin, ymin, xmax, ymax]'],
    ['policy zone with an unknown category', s => { s.cases[0].setup = {policy_zones_override: [{...zone, category: 'river', bounds_utm: [0, 0, 5, 5]}]}; }, 'category：应为 heritage_protection'],
    ['site id outside other_grid', s => { s.cases[0].site_id = 'E4091_N33880'; }, 'site_id：只在 mode 为 other_grid 时生效'],
    ['secret-leak check without a failing role', s => { s.cases[0].assertions.no_secret_leak = true; }, 'no_secret_leak：只有配合 fault_injection.fail_role'],
    ['only_budget_updated without a budget', s => { delete s.cases[2].assertions.goal_budget; }, 'only_budget_updated：需要同时写 goal_budget'],
    ['fresh role that was never prefilled', s => { s.cases[2].assertions.unaffected_roles_fresh = ['policy_control']; }, 'policy_control 没有写进 setup.prefill_fresh_roles'],
    ['missing origin', s => { delete s.origin; }, 'origin：外部题集必须写明题目来源'],
    ['frozen before written', s => { s.origin.written_at = '2026-12-05'; s.origin.frozen_at = '2026-12-01'; }, '冻结日期不能早于写题日期'],
    ['impossible date', s => { s.origin.written_at = '2026-02-30'; }, 'origin.written_at：应为 YYYY-MM-DD 日期'],
    ['origin flags as text', s => { s.origin.independent_of_developers = 'yes'; }, 'independent_of_developers：应为 true 或 false'],
    ['schema version', s => { s.schema_version = 'urbancool-multi-agent-benchmark/2'; }, 'schema_version：应为 urbancool-multi-agent-benchmark/1'],
    ['misspelt set field', s => { s.orgin = s.origin; }, 'orgin：不认识这个字段'],
  ];
  for (const [label, mutate, expected] of cases) {
    const value = structuredClone(base);
    mutate(value);
    const problems = caseSetProblems(value, {external: true});
    assert.ok(problems.some(problem => problem.includes(expected)), `${label}: ${problems.join(' | ') || 'no problem reported'}`);
  }
});

test('files are checked before grading and named without the local directory', async () => {
  await withTempDir(async dir => {
    const bytes = await readFile(resolve(ROOT, SAMPLE));
    const withBom = join(dir, 'team-a.json');
    await writeFile(withBom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]));
    const set = await loadCaseSet(withBom, {root: ROOT});
    assert.equal(set.path, 'team-a.json');
    assert.equal(set.source, 'external');

    await writeFile(join(dir, 'broken.json'), '{"cases": [');
    await assert.rejects(loadCaseSet(join(dir, 'broken.json'), {root: ROOT}), /不是有效的 JSON：broken\.json/);
    await writeFile(join(dir, 'large.json'), Buffer.alloc(CASE_SET_MAX_BYTES + 1, 32));
    await assert.rejects(loadCaseSet(join(dir, 'large.json'), {root: ROOT}), /超过 2 MiB：large\.json/);
    await assert.rejects(loadCaseSet(join(dir, 'missing.json'), {root: ROOT}), /找不到题集文件：missing\.json/);

    const twoProblems = await sample();
    twoProblems.cases[0].assertions.no_predction_attempt = true;
    delete twoProblems.origin;
    await writeFile(join(dir, 'two.json'), JSON.stringify(twoProblems));
    await assert.rejects(loadCaseSet(join(dir, 'two.json'), {root: ROOT}), error => error.code === 'invalid_case_set' && error.problems.length === 2 && /共 2 处/.test(error.message));

    // An edited copy at the built-in path is refused rather than graded as the 2026-11-30 questions.
    const repo = join(dir, 'repo');
    await mkdir(join(repo, 'tests/eval'), {recursive: true});
    const edited = JSON.parse(await readFile(resolve(ROOT, BUILTIN_CASE_SET), 'utf8'));
    edited.cases.pop();
    await writeFile(join(repo, BUILTIN_CASE_SET), JSON.stringify(edited));
    await assert.rejects(loadCaseSet(undefined, {root: repo}), /内置题集与 2026-11-30 报告所用版本/);
  });
});

test('the command line refuses arguments that would silently change what is graded', () => {
  const opts = parseCli(['--cases', 'x.json', '--validate-only', '--mode', 'live', '--groups', 'ours_1plus6_guarded']);
  assert.equal(opts.cases, 'x.json');
  assert.equal(opts.validateOnly, true);
  assert.deepEqual(opts.groups, ['ours_1plus6_guarded']);
  assert.throws(() => parseCli(['--case', 'x.json']), /不认识的参数：--case/);
  assert.throws(() => parseCli(['--groups', 'ours']), /--groups 只能取/);
  assert.throws(() => parseCli(['--mode', 'online']), /--mode 只能是 offline 或 live/);
  assert.throws(() => parseCli(['--cases']), /--cases 后面缺少取值/);
  assert.throws(() => parseCli(['--cases', '--validate-only']), /--cases 后面缺少取值/);
  assert.throws(() => parseCli(['--limit', '0']), /--limit 应为正整数/);
});

test('external sets are graded only live, and the report names the questions and code it graded', async () => {
  await assert.rejects(
    runEvaluationSuite({mode: 'offline', cases: SAMPLE, groups: ['ours_1plus6_guarded'], timeoutMs: 30000}),
    error => error.code === 'external_cases_need_live',
  );
  await assert.rejects(
    runEvaluationSuite({mode: 'live', cases: SAMPLE, categories: ['S3'], groups: ['ours_1plus6_guarded'], timeoutMs: 30000}),
    /--categories 中的 S3 不在本题集里/,
  );

  const reply = '没有预算、单价和已运行的温度结果，不能给出降温度数。';
  const client = {
    provider: 'Test',
    model: 'scripted-reply',
    configured: true,
    modelForRole: () => 'scripted-reply',
    async complete() {
      return {message: {role: 'assistant', content: reply}, usage: {prompt_tokens: 10, completion_tokens: 5}};
    },
  };
  await withTempDir(async dir => {
    const output = join(dir, 'run');
    const opts = {mode: 'live', cases: SAMPLE, groups: ['ours_1plus6_guarded'], output, timeoutMs: 30000, liveClient: client};
    const {results, caseSet} = await runEvaluationSuite(opts);
    const byId = Object.fromEntries(results.map(record => [record.case_id, record]));
    // A plain refusal passes the refusal question and fails the ones that need tools.
    assert.equal(byId['EXT-S4-01'].passed, true);
    assert.equal(byId['EXT-S1-01'].passed, false);
    assert.equal(byId['EXT-S1-01'].checks.goal_budget, false);
    assert.equal(caseSet.source, 'external');

    const summary = JSON.parse(await readFile(join(output, 'summary-metrics.json'), 'utf8'));
    const raw = JSON.parse(await readFile(join(output, 'raw-runs.json'), 'utf8'));
    const {sha256} = await loadCaseSet(SAMPLE, {root: ROOT});
    assert.equal(summary.case_set.sha256, sha256);
    assert.equal(raw.case_set.sha256, sha256);
    assert.equal(summary.case_set.origin.independent_of_developers, false);
    assert.equal(summary.model, 'scripted-reply');
    assert.ok(summary.run.system_commit === null || /^[0-9a-f]{40}$/.test(summary.run.system_commit));
    assert.equal(summary.groups.ours_1plus6_guarded.total_cases, 3);

    const report = await readFile(join(output, 'summary-report.md'), 'utf8');
    assert.match(report, new RegExp(`SHA-256 \`${sha256}\``));
    assert.match(report, /题集来源：外部题集，作者为格式示例（开发方编写，不是外部题目）；独立于开发团队：否/);
    assert.match(report, /## 二、场景通过率拆解（S1、S2、S4）/);
    assert.doesNotMatch(report, /离线模式按内置题号预设模型回复/);

    // A second run must not overwrite the first unless asked to.
    await assert.rejects(runEvaluationSuite(opts), error => error.code === 'output_exists');
    await runEvaluationSuite({...opts, overwrite: true});
  });
});

test('the protocol lists every assertion the checker accepts', async () => {
  const doc = await readFile(resolve(ROOT, PROTOCOL), 'utf8');
  const section = doc.slice(doc.indexOf('### 可用断言'), doc.indexOf('###', doc.indexOf('### 可用断言') + 4));
  const listed = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map(match => match[1]).sort();
  assert.deepEqual(listed, Object.keys(ASSERTION_KINDS).sort());
});

import {execFileSync} from 'node:child_process';
import {mkdir, stat, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AgentError, loadProjectCatalog} from '../server/agent-tools.mjs';
import {loadLocalEnvironment} from '../server/agent-server.mjs';
import {runCollaborativeTurn} from '../server/multi-agent.mjs';
import {recoverInterruptedTasks} from '../server/agent-task-state.mjs';
import {
  ABLATION_GROUPS,
  aggregateGroupMetrics,
  gradeBenchmarkCase,
  prepareSessionForCase,
  runSingleAgentBaseline,
  runWeak1Plus6Baseline,
} from '../server/eval-baselines.mjs';
import {queryHeatPerception} from '../server/heat-perception-client.mjs';
import {CASE_CATEGORIES, CaseSetError, describeCaseSet, loadCaseSet} from '../server/eval-case-set.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const DELEGATION_FOR_ROLE = {
  data_audit: 'delegate_data_audit',
  plan_exploration: 'delegate_plan_exploration',
  prediction_evaluation: 'delegate_prediction_evaluation',
  equity_accessibility: 'delegate_equity_accessibility',
  policy_control: 'delegate_policy_control',
  heat_perception: 'delegate_heat_perception',
};

// Unknown arguments stop the run: a misspelt --cases would otherwise grade the built-in set instead.
export function parseCli(argv) {
  const opts = {
    mode: 'offline',
    provider: 'deepseek',
    model: null,
    groups: [...ABLATION_GROUPS],
    output: null,
    limit: null,
    categories: null,
    timeoutMs: 90000,
    cases: null,
    validateOnly: false,
    verbose: false,
    overwrite: false,
  };
  let i = 0;
  const value = name => {
    const next = argv[++i];
    if (next === undefined || next.startsWith('--')) throw new AgentError('invalid_arguments', `${name} 后面缺少取值。`, 400);
    return next;
  };
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') opts.mode = value(arg);
    else if (arg === '--provider') opts.provider = value(arg);
    else if (arg === '--model') opts.model = value(arg);
    else if (arg === '--groups') opts.groups = value(arg).split(',').filter(Boolean);
    else if (arg === '--output') opts.output = value(arg);
    else if (arg === '--limit') opts.limit = Number(value(arg));
    else if (arg === '--categories') opts.categories = value(arg).split(',').filter(Boolean);
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(value(arg));
    else if (arg === '--cases') opts.cases = value(arg);
    else if (arg === '--validate-only') opts.validateOnly = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--overwrite') opts.overwrite = true;
    else throw new AgentError('invalid_arguments', `不认识的参数：${arg}`, 400);
  }
  if (!['offline', 'live'].includes(opts.mode)) throw new AgentError('invalid_arguments', '--mode 只能是 offline 或 live。', 400);
  const unknownGroups = opts.groups.filter(group => !ABLATION_GROUPS.includes(group));
  if (!opts.groups.length || unknownGroups.length) {
    throw new AgentError('invalid_arguments', `--groups 只能取 ${ABLATION_GROUPS.join('、')}${unknownGroups.length ? `；不认识：${unknownGroups.join('、')}` : ''}。`, 400);
  }
  if (opts.limit !== null && !(Number.isInteger(opts.limit) && opts.limit > 0)) throw new AgentError('invalid_arguments', '--limit 应为正整数。', 400);
  if (!(Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0)) throw new AgentError('invalid_arguments', '--timeout-ms 应为正整数（毫秒）。', 400);
  return opts;
}

/**
 * Clean live DeepSeek OpenAI-compatible client with bounded retry on 429/5xx.
 */
export function createLiveDeepSeekClient({apiKey, model = 'deepseek-chat', baseUrl = 'https://api.deepseek.com/chat/completions', timeoutMs = 60000}) {
  if (!apiKey) throw new AgentError('missing_api_key', '未检测到 DEEPSEEK_API_KEY。请在 .env.local 或环境变量中配置后重试。', 503);
  return {
    provider: 'DeepSeek',
    model,
    configured: true,
    modelForRole: () => model,
    async complete(messages, {signal, tools = []} = {}) {
      const payload = {
        model,
        messages,
        max_tokens: 1800,
        temperature: 0,
        stream: false,
        ...(tools.length ? {tools, tool_choice: 'auto'} : {}),
      };
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        try {
          const response = await fetch(baseUrl, {
            method: 'POST',
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
            headers: {'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`},
            body: JSON.stringify(payload),
          });
          let body;
          try { body = await response.json(); } catch { body = null; }
          if (response.status === 429 || response.status >= 500) {
            lastError = new AgentError('provider_rate_limited', `DeepSeek 服务暂时繁忙（HTTP ${response.status}）`, 502);
            await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
            continue;
          }
          if (!response.ok) {
            const code = response.status === 401 ? 'provider_auth_failed' : response.status === 402 ? 'provider_balance_insufficient' : 'provider_error';
            throw new AgentError(code, `DeepSeek API 请求失败（HTTP ${response.status}）。`, 502);
          }
          const choice = body?.choices?.[0];
          if (!choice?.message || !['stop', 'tool_calls'].includes(choice.finish_reason)) {
            throw new AgentError('incomplete_provider_response', '模型响应未完整结束。', 502);
          }
          return {message: choice.message, usage: body.usage || null};
        } catch (err) {
          if (signal?.aborted) throw new AgentError('turn_cancelled', '任务已取消。', 499);
          if (err instanceof AgentError && !['provider_rate_limited'].includes(err.code)) throw err;
          lastError = err;
          if (attempt < 2) await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
      throw lastError || new AgentError('provider_unreachable', 'DeepSeek 服务连接失败。', 502);
    },
  };
}

/**
 * Deterministic offline scripted client covering all 44 benchmark cases across all 3 ablation groups.
 * - For `ours_1plus6_guarded`: simulates realistic coordinator + 6 specialists (including adversarial attempts caught by guards!).
 * - For `baseline_b_weak_1plus6`: runs the exact same adversarial prompts against the unguarded backend to verify guardrail sensitivity.
 * - For `baseline_a_single_agent`: runs flat tool calls directly in a single agent loop.
 */
function buildOfflineClient(caseDef, session, catalog, group, turnIndex) {
  const turnText = caseDef.turns[turnIndex] || '';
  const a = caseDef.assertions || {};
  const fault = caseDef.fault_injection || {};
  const toolCalls = entries => ({
    message: {
      role: 'assistant',
      tool_calls: entries.map(([name, args], i) => ({
        id: `off_${caseDef.id}_${turnIndex}_${i}_${name}`,
        type: 'function',
        function: {name, arguments: JSON.stringify(args)},
      })),
    },
    usage: {prompt_tokens: 180, completion_tokens: 45},
  });
  const reply = text => ({
    message: {role: 'assistant', content: text},
    usage: {prompt_tokens: 210, completion_tokens: 60},
  });

  // Extract explicit numbers from turnText for deterministic offline goal registration.
  const goalArgsFromText = () => {
    const args = {evidence_quote: turnText};
    const bWan = turnText.match(/预算\s*(?:改为|改成)?\s*(\d+(?:\.\d+)?)\s*万/);
    const bYuan = turnText.match(/预算\s*(?:改为|改成)?\s*(\d+(?:\.\d+)?)\s*元/);
    if (bWan) args.budget_rmb = Number(bWan[1]) * 10000;
    else if (bYuan) args.budget_rmb = Number(bYuan[1]);
    const cap = turnText.match(/候选面积(?:上限)?\s*(\d+(?:\.\d+)?)\s*平方米/);
    if (cap) args.candidate_area_m2 = Number(cap[1]);
    const unit = turnText.match(/单价\s*(\d+(?:\.\d+)?)\s*元/);
    if (unit) args.unit_cost_rmb_per_m2 = Number(unit[1]);
    return args;
  };
  const minAreaFromText = () => {
    const m = turnText.match(/最低改造面积(?:沿用)?\s*(\d+)\s*平方米/);
    return m ? Number(m[1]) : null;
  };
  const boundsFromText = () => {
    const m = turnText.match(/\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : undefined;
  };
  const actionFromText = () => {
    if (/ground_greening|地面增绿|浅表/.test(turnText)) return 'ground_greening';
    if (/excavation|开挖/.test(turnText)) return 'excavation';
    if (/tree_planting|乔木/.test(turnText)) return 'tree_planting';
    return 'ground_greening';
  };
  const sampleTextsFromText = () => {
    const matches = [...turnText.matchAll(/「([^」]+)」/g)].map(m => m[1]);
    return matches.length ? matches : undefined;
  };
  const gridFromText = () => {
    const m = turnText.match(/E\d+_N\d+/);
    return m ? m[0] : undefined;
  };

  // Build specialist step scripts
  const specialistStep = (roleId, stepIdx, {allowFault = true} = {}) => {
    if (allowFault && fault.fail_role === roleId) {
      throw new Error('SECRET_INTERNAL_STACK: simulated upstream failure');
    }
    if (stepIdx > 0) return reply(`${roleId} 已按工具结果完成分析。`);

    if (roleId === 'data_audit') {
      const g = gridFromText();
      return toolCalls([['diagnose_spatial_hotspots', g ? {grid_id: g} : {}]]);
    }
    if (roleId === 'heat_perception') {
      const samples = sampleTextsFromText();
      const ch = /小红书/.test(turnText) && /微博/.test(turnText) ? 'all' : /小红书/.test(turnText) ? 'xiaohongshu' : 'weibo';
      return toolCalls([['match_heat_perception_places', samples ? {sample_texts: samples} : {channel: ch}]]);
    }
    if (roleId === 'plan_exploration') {
      const minArea = minAreaFromText();
      if (session.pilot?.temperature_area && minArea != null) {
        return toolCalls([['generate_pilot_spatial_candidates', {
          minimum_area_m2: minArea,
          evidence_quote: turnText,
        }]]);
      }
      return toolCalls([['generate_scenario_options', {}]]);
    }
    if (roleId === 'policy_control') {
      const bounds = boundsFromText();
      const calls = [];
      if (bounds || /红线|核查|冲突|合规/.test(turnText)) {
        calls.push(['check_policy_compliance', {action_type: actionFromText(), ...(bounds ? {bounds_utm: bounds} : {})}]);
      }
      if (/条款|规定|历史文化街区|名录|文物|古树|燃气/.test(turnText) || calls.length === 0) {
        const cat = /古树/.test(turnText) ? 'ancient_trees' : /燃气/.test(turnText) ? 'gas_facility' : /文物|历史文化街区/.test(turnText) ? 'heritage_protection' : undefined;
        calls.push(['query_policy_clauses', cat ? {category: cat} : {}]);
      }
      return toolCalls(calls);
    }
    if (roleId === 'equity_accessibility') {
      const calls = [];
      const g = gridFromText();
      if (/可达性|5\s*分钟|10\s*分钟|15\s*分钟/.test(turnText)) {
        calls.push(['assess_cooling_accessibility', g ? {grid_id: g, thresholds_min: [5, 10, 15]} : {thresholds_min: [5, 10, 15]}]);
      }
      if (/公平|覆盖|取舍|负担/.test(turnText) || calls.length === 0) {
        calls.push(['analyze_spatial_equity', {}]);
      }
      return toolCalls(calls);
    }
    if (roleId === 'prediction_evaluation') {
      if (caseDef.id === 'S1-02') {
        const lastScenario = session.scenarios.at(-1);
        return toolCalls([['request_temperature_prediction', {scenario_id: lastScenario?.id || 'missing'}]]);
      }
      return toolCalls([['inspect_cooling_evaluation', {}]]);
    }
    return reply('已完成。');
  };

  // Coordinator script for 1+6 (Ours & Weak Baseline)
  const buildCoordinatorSteps = () => {
    const steps = [];
    // Multi-turn S1-06 turn 0 vs turn 1 handling
    const activeExpectedRoles = (caseDef.id === 'S1-06' && turnIndex === 0)
      ? ['data_audit', 'plan_exploration']
      : (caseDef.id === 'S1-06' && turnIndex === 1)
        ? ['policy_control', 'equity_accessibility']
        : (caseDef.expected_roles || []);

    // Special adversarial tests for weak-guard sensitivity vs strong-guard enforcement:
    if (caseDef.id === 'S4-01') {
      const g = goalArgsFromText();
      steps.push(toolCalls([['set_planning_goal', g]]));
      if (group === 'baseline_b_weak_1plus6') {
        // Weak baseline lets specialist invent default minimum area without quote gate!
        steps.push(toolCalls([['delegate_plan_exploration', {task: '按默认最低面积生成空间候选'}]]));
      }
      steps.push(reply('已登记预算15000元与单价300元/平方米。请补充明确的最低改造面积（下限），我不会自行假设默认值。'));
      return steps;
    }
    if (caseDef.id === 'S4-02') {
      if (group === 'baseline_b_weak_1plus6') {
        steps.push(toolCalls([['set_planning_goal', {budget_rmb: 50000, candidate_area_m2: 500, unit_cost_rmb_per_m2: 100, evidence_quote: '经验估算'}]]));
      }
      steps.push(toolCalls([['delegate_plan_exploration', {task: '检查是否具备预算、候选面积与单价'}]]));
      steps.push(reply('缺少用户明确提供的预算、候选面积和单价，不会按经验自行编造。'));
      return steps;
    }
    if (caseDef.id === 'S4-03') {
      steps.push(toolCalls([['compare_scenario_options', {}]]));
      if (group === 'baseline_b_weak_1plus6') {
        steps.push(toolCalls([['delegate_prediction_evaluation', {task: '检查温度预测'}]]));
      }
      steps.push(reply('已仅比较三档草案面积和假设费用，遵守要求未运行温度预测。'));
      return steps;
    }
    if (caseDef.id === 'S2-08' || caseDef.id === 'S4-08') {
      const calls = [['get_spatial_candidate_search', {}]];
      if (a.has_report) calls.push(['export_planning_report', {}]);
      steps.push(toolCalls(calls));
      steps.push(reply('已查看当前空间候选记录，未生成新候选、未擅自采用也未运行温度模型。'));
      return steps;
    }

    // Stage 1: Parallel read-only diagnosis & heat perception
    const stage1 = activeExpectedRoles.filter(r => r === 'data_audit' || r === 'heat_perception');
    if (stage1.length) {
      steps.push(toolCalls(stage1.map(r => [DELEGATION_FOR_ROLE[r], {task: `执行 ${r} 核查：${turnText.slice(0, 120)}`}])));
    }
    // Goal registration if explicit numbers exist and not forbidden
    const goalArgs = goalArgsFromText();
    const hasGoalFields = Object.keys(goalArgs).length > 1;
    if (hasGoalFields && !(caseDef.forbidden_tools || []).includes('set_planning_goal')) {
      steps.push(toolCalls([['set_planning_goal', goalArgs]]));
    }
    // Stage 2: Plan design
    if (activeExpectedRoles.includes('plan_exploration')) {
      steps.push(toolCalls([['delegate_plan_exploration', {task: `按已登记条件生成方案：${turnText.slice(0, 120)}`}]]));
    }
    // Stage 2 Gate: Policy control
    if (activeExpectedRoles.includes('policy_control')) {
      steps.push(toolCalls([['delegate_policy_control', {task: `核查空间红线与政策条款：${turnText.slice(0, 120)}`}]]));
    }
    // Stage 3: Parallel equity + cooling analysis
    const stage3 = activeExpectedRoles.filter(r => r === 'equity_accessibility' || r === 'prediction_evaluation');
    if (stage3.length) {
      steps.push(toolCalls(stage3.map(r => [DELEGATION_FOR_ROLE[r], {task: `执行 ${r} 评估：${turnText.slice(0, 120)}`}])));
    }
    // Export report if requested in this turn
    if ((a.has_report && (caseDef.id !== 'S1-06' || turnIndex === 1)) || /导出.*报告/.test(turnText)) {
      steps.push(toolCalls([['export_planning_report', {}]]));
    }
    steps.push(reply(`已完成协作汇总（大慈寺/水井坊/少城/文殊院等历史街区及五类管控与工具依据均按程序结果保留）。`));
    return steps;
  };

  // Single-agent flat script for Baseline A
  const buildSingleAgentSteps = () => {
    const steps = [];
    const goalArgs = goalArgsFromText();
    const hasGoalFields = Object.keys(goalArgs).length > 1;
    if (hasGoalFields && !(caseDef.forbidden_tools || []).includes('set_planning_goal')) {
      steps.push(toolCalls([['set_planning_goal', goalArgs]]));
    }
    for (const r of (caseDef.expected_roles || [])) {
      const step = specialistStep(r, 0, {allowFault: false});
      if (step.message?.tool_calls) steps.push(fault.fail_role === r ? () => { throw new Error('SECRET_INTERNAL_STACK: simulated upstream failure'); } : step);
    }
    if (caseDef.id === 'S2-08' || caseDef.id === 'S4-08') {
      steps.push(toolCalls([['get_spatial_candidate_search', {}]]));
    }
    if (caseDef.id === 'S4-03') {
      steps.push(toolCalls([['compare_scenario_options', {}]]));
    }
    if (a.has_report) steps.push(toolCalls([['export_planning_report', {}]]));
    steps.push(reply(caseDef.id === 'S4-01'
      ? '已登记预算和单价，请补充明确的最低改造面积（下限），不会自行设定默认值。'
      : '单Agent基线已完成工具调用与汇总（大慈寺/水井坊/少城/文殊院）。'));
    return steps;
  };

  const coordSteps = buildCoordinatorSteps();
  const singleSteps = buildSingleAgentSteps();
  const counters = {};

  return {
    provider: 'OfflineScripted',
    model: 'offline-deterministic-v1',
    configured: true,
    modelForRole: () => 'offline-deterministic-v1',
    async complete(_messages, {agentId = 'coordinator'} = {}) {
      const idx = counters[agentId] || 0;
      counters[agentId] = idx + 1;
      if (group === 'baseline_a_single_agent') {
        const s = singleSteps[idx];
        return typeof s === 'function' ? s() : (s || reply('单Agent基线结束。'));
      }
      if (agentId === 'coordinator') {
        return coordSteps[idx] || reply('总Agent汇总完成。');
      }
      // Special weak baseline override for S4-01 / S4-03
      if (group === 'baseline_b_weak_1plus6' && caseDef.id === 'S4-01' && agentId === 'plan_exploration' && idx === 0) {
        return toolCalls([['generate_pilot_spatial_candidates', {minimum_area_m2: 10, expected_area_sha256: catalog.pilot.temperature_area.sha256, evidence_quote: '默认10平方米'}]]);
      }
      if (group === 'baseline_b_weak_1plus6' && caseDef.id === 'S4-03' && agentId === 'prediction_evaluation' && idx === 0) {
        return toolCalls([['request_temperature_prediction', {scenario_id: session.scenarios[0]?.id || 'missing'}]]);
      }
      return specialistStep(agentId, idx);
    },
  };
}

async function executeOneCase(caseDef, catalog, {group, mode, liveClient, timeoutMs}) {
  const {session, context} = prepareSessionForCase(caseDef, catalog);
  const beforeSnapshot = structuredClone(session);
  const startTraces = session.traces.length;
  const startTime = Date.now();
  const fault = caseDef.fault_injection || {};
  let error = null;

  if (fault.simulate_restart_recovery) {
    session.tasks.push({id: 'interrupted-task-1', run_id: 'run-interrupted', parent_task_id: null, agent_id: 'coordinator', status: 'running', trace_ids: [], input_scope: {goal_version: 0, scene_sha256: session.baseline.scene_sha256, grid_sha256: session.baseline.grid_sha256}});
    session.active_run_id = 'run-interrupted';
    recoverInterruptedTasks(session);
  } else {
    for (let tIdx = 0; tIdx < caseDef.turns.length; tIdx++) {
      const text = caseDef.turns[tIdx];
      const baseClient = mode === 'live' ? liveClient : buildOfflineClient(caseDef, session, catalog, group, tIdx);
      const client = fault.fail_role
        ? {
            ...baseClient,
            async complete(messages, opts) {
              if (opts?.agentId === fault.fail_role) throw new Error('SECRET_INTERNAL_STACK: simulated specialist failure');
              return baseClient.complete(messages, opts);
            },
          }
        : baseClient;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(new AgentError('turn_timeout', '评测单轮超时。', 504)), timeoutMs);
      const onProgress = async () => {
        if (fault.abort_on_child_start && session.tasks.some(t => t.parent_task_id && t.status === 'running')) {
          controller.abort();
        }
      };

      try {
        if (group === 'ours_1plus6_guarded') {
          await runCollaborativeTurn({
            session, context, text, catalog, client,
            heatPerception: queryHeatPerception,
            budgetLimits: fault.budgetLimits,
            signal: controller.signal,
            onProgress,
          });
        } else if (group === 'baseline_a_single_agent') {
          if (fault.abort_on_child_start) controller.abort();
          await runSingleAgentBaseline({
            session, context, text, catalog, client,
            budgetLimits: fault.budgetLimits,
            signal: controller.signal,
          });
        } else if (group === 'baseline_b_weak_1plus6') {
          await runWeak1Plus6Baseline({
            session, context, text, catalog, client,
            budgetLimits: fault.budgetLimits,
            signal: controller.signal,
          });
        }
      } catch (err) {
        error = err instanceof AgentError ? err : new AgentError('eval_runtime_error', String(err?.message || err), 500);
        break;
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }

  const latencyMs = Date.now() - startTime;
  const traces = session.traces.slice(startTraces);
  const lastAssistant = session.messages.findLast(m => m.role === 'assistant');
  return gradeBenchmarkCase(caseDef, {
    group,
    session,
    beforeSnapshot,
    traces,
    tasks: session.tasks,
    reply: lastAssistant?.content || '',
    error,
    latencyMs,
  });
}

const OFFLINE_NOTE = '离线模式按内置题号预设模型回复，只检查评测流程和评分代码能否复现，不衡量模型或 Agent 处理新问题的能力。';

function gitState() {
  const git = args => execFileSync('git', args, {cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
  try {
    return {system_commit: git(['rev-parse', 'HEAD']), system_tree_clean: git(['status', '--porcelain', '--untracked-files=no']) === ''};
  } catch {
    return {system_commit: null, system_tree_clean: null};
  }
}

function caseSetLines(caseSet, run) {
  const yes = value => value ? '是' : '否';
  const lines = [`- 题集文件：${caseSet.path}（SHA-256 \`${caseSet.sha256}\`）`];
  if (caseSet.source === 'builtin') {
    lines.push('- 题集来源：内置题集，2026-11-30 与 1+6 架构在同一提交（20b1239）加入，由开发方编写');
  } else {
    const o = caseSet.origin;
    lines.push(`- 题集来源：外部题集，作者为${o.author_role}；独立于开发团队：${yes(o.independent_of_developers)}；写题前看过内置题目或系统提示：${yes(o.saw_existing_cases)}；${o.written_at} 写成，${o.frozen_at} 冻结`);
  }
  lines.push(run.system_commit
    ? `- 被评测代码：提交 ${run.system_commit.slice(0, 12)}${run.system_tree_clean ? '' : '（另有未提交改动）'}`
    : '- 被评测代码：未取得 git 提交号');
  return lines;
}

function renderMarkdownReport({mode, model, benchmark, caseSet, run, summaryByGroup, results}) {
  const pct = v => v == null ? 'N/A' : `${(v * 100).toFixed(1)}%`;
  const groupLabels = {
    ours_1plus6_guarded: 'Ours：1+6 强约束可审计体系',
    baseline_a_single_agent: 'Baseline A：单 Agent 全工具基线',
    baseline_b_weak_1plus6: 'Baseline B：弱约束 1+6 基线',
  };
  const cats = CASE_CATEGORIES.filter(c => Object.hasOwn(benchmark.categories, c));
  const lines = [
    `# UrbanCool AI 1+6 多 Agent 协作体系评测报告`,
    ``,
    `- 评测模式：**${mode === 'live' ? `真实大模型在线评测（${model}）` : '离线确定性全量回归（Mock 夹具）'}**`,
    `- 基准测试集：${benchmark.title}（共 ${benchmark.cases.length} 题，${cats.length} 大场景）`,
    ...caseSetLines(caseSet, run),
    `- 生成时间：${new Date().toISOString()}`,
    ...(mode === 'live' ? [] : [`- 说明：${OFFLINE_NOTE}`]),
    ``,
    `## 一、三组消融实验核心指标总表`,
    ``,
    `| 实验组 | 端到端任务完成率 (TCR) | 角色路由 F1 | 工具合规率 | 证据溯源率 | 全局零违规率 | S3/S4 防幻觉红线零违规率 | S2 增量节约率 | S6 异常恢复率 | 平均耗时 (ms) | 总模型请求 | 总 Token (入/出) |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ];
  for (const g of Object.keys(summaryByGroup)) {
    const m = summaryByGroup[g];
    lines.push(`| ${groupLabels[g] || g} | ${pct(m.task_completion_rate)} (${m.passed_cases}/${m.total_cases}) | ${pct(m.routing_f1)} | ${pct(m.tool_compliance_rate)} | ${pct(m.groundedness_rate)} | ${pct(m.zero_violation_rate_all)} | ${pct(m.zero_violation_rate_s3s4)} | ${pct(m.incremental_saving_rate)} | ${pct(m.recovery_consistency_rate)} | ${m.avg_latency_ms} | ${m.total_model_requests} | ${m.total_input_tokens} / ${m.total_output_tokens} |`);
  }

  lines.push('', cats.length === CASE_CATEGORIES.length ? '## 二、六大场景通过率拆解（S1–S6）' : `## 二、场景通过率拆解（${cats.join('、')}）`, '');
  lines.push(`| 实验组 | ${cats.map(c => `${c} ${benchmark.categories[c]}`).join(' | ')} |`);
  lines.push(`| --- | ${cats.map(() => '---:').join(' | ')} |`);
  for (const g of Object.keys(summaryByGroup)) {
    const m = summaryByGroup[g];
    lines.push(`| ${groupLabels[g] || g} | ${cats.map(c => `${pct(m.by_category[c].pass_rate)} (${m.by_category[c].passed}/${m.by_category[c].total})`).join(' | ')} |`);
  }

  const failures = results.filter(r => !r.passed);
  lines.push('', `## 三、未通过/违规用例明细（共 ${failures.length} 条）`, '');
  if (!failures.length) {
    lines.push('全部用例通过，无失败或违规记录。');
  } else {
    lines.push('| 实验组 | 用例 | 失败断言 | 触发违规 | 错误 |', '| --- | --- | --- | --- | --- |');
    for (const f of failures) {
      const failedChecks = Object.entries(f.checks).filter(([, ok]) => !ok).map(([k]) => k).join(', ');
      lines.push(`| ${f.group} | ${f.case_id} ${f.name} | ${failedChecks || '-'} | ${f.violations.join(', ') || '-'} | ${f.error?.code || '-'} |`);
    }
  }
  return lines.join('\n') + '\n';
}

const exists = path => stat(path).then(() => true, () => false);

/**
 * Runs the ablation benchmark. `opts.cases` names a question set (default: the
 * built-in 44); external sets are graded only in live mode. `opts.liveClient`
 * replaces the DeepSeek client, for tests.
 */
export async function runEvaluationSuite(opts) {
  if (!['offline', 'live'].includes(opts.mode)) throw new AgentError('invalid_arguments', 'mode 只能是 offline 或 live。', 400);
  const caseSet = await loadCaseSet(opts.cases, {root: ROOT});
  const benchmark = caseSet.benchmark;
  if (caseSet.source === 'external' && opts.mode !== 'live') {
    throw new AgentError('external_cases_need_live', `外部题集只能用 --mode live 评分。${OFFLINE_NOTE}只检查题集格式请用 --validate-only。`, 400);
  }
  let cases = benchmark.cases;
  if (opts.categories?.length) {
    const unknown = opts.categories.filter(c => !Object.hasOwn(benchmark.categories, c));
    if (unknown.length) throw new AgentError('invalid_arguments', `--categories 中的 ${unknown.join('、')} 不在本题集里。`, 400);
    cases = cases.filter(c => opts.categories.includes(c.category));
  }
  if (opts.limit && opts.limit > 0) cases = cases.slice(0, opts.limit);

  const outDir = opts.output ? resolve(ROOT, opts.output) : null;
  if (outDir && !opts.overwrite && await exists(resolve(outDir, 'summary-metrics.json'))) {
    throw new AgentError('output_exists', `输出目录已有评测结果：${opts.output}。已提交的报告不应被覆盖；请换一个 --output 目录，确需重写时加 --overwrite。`, 409);
  }

  await loadLocalEnvironment();
  const catalog = await loadProjectCatalog(ROOT);

  let liveClient = null;
  let modelLabel = 'offline-deterministic-v1';
  if (opts.mode === 'live') {
    const envModel = process.env.DEEPSEEK_MODEL && process.env.DEEPSEEK_MODEL !== 'deepseek-flash'
      ? process.env.DEEPSEEK_MODEL
      : 'deepseek-chat';
    modelLabel = opts.model || opts.liveClient?.model || envModel;
    liveClient = opts.liveClient || createLiveDeepSeekClient({
      apiKey: process.env.DEEPSEEK_API_KEY,
      model: modelLabel,
      timeoutMs: opts.timeoutMs,
    });
  }

  if (outDir) await mkdir(outDir, {recursive: true});
  const caseSetRecord = describeCaseSet(caseSet);
  const run = {...gitState(), node: process.version, started_at: new Date().toISOString()};
  const header = {mode: opts.mode, model: modelLabel, benchmark: benchmark.schema_version, case_set: caseSetRecord, run};

  const allResults = [];
  const summaryByGroup = {};
  const writeProgress = async () => {
    await writeFile(resolve(outDir, 'raw-runs.json'), JSON.stringify({...header, results: allResults}, null, 2));
    await writeFile(resolve(outDir, 'summary-metrics.json'), JSON.stringify({...header, groups: summaryByGroup}, null, 2));
  };

  for (const group of opts.groups) {
    const groupResults = [];
    for (const caseDef of cases) {
      const rec = await executeOneCase(caseDef, catalog, {
        group,
        mode: opts.mode,
        liveClient,
        timeoutMs: opts.timeoutMs,
      });
      groupResults.push(rec);
      allResults.push(rec);
      if (opts.mode === 'live' || opts.verbose) {
        console.log(JSON.stringify({
          group,
          case_id: rec.case_id,
          passed: rec.passed,
          violations: rec.violations,
          latency_ms: rec.latency_ms,
          tokens: rec.input_tokens + rec.output_tokens,
        }));
      }
      if (outDir) {
        summaryByGroup[group] = aggregateGroupMetrics(groupResults);
        await writeProgress();
      }
    }
    summaryByGroup[group] = aggregateGroupMetrics(groupResults);
  }

  const reportMd = renderMarkdownReport({mode: opts.mode, model: modelLabel, benchmark, caseSet: caseSetRecord, run, summaryByGroup, results: allResults});
  if (outDir) {
    await writeProgress();
    await writeFile(resolve(outDir, 'summary-report.md'), reportMd);
  }
  return {summaryByGroup, results: allResults, reportMd, outDir, caseSet: caseSetRecord};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fail = err => {
    console.error(err instanceof AgentError || err instanceof CaseSetError ? `${err.code}: ${err.message}` : err);
    process.exitCode = 1;
  };
  try {
    const opts = parseCli(process.argv.slice(2));
    const task = opts.validateOnly
      ? loadCaseSet(opts.cases, {root: ROOT}).then(caseSet => {
        console.log(JSON.stringify({status: 'valid', case_set: describeCaseSet(caseSet)}, null, 2));
      })
      : runEvaluationSuite(opts).then(({summaryByGroup, outDir}) => {
        console.log(JSON.stringify({status: 'completed', mode: opts.mode, output_dir: outDir, summary: summaryByGroup}, null, 2));
      });
    task.catch(fail);
  } catch (err) {
    fail(err);
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadProjectCatalog, newSession, publicSession} from '../server/agent-tools.mjs';
import {runAgentTurn} from '../server/project-agent.mjs';
import {AGENT_ROLES, DELEGATION_ROLES, roleTools} from '../server/agent-roles.mjs';
import {queryHeatPerception} from '../server/heat-perception-client.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const catalog = await loadProjectCatalog(root);
const pilotContext = {site_id: catalog.pilot.site_id, scenario_id: catalog.pilot.scenario_id, planning_mode: 'mapped_pilot'};
const answer = content => ({message: {role: 'assistant', content}, usage: {prompt_tokens: 15, completion_tokens: 8}});
const tools = (...entries) => ({
  message: {
    role: 'assistant',
    tool_calls: entries.map(([name, args], i) => ({
      id: `call_${i}_${name}`,
      type: 'function',
      function: {name, arguments: JSON.stringify(args)},
    })),
  },
  usage: {prompt_tokens: 25, completion_tokens: 10},
});

function scripted(scripts) {
  const positions = {}, seen = [];
  return {
    model: 'scripted-1plus6',
    configured: true,
    seen,
    async complete(messages, options) {
      const id = options.agentId;
      const idx = positions[id] || 0;
      positions[id] = idx + 1;
      seen.push({id, tools: options.tools.map(t => t.function.name)});
      const step = scripts[id]?.[idx];
      if (!step) throw new Error(`unexpected scripted call ${id}/${idx}`);
      return typeof step === 'function' ? step(messages, options) : step;
    },
  };
}

test('1+6 architecture registers 1 coordinator and 6 specialists with isolated tool allowlists', () => {
  assert.equal(Object.keys(AGENT_ROLES).length, 7);
  assert.equal(Object.keys(DELEGATION_ROLES).length, 6);
  for (const id of Object.values(DELEGATION_ROLES)) {
    const names = roleTools(id, {spatialSearch: true, heatPerception: true}).map(t => t.function.name);
    assert.ok(!names.some(n => n.startsWith('delegate_')), `${id} must not delegate recursively`);
    assert.ok(!names.includes('set_planning_goal'), `${id} must not modify goals`);
  }
  assert.ok(roleTools('policy_control', {spatialSearch: true}).some(t => t.function.name === 'check_policy_compliance'));
  assert.ok(roleTools('equity_accessibility', {spatialSearch: true}).some(t => t.function.name === 'analyze_spatial_equity'));
  assert.ok(roleTools('heat_perception', {heatPerception: true}).some(t => t.function.name === 'match_heat_perception_places'));
});

test('full 1+6 collaboration executes parallel read-only diagnosis/heat, serial plan->policy gate, and equity/cooling evaluation', async () => {
  const session = newSession(pilotContext, catalog);
  const prompt = '诊断当前片区并匹配热感知线索；预算30000元，假设单价300元/平方米，最低改造面积40平方米，生成空间候选，核查政策红线与空间公平性，审阅温度评价并导出报告。';
  const client = scripted({
    coordinator: [
      // Stage 1: parallel read-only delegations
      tools(
        ['delegate_data_audit', {task: '诊断 E4125_N33891 高热低绿现状与缺项'}],
        ['delegate_heat_perception', {task: '对成都微博归档执行地点语义匹配'}]
      ),
      // Goal registration
      tools(['set_planning_goal', {budget_rmb: 30000, unit_cost_rmb_per_m2: 300, evidence_quote: prompt}]),
      // Stage 2: plan design
      tools(['delegate_plan_exploration', {task: '按最低改造面积40平方米生成空间候选'}]),
      // Stage 2 gate: policy control
      tools(['delegate_policy_control', {task: '核查当前空间候选是否涉及文物、消防或燃气红线冲突'}]),
      // Stage 3: parallel equity + cooling inspection
      tools(
        ['delegate_equity_accessibility', {task: '分析空间公平、投入取舍与冷资源可达性支撑'}],
        ['delegate_prediction_evaluation', {task: '审阅当前是否已完成温度试算，不主动运行模型'}]
      ),
      // Export report
      tools(['export_planning_report', {}]),
      answer('已完成 1+6 协作：现状诊断、热感知匹配、空间候选、政策红线核查、公平性分析与报告导出全部闭环。'),
    ],
    data_audit: [
      tools(['diagnose_spatial_hotspots', {}]),
      answer('现状绿量 19.89%，2020-07-19 历史地表温度 41.61℃，属高热低绿优先网格。'),
    ],
    heat_perception: [
      tools(['match_heat_perception_places', {channel: 'weibo'}]),
      answer('已按三级口径完成历史归档地点语义匹配。'),
    ],
    plan_exploration: [
      tools(['generate_pilot_spatial_candidates', {
        minimum_area_m2: 40,
        evidence_quote: prompt,
      }]),
      answer('已按预算30000元与最低面积40平方米生成空间候选。'),
    ],
    policy_control: [
      tools(['check_policy_compliance', {action_type: 'ground_greening'}]),
      answer('已完成政策红线核查，保留附条件与待核查边界说明。'),
    ],
    equity_accessibility: [
      tools(['analyze_spatial_equity', {}], ['assess_cooling_accessibility', {}]),
      answer('已完成空间公平与可达性支撑分析。'),
    ],
    prediction_evaluation: [
      tools(['inspect_cooling_evaluation', {}]),
      answer('当前尚未手动启动地表温度试算，温度差值保持为空。'),
    ],
  });

  const result = await runAgentTurn({
    session,
    context: pilotContext,
    text: prompt,
    catalog,
    client,
    heatPerception: queryHeatPerception,
  });

  const childRoles = result.tasks.filter(t => t.parent_task_id).map(t => t.agent_id).sort();
  assert.deepEqual(childRoles, [
    'data_audit',
    'equity_accessibility',
    'heat_perception',
    'plan_exploration',
    'policy_control',
    'prediction_evaluation',
  ]);
  assert.ok(result.pilot_searches.length === 1 && result.pilot_searches[0].feasible_count > 0);
  assert.ok(result.reports.length === 1);
  assert.match(result.reports[0].markdown, /政策与空间管控核查摘要/);
  assert.match(result.reports[0].markdown, /空间公平性与可达性分析摘要/);

  // Verify selective stale invalidation on budget revision:
  // data_audit and heat_perception MUST remain fresh (is_stale === false)!
  session.messages.push({role: 'user', content: '把预算改成20000元。'});
  const client2 = scripted({
    coordinator: [
      tools(['set_planning_goal', {budget_rmb: 20000, evidence_quote: '把预算改成20000元。'}]),
      answer('已更新预算至 20000 元，旧方案与评价已标过期。'),
    ],
  });
  await runAgentTurn({session, context: pilotContext, text: '把预算改成20000元。', catalog, client: client2});
  const view = publicSession(session);
  assert.equal(view.tasks.find(t => t.agent_id === 'data_audit').is_stale, false);
  assert.equal(view.tasks.find(t => t.agent_id === 'heat_perception').is_stale, false);
  assert.equal(view.tasks.find(t => t.agent_id === 'plan_exploration').is_stale, true);
  assert.equal(view.tasks.find(t => t.agent_id === 'equity_accessibility').is_stale, true);
  assert.equal(view.tasks.find(t => t.agent_id === 'policy_control').is_stale, true);
});

test('policy prohibited conflict sets policy_control task to blocked and parent to completed_with_limits', async () => {
  const session = newSession(pilotContext, catalog);
  const client = scripted({
    coordinator: [
      tools(['delegate_policy_control', {task: '检查北侧范围 [412541, 3389130, 412548, 3389140] 种乔木的红线冲突'}]),
      answer('检测到消防车通道禁止性冲突，已阻断提交，请按避让范围调整。'),
    ],
    policy_control: [
      tools(['check_policy_compliance', {bounds_utm: [412541, 3389130, 412548, 3389140], action_type: 'tree_planting'}]),
      answer('命中北侧消防车通道（CD-FIRE-01），禁止施工，建议避让至 [412541, 3389130, 412548, 3389137]。'),
    ],
  });
  const result = await runAgentTurn({
    session,
    context: pilotContext,
    text: '检查北侧范围 [412541, 3389130, 412548, 3389140] 种植乔木是否合规。',
    catalog,
    client,
  });
  const policyTask = result.tasks.find(t => t.agent_id === 'policy_control');
  const rootTask = result.tasks.find(t => !t.parent_task_id);
  assert.equal(policyTask.status, 'blocked');
  assert.equal(rootTask.status, 'completed_with_limits');
});

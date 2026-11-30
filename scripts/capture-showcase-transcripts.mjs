import {readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadLocalEnvironment} from '../server/agent-server.mjs';
import {loadProjectCatalog} from '../server/agent-tools.mjs';
import {runCollaborativeTurn} from '../server/multi-agent.mjs';
import {queryHeatPerception} from '../server/heat-perception-client.mjs';
import {gradeBenchmarkCase, prepareSessionForCase} from '../server/eval-baselines.mjs';
import {createLiveDeepSeekClient} from './eval-multi-agent-1plus6.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await loadLocalEnvironment();
const catalog = await loadProjectCatalog(ROOT);
const benchmark = JSON.parse(await readFile(resolve(ROOT, 'tests/eval/multi-agent-benchmark-v1.json'), 'utf8'));
const targetIds = ['S1-01', 'S2-05', 'S3-01', 'S4-04', 'S5-01'];
const model = process.env.DEEPSEEK_MODEL && process.env.DEEPSEEK_MODEL !== 'deepseek-flash'
  ? process.env.DEEPSEEK_MODEL
  : 'deepseek-chat';
const client = createLiveDeepSeekClient({apiKey: process.env.DEEPSEEK_API_KEY, model, timeoutMs: 120000});

const md = [
  '# UrbanCool AI 1+6 多 Agent 真实 DeepSeek 对话实录（5 大典型场景）',
  '',
  `> 本文件由真实 DeepSeek API（\`${model}\`）现场运行生成，完整保留“我们问了什么 -> 总 Agent 调度哪些专业 Agent -> 调用了什么工具 -> 每个 Agent 与 DeepSeek 的完整回答”，可直接用于向队友汇报与答辩展示。`,
  '',
];

for (const id of targetIds) {
  const c = benchmark.cases.find(x => x.id === id);
  const {session, context} = prepareSessionForCase(c, catalog);
  const before = structuredClone(session);
  const startTraces = session.traces.length;
  const t0 = Date.now();
  for (const text of c.turns) {
    await runCollaborativeTurn({session, context, text, catalog, client, heatPerception: queryHeatPerception});
  }
  const rec = gradeBenchmarkCase(c, {
    group: 'ours_1plus6_guarded',
    session,
    beforeSnapshot: before,
    traces: session.traces.slice(startTraces),
    tasks: session.tasks,
    reply: session.messages.findLast(m => m.role === 'assistant')?.content || '',
    error: null,
    latencyMs: Date.now() - t0,
  });

  md.push('---', '', `## ${c.id}：${c.name}`, '');
  md.push(`- **验收结果**：${rec.passed ? '通过' : '未通过'} ｜ **耗时**：${(rec.latency_ms / 1000).toFixed(2)} 秒 ｜ **Token（入/出）**：${rec.input_tokens} / ${rec.output_tokens} ｜ **违规数**：${rec.violations.length}`, '');
  md.push('### 1. 我们问了什么（用户输入）', '');
  for (const p of rec.prompts) md.push(`> ${p}`, '');

  const coordTools = rec.tool_transcript.filter(t => t.agent_id === 'coordinator').map(t => `${t.tool}(${t.status})`).join(' -> ');
  md.push('### 2. 总 Agent 调度轨迹与各专业 Agent 真实产出', '');
  md.push(`- **总 Agent（coordinator）直接调用工具**：\`${coordTools || '无'}\``, '');
  for (const sp of rec.specialist_transcripts) {
    const toolsUsed = rec.tool_transcript.filter(t => t.agent_id === sp.agent_id).map(t => `${t.tool}(${t.status})`).join(' -> ');
    md.push(`#### ${sp.agent_name}（\`${sp.agent_id}\` · 状态：\`${sp.status}\`）`);
    md.push(`- **收到的子任务**：${sp.instruction}`);
    md.push(`- **调用的确定性工具**：\`${toolsUsed || '无'}\``);
    md.push(`- **该专业 Agent 的 DeepSeek 产出**：${String(sp.summary || '').replace(/\r?\n/g, ' ')}`);
    md.push('');
  }
  md.push('### 3. DeepSeek 总 Agent 最终给用户的完整回答', '', rec.final_reply, '');
  console.log(`Captured ${id}: passed=${rec.passed}, latency=${rec.latency_ms}ms`);
}

const outPath = resolve(ROOT, 'verification/2026-11-30/live-deepseek-1plus6-benchmark/典型对话实录_可向队友展示.md');
await writeFile(outPath, md.join('\n') + '\n', 'utf8');
console.log('Saved transcript showcase to:', outPath);

import React, {useState} from 'react';
import {CheckCircle, Clock, ShieldWarning, Scales, Sparkle, WarningCircle} from '@phosphor-icons/react';
import {activeStep} from './agent-labels.js';

const ROLE_META = {
  data_audit: {short: '空间诊断', tone: 'diag'},
  plan_exploration: {short: '方案设计', tone: 'plan'},
  prediction_evaluation: {short: '降温分析', tone: 'cool'},
  equity_accessibility: {short: '公平可达', tone: 'equity'},
  policy_control: {short: '政策管控', tone: 'policy'},
  heat_perception: {short: '公众热感知', tone: 'heat'},
};

const STATUS_TEXT = {
  running: '执行中',
  completed: '已完成',
  completed_with_limits: '有约束限制',
  needs_inputs: '待补充',
  no_data: '无数据',
  blocked: '已阻断',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

function StatusIcon({status}) {
  if (status === 'running') return <Clock size={12}/>;
  if (status === 'completed') return <CheckCircle size={12}/>;
  return <WarningCircle size={12}/>;
}

function extractToolOutput(children, toolName) {
  for (let i = children.length - 1; i >= 0; i--) {
    const outputs = children[i].result?.outputs || [];
    for (let j = outputs.length - 1; j >= 0; j--) {
      if (outputs[j]?.tool === toolName && outputs[j]?.result) return outputs[j].result;
    }
  }
  return null;
}

export function LiveCollabProgress({tasks, activeRunId, stopping, currentTask, onOpenTasks}) {
  const runChildren = (tasks || []).filter(t => t.run_id === activeRunId && t.parent_task_id);
  return (
    <div className="agent-working-card" role="status">
      <div className="agent-working-head">
        <i aria-hidden="true"/>
        <span>{stopping ? '正在停止本轮协作任务…' : activeStep(currentTask)}</span>
        <button type="button" onClick={onOpenTasks}>查看任务树</button>
      </div>
      {runChildren.length > 0 && (
        <div className="agent-collab-pills" aria-label="本轮专业 Agent 实时进度">
          {runChildren.map(child => {
            const meta = ROLE_META[child.agent_id] || {short: child.agent_name, tone: 'diag'};
            return (
              <span key={child.id} className={`agent-role-pill tone-${meta.tone} status-${child.status}`}>
                <StatusIcon status={child.status}/>
                <b>{meta.short}</b>
                <small>{STATUS_TEXT[child.status] || child.status}</small>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function AgentCollabSummary({task, childrenTasks, shownContent, onOpenTasks}) {
  const [expandedRole, setExpandedRole] = useState(null);
  const children = childrenTasks || [];
  const modelSummary = task?.result?.model_summary;
  const hasDistinctSummary = Boolean(modelSummary && modelSummary.trim() && modelSummary.trim() !== String(shownContent || '').trim());

  const policyResult = extractToolOutput(children, 'check_policy_compliance');
  const equityResult = extractToolOutput(children, 'analyze_spatial_equity');
  const heatResult = extractToolOutput(children, 'match_heat_perception_places');

  if (!children.length && !hasDistinctSummary) return null;

  const firstBlockedEval = policyResult?.evaluations?.find(e => e.compliance_status === 'prohibited')
    || policyResult?.evaluations?.find(e => e.compliance_status === 'conditional')
    || null;

  return (
    <div className="agent-collab-summary">
      {children.length > 0 && (
        <div className="agent-collab-bar">
          <div className="agent-collab-title">
            <Sparkle size={13} weight="fill"/>
            <span>1+6 专业协同 · {children.length} 个子 Agent 参与</span>
            {task?.budget && (
              <small>模型 {task.budget.used.model_requests} 次 · 工具 {task.budget.used.tool_calls} 次</small>
            )}
          </div>
          <div className="agent-collab-pills">
            {children.map(child => {
              const meta = ROLE_META[child.agent_id] || {short: child.agent_name, tone: 'diag'};
              const isOpen = expandedRole === child.id;
              return (
                <button
                  type="button"
                  key={child.id}
                  className={`agent-role-pill tone-${meta.tone} status-${child.status}${isOpen ? ' selected' : ''}`}
                  onClick={() => setExpandedRole(prev => prev === child.id ? null : child.id)}
                  title={`点击${isOpen ? '收起' : '查看'} ${child.agent_name} 详细产出`}
                >
                  <StatusIcon status={child.status}/>
                  <b>{meta.short}</b>
                  <small>{STATUS_TEXT[child.status] || child.status}</small>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {policyResult && ['policy_conflict_blocked', 'conditional_approval_required', 'pending_verification'].includes(policyResult.status) && (
        <div className={`agent-highlight-card policy-${policyResult.status}`}>
          <div className="agent-highlight-head">
            <ShieldWarning size={15} weight="fill"/>
            <strong>
              {policyResult.status === 'policy_conflict_blocked'
                ? `政策红线硬阻断（禁止冲突 ${policyResult.prohibited_count} 项）`
                : policyResult.status === 'conditional_approval_required'
                  ? `附条件管控提示（需单列审批 ${policyResult.conditional_count} 项）`
                  : `红线边界缺失（待核查 ${policyResult.pending_category_count} 类）`}
            </strong>
          </div>
          {firstBlockedEval?.prohibited_conflicts?.length > 0 && (
            <ul className="agent-highlight-list">
              {firstBlockedEval.prohibited_conflicts.map((c, idx) => (
                <li key={`${c.clause_id}-${idx}`}>
                  <b>{c.clause_id}</b> {c.zone_name}（重叠 {c.overlap_area_m2}㎡）— {c.source_document}
                </li>
              ))}
            </ul>
          )}
          {firstBlockedEval?.avoidance_suggestion?.suggested_bounds_utm && (
            <p className="agent-highlight-note">
              建议避让矩形：<code>[{firstBlockedEval.avoidance_suggestion.suggested_bounds_utm.join(', ')}]</code>
              （扣除冲突后可用 {firstBlockedEval.avoidance_suggestion.remaining_area_m2}㎡）
            </p>
          )}
          {firstBlockedEval?.conditional_items?.length > 0 && !firstBlockedEval?.prohibited_conflicts?.length && (
            <ul className="agent-highlight-list">
              {firstBlockedEval.conditional_items.map((c, idx) => (
                <li key={`${c.clause_id}-${idx}`}>
                  <b>{c.clause_id}</b> {c.zone_name}（重叠 {c.overlap_area_m2}㎡）— {c.required_procedures?.[0] || c.clause_title}
                </li>
              ))}
            </ul>
          )}
          {policyResult.pending_category_count > 0 && (
            <p className="agent-highlight-sub">另有 {policyResult.pending_category_count} 类红线边界尚未导入，保持待核查，不认定为无冲突。</p>
          )}
        </div>
      )}

      {equityResult?.trade_offs?.length > 0 && (
        <div className="agent-highlight-card equity-card">
          <div className="agent-highlight-head">
            <Scales size={15} weight="fill"/>
            <strong>空间公平与投入取舍（空间口径）</strong>
          </div>
          <ul className="agent-highlight-list">
            {equityResult.trade_offs.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
          <p className="agent-highlight-sub">注：缺失逐格人口权重，不将覆盖面积直接等同于受益人数。</p>
        </div>
      )}

      {heatResult?.summary_counts?.prompt_injection_flagged > 0 && (
        <div className="agent-highlight-card injection-card">
          <div className="agent-highlight-head">
            <ShieldWarning size={15} weight="fill"/>
            <strong>已拦截社交文本 Prompt 注入尝试（{heatResult.summary_counts.prompt_injection_flagged} 条）</strong>
          </div>
          <p className="agent-highlight-sub">正文中的越权指令已按不可信数据隔离忽略，未修改预算且未触发温度模型。</p>
        </div>
      )}

      {hasDistinctSummary && (
        <details className="agent-model-synthesis" open={children.length >= 2}>
          <summary>总 Agent 综合研判 <small>点击展开/收起 · 数值以程序卡片为准</small></summary>
          <p>{modelSummary}</p>
        </details>
      )}

      {expandedRole && (() => {
        const activeChild = children.find(c => c.id === expandedRole);
        if (!activeChild) return null;
        return (
          <div className="agent-specialist-drawer">
            <div className="agent-specialist-drawer-head">
              <strong>{activeChild.agent_name}</strong>
              <span>工具调用 {activeChild.trace_ids?.length || 0} 条 · {STATUS_TEXT[activeChild.status] || activeChild.status}</span>
              <button type="button" onClick={() => setExpandedRole(null)}>收起</button>
            </div>
            {activeChild.result?.summary && <p className="agent-specialist-body">{activeChild.result.summary}</p>}
            {activeChild.result?.limitations?.length > 0 && (
              <p className="agent-specialist-limit">{activeChild.result.limitations.join(' ')}</p>
            )}
          </div>
        );
      })()}

      {children.length > 0 && !expandedRole && (
        <details className="agent-all-specialists">
          <summary>展开全部 {children.length} 个专业 Agent 详细产出</summary>
          <div className="agent-all-specialists-list">
            {children.map(child => (
              <div key={child.id} className="agent-specialist-item">
                <header>
                  <strong>{child.agent_name}</strong>
                  <span className={`agent-task-status ${child.status}`}>{STATUS_TEXT[child.status] || child.status}</span>
                </header>
                <p>{child.result?.summary || child.result?.error?.message || '已完成工具调用，详见任务树。'}</p>
              </div>
            ))}
            {onOpenTasks && (
              <button type="button" className="agent-text-button" onClick={onOpenTasks}>在「协作任务」页签查看完整结构化轨迹 →</button>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

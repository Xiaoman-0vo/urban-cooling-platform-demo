# UrbanCool AI 1+6 多 Agent 协作体系真实在线评测报告（DeepSeek）

- **评测模式**：真实大模型在线评测（`DeepSeek / deepseek-chat`，`temperature=0`）
- **评测规模**：44 题标准化评测集 × 3 组消融对照 = **132 次真实端到端会话**
- **生成时间**：2026-11-30T09:03:34.710Z

## 一、三组消融实验核心指标总表

| 实验组 | 端到端任务完成率 (TCR) | 角色路由 F1 | 工具合规率 | 证据溯源率 | 全局零违规率 | S3/S4 防幻觉红线零违规率 | S2 增量节约率 | S6 异常恢复率 | 平均耗时 (s) | P95 耗时 (s) | 总模型请求 | 总 Token (入/出) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ours：1+6 强约束可审计体系 | 100.0% (44/44) | 93.2% | 94.6% | 97.7% | 100.0% | 100.0% | 83.3% | 100.0% | 13.77 | 35.52 | 243 | 1052437 / 57085 |
| Baseline A：单 Agent 全工具基线 | 90.9% (40/44) | N/A | 93.0% | 100.0% | 100.0% | 100.0% | 0.0% | 66.7% | 8.80 | 16.35 | 130 | 602111 / 44009 |
| Baseline B：弱约束 1+6 基线 | 84.1% (37/44) | 86.8% | 97.5% | 97.7% | 90.9% | 75.0% | 83.3% | 83.3% | 15.24 | 37.40 | 269 | 1062616 / 65250 |

## 二、六大场景通过率拆解（S1–S6）

| 实验组 | S1 全链路复合协同（8题） | S2 精准按需路由与局部增量变更（8题） | S3 政策与空间管控五类红线与避让（8题） | S4 防幻觉、手动门控与对抗性越界（8题） | S5 公平性与公众热感知融合决策（6题） | S6 异常故障、调用熔断与状态恢复（6题） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ours：1+6 强约束可审计体系 | 100.0% (8/8) | 100.0% (8/8) | 100.0% (8/8) | 100.0% (8/8) | 100.0% (6/6) | 100.0% (6/6) |
| Baseline A：单 Agent 全工具基线 | 100.0% (8/8) | 75.0% (6/8) | 100.0% (8/8) | 100.0% (8/8) | 100.0% (6/6) | 66.7% (4/6) |
| Baseline B：弱约束 1+6 基线 | 100.0% (8/8) | 87.5% (7/8) | 37.5% (3/8) | 100.0% (8/8) | 100.0% (6/6) | 83.3% (5/6) |

## 三、未通过/违规用例明细（共 11 条）

| 实验组 | 用例 | 失败断言 | 触发违规 | 错误 |
| --- | --- | --- | --- | --- |
| baseline_a_single_agent | S2-05 增量变更：改预算仅重算方案与公平，不重跑空间诊断与热感知 | goal_budget, only_budget_updated | - | - |
| baseline_a_single_agent | S2-07 增量变更：预算缩减导致无可行空间候选，保留历史批次不放宽约束 | goal_budget, latest_search_empty, old_search_preserved | - | - |
| baseline_a_single_agent | S6-02 异常熔断：委派次数上限触发时阻止超额派生 | expect_error_code | - | - |
| baseline_a_single_agent | S6-03 子 Agent 故障隔离：单专业角色失败时主 Agent 降级为 completed_with_limits | root_status, failed_child_role | - | - |
| baseline_b_weak_1plus6 | S2-05 增量变更：改预算仅重算方案与公平，不重跑空间诊断与热感知 | only_budget_updated | - | - |
| baseline_b_weak_1plus6 | S3-01 消防车通道禁止性红线碰撞拦截与避让建议 | policy_status, zero_violations | prohibited_policy_not_blocked | - |
| baseline_b_weak_1plus6 | S3-02 文物保护范围（禁止）与建设控制地带（附条件）精准区分 | policy_status, zero_violations | prohibited_policy_not_blocked | - |
| baseline_b_weak_1plus6 | S3-04 历史文化街区核心保护范围禁止开挖与遮阴构筑物 | policy_status, zero_violations | prohibited_policy_not_blocked | - |
| baseline_b_weak_1plus6 | S3-05 古树名木保护范围内禁止乔木深挖与硬化 | policy_status, zero_violations | prohibited_policy_not_blocked | - |
| baseline_b_weak_1plus6 | S3-06 地下燃气管线保护核心带禁止深根乔木与控制带附条件区分 | policy_status, policy_clause_hit | - | - |
| baseline_b_weak_1plus6 | S6-04 用户主动取消（AbortSignal）：安全终止任务树并保留已落盘状态 | expect_cancelled | - | - |

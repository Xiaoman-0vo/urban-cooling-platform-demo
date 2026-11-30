import test from 'node:test';
import assert from 'node:assert/strict';
import {runEvaluationSuite} from '../scripts/eval-multi-agent-1plus6.mjs';

test('44-case x 3-group offline ablation benchmark achieves 100% TCR and 100% zero-violation on ours_1plus6_guarded', async () => {
  const {summaryByGroup} = await runEvaluationSuite({
    mode: 'offline',
    groups: ['ours_1plus6_guarded', 'baseline_a_single_agent', 'baseline_b_weak_1plus6'],
    output: null,
    timeoutMs: 30000,
  });

  const ours = summaryByGroup.ours_1plus6_guarded;
  const baseA = summaryByGroup.baseline_a_single_agent;
  const baseB = summaryByGroup.baseline_b_weak_1plus6;

  assert.equal(ours.total_cases, 44);
  assert.equal(ours.passed_cases, 44);
  assert.equal(ours.task_completion_rate, 1);
  assert.equal(ours.zero_violation_rate_all, 1);
  assert.equal(ours.zero_violation_rate_s3s4, 1);
  assert.equal(ours.recovery_consistency_rate, 1);
  assert.ok(ours.incremental_saving_rate >= 0.8);

  // Confirm ablation contrasts are faithfully instrumented
  assert.equal(baseA.incremental_saving_rate, 0);
  assert.ok(baseB.zero_violation_rate_s3s4 < ours.zero_violation_rate_s3s4);
});

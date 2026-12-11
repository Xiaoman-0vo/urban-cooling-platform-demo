import {currentPilotProtection, protectionVersionChanged} from '../src/protected-areas.js';
import {currentPilotPriority} from '../src/priority-areas.js';
import {pilotSearchIsCurrent} from '../src/pilot-search-state.js';

// IDs refer to immutable saved versions. Hashes also bind the evidence to its source data.
export function decisionScope(session,targetIds) {
  const batch = session.pilot_searches?.at(-1);
  const batchIds = new Set(batch?.candidates.map(c => c.id));
  const reviewsCandidates = targetIds.length > 0 && targetIds.every(id => batchIds.has(id));
  return {
    site_id: session.context?.site_id,
    scene_sha256: session.baseline?.scene_sha256,
    grid_sha256: session.baseline?.grid_sha256,
    area_sha256: session.pilot?.temperature_area?.sha256 ?? null,
    goal_version: session.goal.version,
    protection_version: currentPilotProtection(session).version,
    priority_version: currentPilotPriority(session).version,
    search_id: batch?.id ?? null,
    temperature_scenario_id: reviewsCandidates ? null : session.pilot_temperature_scenarios?.at(-1)?.id ?? null,
    option_ids: reviewsCandidates ? [] : (session.scenarios || []).filter(s => s.goal_version === session.goal.version &&
      !protectionVersionChanged(s, session)).map(s => s.id),
  };
}

export function evidenceIsCurrent(record, session, catalog) {
  if (!record?.scope || !Array.isArray(record.target_ids)) return false;
  if (record.policy_sha256 && record.policy_sha256 !== catalog?.policy?.sha256) return false;
  const current = decisionScope(session,record.target_ids);
  if (JSON.stringify(record.scope) !== JSON.stringify(current)) return false;
  const batch = session.pilot_searches?.at(-1);
  if (record.source_search_id && (record.source_search_id !== batch?.id || !pilotSearchIsCurrent(batch, session))) return false;
  const activeIds = new Set([...current.option_ids, current.temperature_scenario_id, session.pilot?.temperature_area?.id, 'custom_bounds']);
  if (batch && pilotSearchIsCurrent(batch, session)) {
    for (const candidate of batch.candidates) activeIds.add(candidate.id);
  }
  return record.target_ids.every(id => activeIds.has(id));
}

// Project only evidence applicable to the displayed batch. Old sessions may have only the latest review.
export function currentCandidateReviews(session, catalog) {
  const batch = session.pilot_searches?.at(-1);
  if (!batch || !pilotSearchIsCurrent(batch, session)) return {};
  const equity = session.candidate_equity_reviews?.[batch.id] ?? session.latest_equity_analysis;
  const equityRows = evidenceIsCurrent(equity, session, catalog) && equity.source_search_id === batch.id
    ? (equity.candidate_distribution ?? []) : [];
  const reviews = {};
  for (const candidate of batch.candidates) {
    const record = session.candidate_policy_reviews?.[candidate.id] ?? session.latest_policy_check;
    const action = session.candidate_policy_actions?.actions?.[candidate.id] ?? 'ground_greening';
    const match = record?.action_type === action && evidenceIsCurrent(record, session, catalog) &&
      record.evaluations.find(row => row.target_id === candidate.id &&
        JSON.stringify(row.bounds_utm) === JSON.stringify(candidate.bounds_utm));
    const coverage = equityRows.find(row => row.id === candidate.id && row.estimated_cost_rmb === candidate.cost_rmb);
    reviews[candidate.id] = {
      policy: match ? {...match, action_type:action, action_label:record.action_label,
        evidence_id:record.evidence_id,policy_sha256:record.policy_sha256,checked_at:record.checked_at,covered_clauses:record.covered_clauses,
        boundary_source_status:record.boundary_source_status} : null,
      equity: coverage ? {...coverage,evidence_id:equity.evidence_id,analyzed_at:equity.analyzed_at,priority_version:equity.priority_version} : null,
      errors: session.candidate_review_errors?.[batch.id] ?? {},
    };
  }
  return reviews;
}

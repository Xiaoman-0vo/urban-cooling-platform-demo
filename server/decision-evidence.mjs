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
  if (record.policy_sha256 && record.policy_sha256 !== catalog.policy?.sha256) return false;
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

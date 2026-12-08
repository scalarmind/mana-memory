// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// The authorized rows of the stored-activity listing.
const PERSONAL_VAULT_PATTERN = '^(person:[a-z0-9][a-z0-9._-]{0,127})#[a-z0-9][a-z0-9._-]{0,63}$';

export function authorizedItemsCte(
  predicateSql: string,
  options: { readonly history: boolean; readonly restrictTo?: string },
): string {
  if (options.restrictTo !== undefined && !/^[a-z_][a-z0-9_]{0,62}$/u.test(options.restrictTo)) {
    throw new Error('The restricted set is not valid.');
  }
  const from = options.restrictTo === undefined
    ? 'FROM derived.search_document d'
    : `FROM ${options.restrictTo} w JOIN derived.search_document d ON d.artifact_id = w.artifact_id`;
  const historyColumns = options.history ? `,
    memory.state AS memory_state, memory.prior_artifact_id, memory.source_artifact_id AS memory_source_artifact_id,
    memory.change_reason,
    memory.created_seq AS memory_seq, record.created_seq AS record_seq, skill.created_seq AS skill_seq,
    vault.event_seq AS vault_seq,
    (record.record_key IS NOT NULL AND ${LATER_RECORD}) AS record_superseded,
    (skill.skill_key IS NOT NULL AND ${LATER_SKILL}) AS skill_superseded` : '';
  const memoryState = options.history ? `
    -- A superseded memory is history, and an active one is current only
    -- inside its validity window.
    AND (s.source_type <> 'memory' OR (
      memory.state = 'active' AND memory.valid_from <= $1::timestamptz
      AND (memory.valid_until IS NULL OR memory.valid_until > $1::timestamptz)
    ) OR memory.state = 'superseded')` : `
    -- A superseded memory is not in the tree, and neither is one whose
    -- validity window has not opened or has closed.
    AND (s.source_type <> 'memory' OR (
      memory.state = 'active' AND memory.valid_from <= $1::timestamptz
      AND (memory.valid_until IS NULL OR memory.valid_until > $1::timestamptz)
    ))`;
  const currentOnly = options.history ? '' : `
    -- Only the current revision of a record, and the current version of a
    -- skill: an older one is history, reachable through the reader.
    AND (record.record_key IS NULL OR NOT ${LATER_RECORD})
    AND (skill.skill_key IS NULL OR NOT ${LATER_SKILL})`;
  return `  SELECT a.artifact_id, d.title, s.source_type, s.native_user_id,
    memory.memory_key, memory.memory_type, memory.valid_from,
    record.record_key, record.created_at AS record_at,
    skill.skill_key, skill.created_at AS skill_at,
    vault.relative_path, vault.modified_at AS vault_at,
    COALESCE(memory.creator_principal, record.creator_principal, skill.creator_principal) AS creator_principal${historyColumns}
  ${from}
  JOIN canon.artifact a ON a.artifact_id = d.artifact_id
  JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
  JOIN canon.source_connection s ON s.connection_id = a.connection_id
  LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
  LEFT JOIN canon.project_record_revision record ON record.artifact_id = a.artifact_id
  LEFT JOIN canon.skill_version skill ON skill.artifact_id = a.artifact_id AND skill.role = 'reference'
  LEFT JOIN canon.local_source_inventory vault
    ON vault.artifact_id = a.artifact_id AND vault.connection_id = a.connection_id AND vault.synchronization_state = 'current'
  WHERE ${predicateSql}
    -- Only what the tree shows: a memory, a record, a skill, or a current
    -- note of a person's vault. Anything else was read and then dropped,
    -- and it sorted before every memory key, so a large import could fill
    -- the limit and leave the tree empty (2026-09-26).
    AND (s.source_type = 'memory' OR record.record_key IS NOT NULL OR skill.skill_key IS NOT NULL
      OR (vault.relative_path IS NOT NULL AND s.source_type = 'local' AND s.native_user_id ~ '${PERSONAL_VAULT_PATTERN}'))${memoryState}${currentOnly}
`;
}

const LATER_RECORD = `EXISTS (
      SELECT 1 FROM canon.project_record_revision later
      WHERE later.tenant_id = record.tenant_id AND later.record_key = record.record_key
        AND later.revision_number > record.revision_number
    )`;
const LATER_SKILL = `EXISTS (
      SELECT 1 FROM canon.skill_version later
      WHERE later.tenant_id = skill.tenant_id AND later.skill_key = skill.skill_key AND later.role = 'reference'
        AND later.created_seq > skill.created_seq
    )`;

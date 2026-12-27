import type { DatabaseTransaction } from './database.ts';
import { evidenceBlocksForDocument } from '../knowledge/document.ts';

export type Migration = {
  readonly id: string;
  readonly up: string;
  readonly afterUp?: (transaction: DatabaseTransaction) => Promise<void>;
};

export const canonicalFoundation: Migration = {
  id: '001_canonical_foundation',
  up: `
CREATE SCHEMA IF NOT EXISTS canon;
CREATE TABLE IF NOT EXISTS canon.schema_migration (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE canon.event_type (type text PRIMARY KEY);
INSERT INTO canon.event_type(type) VALUES
  ('source_connected'), ('source_disconnected'), ('resource_discovered'),
  ('artifact_added'), ('native_policy_changed'), ('owner_assigned'),
  ('document_parsed'), ('claim_proposed'), ('claim_verified'), ('claim_disputed'),
  ('policy_changed'), ('access_requested'), ('access_granted'), ('access_denied'),
  ('partial_view_created'), ('evidence_retrieved'), ('exposure_charged'),
  ('memory_demoted'), ('object_archived'), ('object_deleted'), ('source_revoked'),
  ('index_rebuilt'), ('rollback_activated'), ('profile_created'),
  ('resource_quarantined'), ('security_checks_recorded'), ('resource_restored'),
  ('artifact_published'), ('access_revoked'), ('access_narrowed'),
  ('policy_epoch_advanced')
ON CONFLICT DO NOTHING;
CREATE TABLE canon.event (
  seq bigint PRIMARY KEY CHECK (seq > 0),
  type text NOT NULL REFERENCES canon.event_type(type),
  payload jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  valid_from timestamptz NOT NULL,
  actor_principal text NOT NULL CHECK (length(actor_principal) > 0),
  actor_agent text,
  policy_epoch bigint NOT NULL CHECK (policy_epoch > 0),
  canonical_form_version smallint NOT NULL CHECK (canonical_form_version IN (1, 2)),
  prev_hash text CHECK (prev_hash IS NULL OR prev_hash ~ '^[0-9a-f]{64}$'),
  hash text NOT NULL UNIQUE CHECK (hash ~ '^[0-9a-f]{64}$'),
  CHECK ((seq = 1) = (prev_hash IS NULL))
);
CREATE OR REPLACE FUNCTION canon.reject_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The event ledger is append-only.';
END;
$$;
CREATE TRIGGER event_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.event
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
CREATE TABLE canon.source_connection (
  connection_id text PRIMARY KEY,
  source_type text NOT NULL CHECK (source_type IN ('x')),
  native_user_id text NOT NULL,
  approved_root text NOT NULL,
  deletion_contract text NOT NULL CHECK (deletion_contract IN (
    'source_delete', 'archive', 'tombstone', 'metadata_only', 'retain', 'manual'
  )),
  status text NOT NULL CHECK (status IN ('configured', 'authorized', 'unauthorized', 'revoked')),
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  last_synchronized_at timestamptz,
  UNIQUE(source_type, native_user_id)
);
CREATE TABLE canon.artifact (
  artifact_id text PRIMARY KEY,
  blob_sha256 text NOT NULL CHECK (blob_sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL CHECK (bytes >= 0),
  dedupe_hash text NOT NULL UNIQUE CHECK (dedupe_hash ~ '^[0-9a-f]{64}$'),
  connection_id text REFERENCES canon.source_connection(connection_id),
  source_native_id text,
  content_type text NOT NULL,
  native_metadata jsonb NOT NULL,
  lifecycle_state text NOT NULL CHECK (lifecycle_state IN (
    'DISCOVERED', 'QUARANTINED', 'REVIEW_REQUIRED', 'PUBLISHABLE', 'PUBLISHED', 'ARCHIVED'
  )),
  security_status text NOT NULL CHECK (security_status IN ('PENDING', 'CLEAN', 'QUARANTINED')),
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  deleted_seq bigint REFERENCES canon.event(seq),
  UNIQUE(connection_id, source_native_id)
);
CREATE OR REPLACE FUNCTION canon.reject_artifact_identity_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.artifact_id <> OLD.artifact_id
    OR NEW.blob_sha256 <> OLD.blob_sha256
    OR NEW.bytes <> OLD.bytes
    OR NEW.dedupe_hash <> OLD.dedupe_hash THEN
    RAISE EXCEPTION 'Artifact identity fields are immutable.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER artifact_identity_immutable
BEFORE UPDATE ON canon.artifact
FOR EACH ROW EXECUTE FUNCTION canon.reject_artifact_identity_mutation();
CREATE TABLE canon.source_record (
  connection_id text NOT NULL REFERENCES canon.source_connection(connection_id),
  source_native_id text NOT NULL,
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  dedupe_hash text NOT NULL CHECK (dedupe_hash ~ '^[0-9a-f]{64}$'),
  discovered_seq bigint NOT NULL REFERENCES canon.event(seq),
  PRIMARY KEY (connection_id, source_native_id)
);
CREATE TABLE canon.document_version (
  document_id text PRIMARY KEY,
  artifact_id text NOT NULL UNIQUE REFERENCES canon.artifact(artifact_id),
  title text NOT NULL,
  body text NOT NULL,
  source_url text NOT NULL,
  author_id text NOT NULL,
  author_name text,
  created_at timestamptz NOT NULL,
  language text,
  links jsonb NOT NULL,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
CREATE TABLE canon.provenance_edge (
  from_kind text NOT NULL,
  from_id text NOT NULL,
  to_kind text NOT NULL,
  to_id text NOT NULL,
  edge_type text NOT NULL,
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  PRIMARY KEY (from_kind, from_id, to_kind, to_id, edge_type)
);
CREATE OR REPLACE FUNCTION canon.reject_provenance_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A provenance edge cannot change after creation.';
END;
$$;
CREATE TRIGGER provenance_no_update
BEFORE UPDATE ON canon.provenance_edge
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_provenance_update();
`,
};

export const derivedSearch: Migration = {
  id: '002_derived_search',
  up: `
CREATE SCHEMA IF NOT EXISTS derived;
CREATE TABLE derived.projection_generation (
  generation_id text PRIMARY KEY,
  validated boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT false,
  built_from_seq bigint NOT NULL CHECK (built_from_seq >= 0),
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX one_active_search_generation
  ON derived.projection_generation(active) WHERE active;
CREATE OR REPLACE FUNCTION derived.require_validated_generation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active AND NOT NEW.validated THEN
    RAISE EXCEPTION 'An unvalidated projection generation cannot become active.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER projection_validate_before_activate
BEFORE INSERT OR UPDATE ON derived.projection_generation
FOR EACH ROW EXECUTE FUNCTION derived.require_validated_generation();
CREATE TABLE derived.search_document (
  generation_id text NOT NULL REFERENCES derived.projection_generation(generation_id) ON DELETE CASCADE,
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  document_id text NOT NULL REFERENCES canon.document_version(document_id),
  title text NOT NULL,
  body text NOT NULL,
  source_url text NOT NULL,
  lifecycle_state text NOT NULL CHECK (lifecycle_state = 'PUBLISHED'),
  security_status text NOT NULL CHECK (security_status <> 'QUARANTINED'),
  knowledge_field text NOT NULL,
  required_clearance text NOT NULL CHECK (required_clearance IN (
    'public', 'internal', 'confidential', 'restricted'
  )),
  scope_identifiers jsonb NOT NULL,
  allowed_actions jsonb NOT NULL,
  dedicated_access_required boolean NOT NULL,
  combination_groups jsonb NOT NULL,
  policy_version bigint NOT NULL CHECK (policy_version > 0),
  PRIMARY KEY (generation_id, document_id)
);
CREATE INDEX search_document_generation ON derived.search_document(generation_id);
CREATE TABLE canon.policy_exposure (
  artifact_id text PRIMARY KEY REFERENCES canon.artifact(artifact_id),
  policy_version bigint NOT NULL CHECK (policy_version > 0)
);
`,
};

export const governanceFoundation: Migration = {
  id: '003_governance_foundation',
  up: `
CREATE TABLE canon.grant_record (
  grant_id text PRIMARY KEY,
  principal_id text NOT NULL,
  actions jsonb NOT NULL,
  scopes jsonb NOT NULL,
  field_clearance jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_seq bigint REFERENCES canon.event(seq),
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
CREATE TABLE canon.exposure_ledger (
  seq bigint NOT NULL REFERENCES canon.event(seq),
  principal_id text NOT NULL,
  dimension text NOT NULL,
  cost bigint NOT NULL CHECK (cost >= 0),
  PRIMARY KEY (seq, principal_id, dimension)
);
CREATE TRIGGER exposure_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.exposure_ledger
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
CREATE TABLE canon.audit_record (
  audit_id text PRIMARY KEY,
  tier text NOT NULL CHECK (tier IN ('A', 'B')),
  event_seq bigint NOT NULL REFERENCES canon.event(seq),
  decision text NOT NULL,
  reference_ids jsonb NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE TABLE canon.deletion_record (
  deletion_id text PRIMARY KEY,
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  reason text NOT NULL,
  event_seq bigint NOT NULL REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL
);
`,
};

export const progressiveReadFoundation: Migration = {
  id: '004_progressive_read',
  up: `
CREATE TABLE canon.evidence_block (
  block_id text PRIMARY KEY,
  document_id text NOT NULL REFERENCES canon.document_version(document_id),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  kind text NOT NULL CHECK (kind IN ('paragraph')),
  start_offset integer NOT NULL CHECK (start_offset >= 0),
  end_offset integer NOT NULL CHECK (end_offset > start_offset),
  text text NOT NULL,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  coordinate_unit text NOT NULL CHECK (coordinate_unit = 'utf16_code_unit'),
  parser_version text NOT NULL CHECK (parser_version = 'akh2-text-v1'),
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  UNIQUE(document_id, ordinal),
  UNIQUE(document_id, start_offset, end_offset)
);
UPDATE derived.search_document
SET allowed_actions = allowed_actions || '["history"]'::jsonb
WHERE NOT allowed_actions @> '["history"]'::jsonb;
`,
  afterUp: async (transaction) => {
    const documents = await transaction.query<{
      document_id: string;
      body: string;
      created_seq: number | bigint;
    }>('SELECT document_id, body, created_seq FROM canon.document_version ORDER BY document_id');
    for (const document of documents.rows) {
      for (const block of evidenceBlocksForDocument({
        documentId: document.document_id,
        body: document.body,
      })) {
        await transaction.query(
          `INSERT INTO canon.evidence_block(
            block_id, document_id, ordinal, kind, start_offset, end_offset, text,
            content_sha256, coordinate_unit, parser_version, created_seq
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            block.blockId, block.documentId, block.ordinal, block.kind,
            block.startOffset, block.endOffset, block.text, block.contentSha256,
            block.coordinateUnit, block.parserVersion, document.created_seq,
          ],
        );
      }
    }
  },
};

export const rankedSearchFoundation: Migration = {
  id: '005_ranked_search',
  up: `
ALTER TABLE derived.search_document
ADD COLUMN search_vector tsvector
GENERATED ALWAYS AS (to_tsvector('simple', title || E'\\n' || body)) STORED;
CREATE INDEX search_document_full_text
ON derived.search_document USING gin(search_vector);
`,
};

export const webSourceFoundation: Migration = {
  id: '006_web_source',
  up: `
ALTER TABLE canon.source_connection
DROP CONSTRAINT source_connection_source_type_check;
ALTER TABLE canon.source_connection
ADD CONSTRAINT source_connection_source_type_check CHECK (source_type IN ('x', 'web'));
`,
};

export const embeddingSearchFoundation: Migration = {
  id: '007_embedding_search',
  up: `
CREATE TABLE derived.embedding_document (
  model text NOT NULL,
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  document_id text NOT NULL REFERENCES canon.document_version(document_id),
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  dimensions integer NOT NULL CHECK (dimensions > 0),
  embedding jsonb NOT NULL CHECK (jsonb_typeof(embedding) = 'array'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (model, document_id)
);
CREATE INDEX embedding_document_artifact ON derived.embedding_document(model, artifact_id);
`,
};

export const progressiveSummaryFoundation: Migration = {
  id: '008_progressive_summary',
  up: `
CREATE TABLE derived.artifact_summary (
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  document_id text NOT NULL REFERENCES canon.document_version(document_id),
  model text NOT NULL,
  prompt_version text NOT NULL,
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('ready', 'rejected')),
  content jsonb,
  reason_code text CHECK (reason_code IN (
    'schema_invalid', 'evidence_invalid', 'size_invalid', 'model_unavailable'
  )),
  response_sha256 text NOT NULL CHECK (response_sha256 ~ '^[0-9a-f]{64}$'),
  generated_at timestamptz NOT NULL,
  PRIMARY KEY (artifact_id, model, prompt_version),
  CHECK (
    (status = 'ready' AND content IS NOT NULL AND reason_code IS NULL)
    OR (status = 'rejected' AND content IS NULL AND reason_code IS NOT NULL)
  )
);
CREATE INDEX artifact_summary_document ON derived.artifact_summary(document_id, status);
`,
};

export const familySummaryFoundation: Migration = {
  id: '009_family_summary',
  up: `
ALTER TABLE derived.artifact_summary
DROP CONSTRAINT artifact_summary_reason_code_check;
ALTER TABLE derived.artifact_summary
ADD CONSTRAINT artifact_summary_reason_code_check CHECK (reason_code IN (
  'schema_invalid', 'evidence_invalid', 'size_invalid', 'language_invalid', 'model_unavailable'
));
CREATE TABLE derived.family_summary (
  root_artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  contributor_key text NOT NULL CHECK (contributor_key ~ '^[0-9a-f]{64}$'),
  contributor_artifact_ids jsonb NOT NULL CHECK (jsonb_typeof(contributor_artifact_ids) = 'array'),
  model text NOT NULL,
  prompt_version text NOT NULL,
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('ready', 'rejected')),
  content jsonb,
  reason_code text CHECK (reason_code IN (
    'schema_invalid', 'evidence_invalid', 'size_invalid', 'language_invalid', 'model_unavailable'
  )),
  response_sha256 text NOT NULL CHECK (response_sha256 ~ '^[0-9a-f]{64}$'),
  generated_at timestamptz NOT NULL,
  PRIMARY KEY (root_artifact_id, contributor_key, model, prompt_version),
  CHECK (
    (status = 'ready' AND content IS NOT NULL AND reason_code IS NULL)
    OR (status = 'rejected' AND content IS NULL AND reason_code IS NOT NULL)
  )
);
CREATE INDEX family_summary_root ON derived.family_summary(root_artifact_id, generated_at DESC);
`,
};

export const contextNamespaceFoundation: Migration = {
  id: '010_context_namespace',
  up: `
CREATE TABLE derived.context_generation (
  generation_id text PRIMARY KEY,
  search_generation_id text NOT NULL REFERENCES derived.projection_generation(generation_id),
  validated boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX context_generation_active
ON derived.context_generation(active) WHERE active;
CREATE TABLE derived.context_node (
  generation_id text NOT NULL REFERENCES derived.context_generation(generation_id),
  node_id text NOT NULL CHECK (node_id ~ '^ctx_[0-9a-f]{40}$'),
  node_kind text NOT NULL CHECK (node_kind IN ('root', 'source_type', 'source_connection', 'artifact')),
  artifact_id text REFERENCES canon.artifact(artifact_id),
  policy_fingerprint text NOT NULL CHECK (policy_fingerprint ~ '^[0-9a-f]{64}$'),
  contribution_closure_hash text NOT NULL CHECK (contribution_closure_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (generation_id, node_id),
  CHECK ((node_kind = 'artifact') = (artifact_id IS NOT NULL))
);
CREATE TABLE derived.context_alias (
  generation_id text NOT NULL REFERENCES derived.context_generation(generation_id),
  uri text NOT NULL CHECK (uri ~ '^akh://'),
  parent_uri text,
  segment text NOT NULL,
  node_id text NOT NULL,
  alias_kind text NOT NULL CHECK (alias_kind IN ('directory', 'leaf')),
  PRIMARY KEY (generation_id, uri),
  FOREIGN KEY (generation_id, node_id) REFERENCES derived.context_node(generation_id, node_id)
);
CREATE INDEX context_alias_parent ON derived.context_alias(generation_id, parent_uri, segment);
CREATE INDEX context_node_artifact ON derived.context_node(generation_id, artifact_id);
`,
};

export const retrievalTraceFoundation: Migration = {
  id: '011_retrieval_trace',
  up: `
CREATE TABLE derived.retrieval_trace (
  trace_id text PRIMARY KEY CHECK (trace_id ~ '^rtr_[0-9a-f]{40}$'),
  request_id text NOT NULL,
  actor_principal text NOT NULL,
  policy_epoch bigint NOT NULL CHECK (policy_epoch > 0),
  plan jsonb NOT NULL CHECK (jsonb_typeof(plan) = 'object'),
  fallback_reason text,
  admission_mode text NOT NULL CHECK (admission_mode IN ('off', 'shadow', 'enforce')),
  visited_nodes jsonb NOT NULL CHECK (jsonb_typeof(visited_nodes) = 'array'),
  decisions jsonb NOT NULL CHECK (jsonb_typeof(decisions) = 'array'),
  selected_evidence jsonb NOT NULL CHECK (jsonb_typeof(selected_evidence) = 'array'),
  context_token_count integer NOT NULL CHECK (context_token_count >= 0),
  stage_latency_ms jsonb NOT NULL CHECK (jsonb_typeof(stage_latency_ms) = 'object'),
  stop_reason text NOT NULL CHECK (stop_reason IN (
    'complete', 'no_query', 'no_candidate', 'result_budget', 'node_budget',
    'latency_budget', 'token_budget', 'error'
  )),
  errors jsonb NOT NULL CHECK (jsonb_typeof(errors) = 'array'),
  created_at timestamptz NOT NULL,
  UNIQUE(request_id, actor_principal)
);
CREATE INDEX retrieval_trace_actor_time ON derived.retrieval_trace(actor_principal, created_at DESC);
`,
};

export const localKnowledgeFoundation: Migration = {
  id: '012_local_knowledge',
  up: `
ALTER TABLE canon.source_connection
DROP CONSTRAINT source_connection_source_type_check;
ALTER TABLE canon.source_connection
ADD CONSTRAINT source_connection_source_type_check CHECK (source_type IN ('x', 'web', 'local'));
INSERT INTO canon.event_type(type) VALUES
  ('resource_missing'), ('collection_created'),
  ('collection_membership_added'), ('collection_membership_removed')
ON CONFLICT DO NOTHING;
ALTER TABLE derived.context_node
DROP CONSTRAINT context_node_node_kind_check;
ALTER TABLE derived.context_node
ADD CONSTRAINT context_node_node_kind_check CHECK (
  node_kind IN ('root', 'source_type', 'source_connection', 'artifact', 'collection')
);
CREATE TABLE canon.local_source_inventory (
  connection_id text NOT NULL REFERENCES canon.source_connection(connection_id),
  native_id text NOT NULL,
  relative_path text NOT NULL,
  synchronization_state text NOT NULL CHECK (synchronization_state IN ('current', 'missing')),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  modified_at timestamptz NOT NULL,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  observed_at timestamptz NOT NULL,
  event_seq bigint NOT NULL REFERENCES canon.event(seq),
  PRIMARY KEY (connection_id, native_id),
  UNIQUE (connection_id, relative_path)
);
CREATE TABLE canon.collection (
  collection_id text PRIMARY KEY CHECK (collection_id ~ '^col_[0-9a-f]{24}$'),
  name text NOT NULL CHECK (length(btrim(name)) > 0 AND length(name) <= 120),
  parent_collection_id text REFERENCES canon.collection(collection_id),
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  archived_seq bigint REFERENCES canon.event(seq),
  CHECK (parent_collection_id IS NULL OR parent_collection_id <> collection_id),
  UNIQUE NULLS NOT DISTINCT (parent_collection_id, name)
);
CREATE TABLE canon.collection_membership (
  collection_id text NOT NULL REFERENCES canon.collection(collection_id),
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  added_seq bigint NOT NULL REFERENCES canon.event(seq),
  removed_seq bigint REFERENCES canon.event(seq),
  PRIMARY KEY (collection_id, artifact_id, added_seq)
);
CREATE UNIQUE INDEX one_active_collection_membership
ON canon.collection_membership(collection_id, artifact_id) WHERE removed_seq IS NULL;
`,
};

export const contextGenerationRepair: Migration = {
  id: '013_context_generation_repair',
  up: `
CREATE TABLE derived.context_generation_duplicate_repair (
  generation_id text NOT NULL,
  search_generation_id text NOT NULL,
  validated boolean NOT NULL,
  active boolean NOT NULL,
  created_at timestamptz NOT NULL,
  repair_reason text NOT NULL,
  repaired_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO derived.context_generation_duplicate_repair(
  generation_id, search_generation_id, validated, active, created_at, repair_reason
)
SELECT generation_id, search_generation_id, validated, active, created_at,
  'duplicate_generation_identifier'
FROM derived.context_generation
WHERE generation_id IN (
  SELECT generation_id FROM derived.context_generation
  GROUP BY generation_id HAVING count(*) > 1
);
WITH ranked AS (
  SELECT ctid, row_number() OVER (
    PARTITION BY generation_id
    ORDER BY active DESC, validated DESC, created_at DESC, ctid
  ) AS position
  FROM derived.context_generation
)
DELETE FROM derived.context_generation
WHERE ctid IN (SELECT ctid FROM ranked WHERE position > 1);
UPDATE derived.context_generation SET active = false WHERE active;
REINDEX TABLE derived.context_generation;
`,
};

export const interestReviewFoundation: Migration = {
  id: '014_interest_review',
  up: `
INSERT INTO canon.event_type(type) VALUES ('interest_reviewed') ON CONFLICT DO NOTHING;
CREATE TABLE canon.interest_review (
  review_id text PRIMARY KEY CHECK (review_id ~ '^irv_[0-9a-f]{40}$'),
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  reviewer_principal text NOT NULL CHECK (length(btrim(reviewer_principal)) > 0),
  interest smallint NOT NULL CHECK (interest BETWEEN 0 AND 4),
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL
);
CREATE INDEX interest_review_artifact_reviewer
ON canon.interest_review(artifact_id, reviewer_principal, created_seq DESC);
`,
};

export const accessSegmentFoundation: Migration = {
  id: '015_access_segments',
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('access_segment_created'), ('artifact_access_segments_changed')
ON CONFLICT DO NOTHING;
CREATE TABLE canon.access_segment (
  segment_id text PRIMARY KEY CHECK (segment_id ~ '^seg_[0-9a-f]{24}$'),
  name text NOT NULL CHECK (length(btrim(name)) > 0 AND length(name) <= 120),
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  archived_seq bigint REFERENCES canon.event(seq),
  UNIQUE(name)
);
CREATE TABLE canon.artifact_access_segment (
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  segment_id text NOT NULL REFERENCES canon.access_segment(segment_id),
  assigned_seq bigint NOT NULL REFERENCES canon.event(seq),
  replaced_seq bigint REFERENCES canon.event(seq),
  PRIMARY KEY (artifact_id, segment_id, assigned_seq)
);
CREATE UNIQUE INDEX one_active_artifact_access_segment
ON canon.artifact_access_segment(artifact_id, segment_id) WHERE replaced_seq IS NULL;
ALTER TABLE canon.grant_record ADD COLUMN acting_agent text;
ALTER TABLE canon.grant_record ADD COLUMN delegation_root text;
ALTER TABLE canon.grant_record ADD COLUMN obligations jsonb;
ALTER TABLE canon.grant_record ADD COLUMN issued_at timestamptz;
ALTER TABLE canon.grant_record ADD COLUMN policy_epoch bigint;
`,
};

export const explicitMemoryFoundation: Migration = {
  id: '016_explicit_memory',
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('memory_recorded'), ('memory_superseded')
ON CONFLICT DO NOTHING;
ALTER TABLE canon.source_connection
DROP CONSTRAINT source_connection_source_type_check;
ALTER TABLE canon.source_connection
ADD CONSTRAINT source_connection_source_type_check CHECK (source_type IN ('x', 'web', 'local', 'memory'));
CREATE TABLE canon.memory_record (
  artifact_id text PRIMARY KEY REFERENCES canon.artifact(artifact_id),
  memory_type text NOT NULL CHECK (memory_type IN ('event', 'preference', 'entity_state', 'case')),
  state text NOT NULL CHECK (state IN (
    'proposed', 'active', 'rejected', 'superseded', 'contradicted', 'stale'
  )),
  source_artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  evidence_block_ids jsonb NOT NULL CHECK (
    jsonb_typeof(evidence_block_ids) = 'array' AND jsonb_array_length(evidence_block_ids) > 0
  ),
  extraction_model text,
  prompt_version text,
  creator_principal text NOT NULL CHECK (length(btrim(creator_principal)) > 0),
  observed_at timestamptz NOT NULL,
  extracted_at timestamptz NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz,
  confidence text NOT NULL CHECK (confidence IN ('explicit', 'low', 'medium', 'high')),
  prior_artifact_id text REFERENCES canon.artifact(artifact_id),
  change_reason text,
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  CHECK (valid_until IS NULL OR valid_until > valid_from),
  CHECK ((prior_artifact_id IS NULL) = (change_reason IS NULL))
);
CREATE TABLE canon.memory_state_history (
  artifact_id text NOT NULL REFERENCES canon.memory_record(artifact_id),
  state text NOT NULL CHECK (state IN (
    'proposed', 'active', 'rejected', 'superseded', 'contradicted', 'stale'
  )),
  event_seq bigint NOT NULL REFERENCES canon.event(seq),
  reason text,
  PRIMARY KEY (artifact_id, event_seq)
);
CREATE UNIQUE INDEX one_active_memory_successor
ON canon.memory_record(prior_artifact_id) WHERE prior_artifact_id IS NOT NULL AND state = 'active';
`,
};

export const memoryLifecycleFoundation: Migration = {
  id: '017_memory_lifecycle',
  up: `
INSERT INTO canon.event_type(type) VALUES ('memory_dismissed') ON CONFLICT DO NOTHING;
`,
};

export const projectRecordFoundation: Migration = {
  id: '018_project_records',
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('project_record_created'), ('project_record_rectified')
ON CONFLICT DO NOTHING;
ALTER TABLE canon.source_connection
DROP CONSTRAINT source_connection_source_type_check;
ALTER TABLE canon.source_connection
ADD CONSTRAINT source_connection_source_type_check CHECK (source_type IN ('x', 'web', 'local', 'memory', 'project'));
CREATE TABLE canon.project_record_revision (
  revision_id text PRIMARY KEY CHECK (revision_id ~ '^prv_[0-9a-f]{40}$'),
  record_key text NOT NULL CHECK (record_key ~ '^[a-z0-9][a-z0-9/-]{0,159}$'),
  revision_number integer NOT NULL CHECK (revision_number > 0),
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  parent_revision_id text REFERENCES canon.project_record_revision(revision_id),
  commit_reason text NOT NULL CHECK (length(btrim(commit_reason)) BETWEEN 1 AND 500),
  creator_principal text NOT NULL CHECK (length(btrim(creator_principal)) > 0),
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL,
  UNIQUE(record_key, revision_number),
  CHECK ((revision_number = 1) = (parent_revision_id IS NULL))
);
CREATE UNIQUE INDEX one_project_record_successor
ON canon.project_record_revision(parent_revision_id) WHERE parent_revision_id IS NOT NULL;
CREATE INDEX project_record_current
ON canon.project_record_revision(record_key, revision_number DESC);
`,
};

export const sourceRecordSecurityFoundation: Migration = {
  id: '019_source_record_security',
  up: `
ALTER TABLE canon.source_record
ADD COLUMN security_status text NOT NULL DEFAULT 'CLEAN'
  CHECK (security_status IN ('CLEAN', 'QUARANTINED'));
ALTER TABLE canon.source_record
ADD COLUMN security_findings jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(security_findings) = 'array');
ALTER TABLE canon.source_record
ADD COLUMN quarantined_seq bigint REFERENCES canon.event(seq);
`,
};

export const retrievalFeedbackFoundation: Migration = {
  id: '020_retrieval_feedback',
  up: `
INSERT INTO canon.event_type(type) VALUES ('retrieval_feedback_recorded') ON CONFLICT DO NOTHING;
CREATE TABLE canon.retrieval_feedback (
  feedback_id text PRIMARY KEY CHECK (feedback_id ~ '^rtf_[0-9a-f]{40}$'),
  trace_id text NOT NULL CHECK (trace_id ~ '^rtr_[0-9a-f]{40}$'),
  request_id text NOT NULL CHECK (length(btrim(request_id)) > 0),
  actor_principal text NOT NULL CHECK (length(btrim(actor_principal)) > 0),
  outcome text NOT NULL CHECK (outcome IN ('useful', 'missed', 'incorrect')),
  expected_artifact_id text REFERENCES canon.artifact(artifact_id),
  reason_code text CHECK (reason_code IN (
    'helpful_context', 'missing_evidence', 'wrong_evidence', 'outdated_memory', 'other'
  )),
  policy_epoch bigint NOT NULL CHECK (policy_epoch > 0),
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL
);
CREATE INDEX retrieval_feedback_trace_time
ON canon.retrieval_feedback(trace_id, created_seq DESC);
CREATE TRIGGER retrieval_feedback_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.retrieval_feedback
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
`,
};

export const governedSkillFoundation: Migration = {
  id: '021_governed_skill',
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('skill_reference_imported'), ('skill_adaptation_recorded')
ON CONFLICT DO NOTHING;
ALTER TABLE canon.source_connection
DROP CONSTRAINT source_connection_source_type_check;
ALTER TABLE canon.source_connection
ADD CONSTRAINT source_connection_source_type_check
CHECK (source_type IN ('x', 'web', 'local', 'memory', 'project', 'skill'));
CREATE TABLE canon.skill_version (
  skill_version_id text PRIMARY KEY CHECK (skill_version_id ~ '^skv_[0-9a-f]{40}$'),
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z0-9][a-z0-9/-]{0,159}$'),
  role text NOT NULL CHECK (role IN ('reference', 'adaptation')),
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  reference_artifact_id text REFERENCES canon.artifact(artifact_id),
  upstream_url text NOT NULL CHECK (length(btrim(upstream_url)) > 0),
  upstream_revision text NOT NULL CHECK (length(btrim(upstream_revision)) BETWEEN 1 AND 256),
  license text NOT NULL CHECK (length(btrim(license)) BETWEEN 1 AND 128),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  change_summary text CHECK (length(btrim(change_summary)) BETWEEN 1 AND 500),
  static_findings jsonb NOT NULL CHECK (jsonb_typeof(static_findings) = 'array'),
  creator_principal text NOT NULL CHECK (length(btrim(creator_principal)) > 0),
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL,
  CHECK ((role = 'reference') = (reference_artifact_id IS NULL)),
  CHECK ((role = 'adaptation') = (change_summary IS NOT NULL))
);
CREATE INDEX skill_version_key_time ON canon.skill_version(skill_key, created_seq DESC);
CREATE TRIGGER skill_version_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.skill_version
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
`,
};

export const evidenceUsefulnessFoundation: Migration = {
  id: '022_evidence_usefulness',
  up: `
INSERT INTO canon.event_type(type) VALUES ('evidence_feedback_recorded') ON CONFLICT DO NOTHING;
CREATE TABLE canon.evidence_feedback_batch (
  batch_id text PRIMARY KEY CHECK (batch_id ~ '^efb_[0-9a-f]{40}$'),
  trace_id text NOT NULL CHECK (trace_id ~ '^rtr_[0-9a-f]{40}$'),
  request_id text NOT NULL CHECK (length(btrim(request_id)) > 0),
  actor_principal text NOT NULL CHECK (length(btrim(actor_principal)) > 0),
  policy_epoch bigint NOT NULL CHECK (policy_epoch > 0),
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL,
  UNIQUE(trace_id, actor_principal)
);
CREATE TABLE canon.evidence_feedback_item (
  batch_id text NOT NULL REFERENCES canon.evidence_feedback_batch(batch_id),
  artifact_id text NOT NULL REFERENCES canon.artifact(artifact_id),
  block_id text NOT NULL REFERENCES canon.evidence_block(block_id),
  signal text NOT NULL CHECK (signal IN ('useful', 'no_value')),
  reason_code text NOT NULL CHECK (reason_code IN (
    'direct_answer', 'necessary_context', 'novel_signal',
    'duplicate', 'boilerplate', 'off_topic', 'too_fragmentary'
  )),
  PRIMARY KEY (batch_id, block_id)
);
CREATE INDEX evidence_feedback_item_block
ON canon.evidence_feedback_item(block_id, batch_id);
CREATE TRIGGER evidence_feedback_batch_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.evidence_feedback_batch
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
CREATE TRIGGER evidence_feedback_item_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.evidence_feedback_item
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
`,
};

export const stableMemoryKeyFoundation: Migration = {
  id: '023_stable_memory_key',
  up: `
ALTER TABLE canon.memory_record
ADD COLUMN memory_key text CHECK (memory_key ~ '^[a-z0-9][a-z0-9._/-]{0,159}$');
CREATE UNIQUE INDEX one_active_memory_key
ON canon.memory_record(creator_principal, memory_key)
WHERE memory_key IS NOT NULL AND state = 'active';
`,
};

export const queryEmbeddingCacheFoundation: Migration = {
  id: '024_query_embedding_cache',
  up: `
CREATE TABLE derived.query_embedding_cache (
  provider_id text NOT NULL CHECK (provider_id IN ('ollama', 'lmstudio')),
  model text NOT NULL CHECK (length(btrim(model)) > 0),
  query_sha256 text NOT NULL CHECK (query_sha256 ~ '^[0-9a-f]{64}$'),
  dimensions integer NOT NULL CHECK (dimensions > 0),
  embedding jsonb NOT NULL CHECK (jsonb_typeof(embedding) = 'array'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (provider_id, model, query_sha256)
);
`,
};

export const agentSessionFoundation: Migration = {
  id: '025_agent_sessions',
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('session_started'), ('session_message_recorded'), ('session_committed'),
  ('inferred_memory_reviewed')
ON CONFLICT DO NOTHING;
CREATE TABLE canon.agent_session (
  session_id text PRIMARY KEY CHECK (session_id ~ '^ses_[0-9a-f]{40}$'),
  actor_principal text NOT NULL CHECK (length(btrim(actor_principal)) > 0),
  actor_agent text NOT NULL CHECK (length(btrim(actor_agent)) > 0),
  collection_ids jsonb NOT NULL CHECK (jsonb_typeof(collection_ids) = 'array'),
  status text NOT NULL CHECK (status IN ('open', 'committed')),
  started_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  committed_seq bigint UNIQUE REFERENCES canon.event(seq),
  started_at timestamptz NOT NULL,
  committed_at timestamptz,
  CHECK ((status = 'committed') = (committed_seq IS NOT NULL)),
  CHECK ((status = 'committed') = (committed_at IS NOT NULL))
);
CREATE TABLE canon.session_message (
  message_id text PRIMARY KEY CHECK (message_id ~ '^msg_[0-9a-f]{40}$'),
  session_id text NOT NULL REFERENCES canon.agent_session(session_id),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'tool_call', 'tool_result')),
  artifact_id text NOT NULL UNIQUE REFERENCES canon.artifact(artifact_id),
  tool_name text,
  tool_call_id text,
  created_seq bigint NOT NULL UNIQUE REFERENCES canon.event(seq),
  created_at timestamptz NOT NULL,
  UNIQUE(session_id, ordinal),
  CHECK ((role IN ('tool_call', 'tool_result')) = (tool_call_id IS NOT NULL)),
  CHECK ((role IN ('tool_call', 'tool_result')) = (tool_name IS NOT NULL))
);
CREATE TRIGGER session_message_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.session_message
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
`,
};

export const sqlVectorSearchFoundation: Migration = {
  id: '026_sql_vector_search',
  up: `
CREATE EXTENSION IF NOT EXISTS vector;
ALTER TABLE derived.embedding_document ADD COLUMN embedding_vector vector;
UPDATE derived.embedding_document SET embedding_vector = embedding::text::vector
WHERE embedding_vector IS NULL;
`,
};

export const evidenceBlockSearchFoundation: Migration = {
  id: '027_evidence_block_search',
  up: `
ALTER TABLE canon.evidence_block ADD COLUMN search_vector tsvector
GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED;
CREATE INDEX evidence_block_full_text
ON canon.evidence_block USING gin(search_vector);
CREATE INDEX artifact_conversation_context
ON canon.artifact ((native_metadata ->> 'conversation_id'))
WHERE native_metadata ->> 'conversation_id' IS NOT NULL;
CREATE INDEX artifact_source_context
ON canon.artifact ((native_metadata ->> 'source_context_id'))
WHERE native_metadata ->> 'source_context_id' IS NOT NULL;
`,
};

export const standingContextFoundation: Migration = {
  id: '028_standing_context',
  up: `
CREATE TABLE derived.standing_context_pack (
  pack_key text PRIMARY KEY CHECK (pack_key ~ '^scp_[0-9a-f]{40}$'),
  actor_principal text NOT NULL CHECK (length(btrim(actor_principal)) > 0),
  acting_agent text,
  policy_epoch bigint NOT NULL CHECK (policy_epoch > 0),
  policy_fingerprint text NOT NULL CHECK (policy_fingerprint ~ '^[0-9a-f]{64}$'),
  generation_id text NOT NULL,
  collection_scope jsonb NOT NULL CHECK (jsonb_typeof(collection_scope) = 'array'),
  content jsonb NOT NULL,
  token_estimate integer NOT NULL CHECK (token_estimate >= 0),
  created_at timestamptz NOT NULL
);
`,
};

export const quarantineReleaseFoundation: Migration = {
  id: '029_quarantine_release',
  up: `
INSERT INTO canon.event_type(type) VALUES ('quarantine_released')
ON CONFLICT DO NOTHING;
`,
};

export const tenantFoundation: Migration = {
  id: '030_tenant_foundation',
  // Every knowledge table carries the tenant fact. The GUC default is a
  // fail-closed request-context carrier: an unbound session yields NULL and
  // the NOT NULL constraint rejects the write. The backfill uses the
  // ADD COLUMN fast default so append-only triggers do not fire.
  // Row-level security repeats the predicate for a non-superuser role;
  // the local PGlite session is a superuser, where the authorization
  // predicate's tenant clause is the enforcement.
  // Excluded: canon.schema_migration (runner bookkeeping) and
  // canon.event_type (global type catalog).
  // Known deferred risk: content-addressed primary keys (canon.artifact and
  // its peers) collide across tenants; no two tenants share one database
  // until the multi-tenant writer move resolves the key shape.
  up: `
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'canon.event',
    'canon.source_connection',
    'canon.artifact',
    'canon.source_record',
    'canon.document_version',
    'canon.provenance_edge',
    'canon.policy_exposure',
    'canon.grant_record',
    'canon.exposure_ledger',
    'canon.audit_record',
    'canon.deletion_record',
    'canon.evidence_block',
    'canon.local_source_inventory',
    'canon.collection',
    'canon.collection_membership',
    'canon.interest_review',
    'canon.access_segment',
    'canon.artifact_access_segment',
    'canon.memory_record',
    'canon.memory_state_history',
    'canon.project_record_revision',
    'canon.retrieval_feedback',
    'canon.skill_version',
    'canon.evidence_feedback_batch',
    'canon.evidence_feedback_item',
    'canon.agent_session',
    'canon.session_message',
    'derived.projection_generation',
    'derived.search_document',
    'derived.embedding_document',
    'derived.artifact_summary',
    'derived.family_summary',
    'derived.context_generation',
    'derived.context_node',
    'derived.context_alias',
    'derived.retrieval_trace',
    'derived.context_generation_duplicate_repair',
    'derived.query_embedding_cache',
    'derived.standing_context_pack'
  ] LOOP
    EXECUTE format(
      'ALTER TABLE %s ADD COLUMN tenant_id text NOT NULL DEFAULT ''tenant:local'' CHECK (tenant_id <> '''')',
      target
    );
    EXECUTE format(
      'ALTER TABLE %s ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting(''app.tenant_id'', true), '''')',
      target
    );
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL'
      || ' USING (tenant_id = current_setting(''app.tenant_id'', true))'
      || ' WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      target
    );
  END LOOP;
END $$;
`,
};

export const mcpTokenFoundation: Migration = {
  id: '031_mcp_token_foundation',
  // The token table is the tenant-resolution step of HTTP authentication,
  // so it carries no row-level security: a lookup by hash must work before
  // any tenant is known. It stores only the SHA-256 of a secret, never the
  // secret. The tenant is stamped explicitly by the issuing administrative
  // command, not by the session default.
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('token_issued'), ('token_revoked'), ('answer_metered')
ON CONFLICT DO NOTHING;
CREATE TABLE canon.mcp_token (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  grant_id text NOT NULL,
  principal_id text NOT NULL,
  acting_agent text NOT NULL,
  collection_ids jsonb,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
`,
};

export const oauthAuthorizationFoundation: Migration = {
  id: '032_oauth_authorization_foundation',
  // The OAuth tables are the pre-authentication class of migration 031:
  // no row-level security, read on the administrative runtime, secrets
  // stored only as SHA-256 hashes. The ceremony table carries no ledger
  // sequence because an unauthenticated party creates its rows; the
  // durable outcome is ledgered at code issue.
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('oauth_client_registered'), ('oauth_code_issued'),
  ('oauth_refresh_issued'), ('oauth_refresh_rotated'),
  ('oauth_refresh_reuse_revoked'),
  ('oauth_subject_binding_created'), ('oauth_subject_binding_revoked')
ON CONFLICT DO NOTHING;
ALTER TABLE canon.mcp_token ADD COLUMN audience text;
CREATE TABLE canon.oauth_client (
  client_id text PRIMARY KEY CHECK (client_id ~ '^oc_[0-9a-f]{32}$'),
  client_name text NOT NULL CHECK (client_name <> ''),
  redirect_uris jsonb NOT NULL,
  token_endpoint_auth_method text NOT NULL CHECK (token_endpoint_auth_method = 'none'),
  registered_at timestamptz NOT NULL,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
CREATE TABLE canon.oauth_ceremony (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  phase text NOT NULL CHECK (phase IN ('pending', 'confirmable')),
  client_id text NOT NULL REFERENCES canon.oauth_client(client_id),
  redirect_uri text NOT NULL,
  assistant_state text,
  code_challenge text NOT NULL,
  audience text NOT NULL,
  scope text,
  clerk_code_verifier text NOT NULL,
  clerk_nonce text NOT NULL,
  confirm_hash text CHECK (confirm_hash IS NULL OR confirm_hash ~ '^[0-9a-f]{64}$'),
  tenant_id text,
  grant_id text,
  principal_id text,
  acting_agent text,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE TABLE canon.oauth_code (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  client_id text NOT NULL REFERENCES canon.oauth_client(client_id),
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  audience text NOT NULL,
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  grant_id text NOT NULL,
  principal_id text NOT NULL,
  acting_agent text NOT NULL,
  collection_ids jsonb,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
CREATE TABLE canon.oauth_refresh_token (
  refresh_hash text PRIMARY KEY CHECK (refresh_hash ~ '^[0-9a-f]{64}$'),
  family_id text NOT NULL CHECK (family_id ~ '^orf_[0-9a-f]{32}$'),
  client_id text NOT NULL REFERENCES canon.oauth_client(client_id),
  audience text NOT NULL,
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  grant_id text NOT NULL,
  principal_id text NOT NULL,
  acting_agent text NOT NULL,
  collection_ids jsonb,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
CREATE INDEX oauth_refresh_token_family ON canon.oauth_refresh_token(family_id);
CREATE TABLE canon.oauth_subject_binding (
  issuer text NOT NULL CHECK (issuer <> ''),
  subject text NOT NULL CHECK (subject <> ''),
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  grant_id text NOT NULL,
  principal_id text NOT NULL,
  acting_agent text NOT NULL,
  created_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  PRIMARY KEY (issuer, subject)
);
`,
};

export const tenantScopedIdentity: Migration = {
  id: '033_tenant_scoped_identity',
  // Identity v2 scopes new artifact ids, dedupe hashes, and connection ids
  // to the tenant in the hash domain (Move 59). These index changes are
  // the defense-in-depth layer under it: the three global uniqueness
  // surfaces become tenant-leading, so identical content or one shared
  // native source in two tenants no longer collides. Existing rows keep
  // their v1 identities; the capture path derives both forms on read.
  up: `
ALTER TABLE canon.source_connection DROP CONSTRAINT source_connection_source_type_native_user_id_key;
CREATE UNIQUE INDEX source_connection_tenant_native
  ON canon.source_connection(tenant_id, source_type, native_user_id);
ALTER TABLE canon.artifact DROP CONSTRAINT artifact_dedupe_hash_key;
CREATE UNIQUE INDEX artifact_tenant_dedupe ON canon.artifact(tenant_id, dedupe_hash);
ALTER TABLE canon.artifact DROP CONSTRAINT artifact_connection_id_source_native_id_key;
CREATE UNIQUE INDEX artifact_tenant_native
  ON canon.artifact(tenant_id, connection_id, source_native_id);
`,
};

export const tenantScopedGenerations: Migration = {
  id: '034_tenant_scoped_generations',
  // Move 59 follow-up. Four partial unique indexes predate tenancy and
  // still enforce one row for the whole database: one active search
  // generation, one active context generation, one active memory for a
  // (creator, key) pair, and one successor for a project revision. A second
  // tenant's rebuild or record collided with the first tenant's row it
  // could not even see. Each index becomes tenant-leading. The other
  // one-active indexes key on tenant-scoped identifiers and stay.
  up: `
DROP INDEX derived.one_active_search_generation;
CREATE UNIQUE INDEX one_active_search_generation
  ON derived.projection_generation(tenant_id) WHERE active;
DROP INDEX derived.context_generation_active;
CREATE UNIQUE INDEX context_generation_active
  ON derived.context_generation(tenant_id) WHERE active;
DROP INDEX canon.one_active_memory_key;
CREATE UNIQUE INDEX one_active_memory_key
  ON canon.memory_record(tenant_id, creator_principal, memory_key)
  WHERE memory_key IS NOT NULL AND state = 'active';
DROP INDEX canon.one_project_record_successor;
CREATE UNIQUE INDEX one_project_record_successor
  ON canon.project_record_revision(tenant_id, parent_revision_id)
  WHERE parent_revision_id IS NOT NULL;
`,
};

export const artifactLabelFoundation: Migration = {
  id: '035_artifact_label_foundation',
  // ACC-01 Move 69. One label for each artifact that carries a sensitivity
  // level above the default: the deterministic floor computed at write
  // time from the inputs, the writer's request, and the detectors. An
  // artifact without a row reads as 'internal'. Automation only raises a
  // label; every change is one ledger event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('artifact_labeled')
ON CONFLICT DO NOTHING;
CREATE TABLE canon.artifact_label (
  artifact_id text PRIMARY KEY REFERENCES canon.artifact(artifact_id),
  classification text NOT NULL CHECK (classification IN ('public', 'internal', 'confidential', 'restricted')),
  floor_source text NOT NULL CHECK (floor_source IN ('default', 'inherited', 'requested', 'detector')),
  labeled_seq bigint NOT NULL REFERENCES canon.event(seq),
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> '')
);
ALTER TABLE canon.artifact_label ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.artifact_label FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.artifact_label FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const sourceDriftFoundation: Migration = {
  id: '036_source_drift_fields',
  // REV-03 C-5. Capture-time drift signals: the HTTP validators the source
  // offered, when the source was last verified, and its last known status.
  // Rows captured before this migration read as 'unknown', which is the
  // honest value; verification (Move 44) fills the fields going forward.
  up: `
ALTER TABLE canon.source_record ADD COLUMN source_etag text;
ALTER TABLE canon.source_record ADD COLUMN source_last_modified text;
ALTER TABLE canon.source_record ADD COLUMN last_verified_at timestamptz;
ALTER TABLE canon.source_record ADD COLUMN source_status text
  CHECK (source_status IS NULL OR source_status IN ('available', 'changed', 'gone', 'unknown'));
`,
};

export const sourceVerificationFoundation: Migration = {
  id: '037_source_verification',
  // Move 74. One ledger event per verified source; the drift fields on the
  // source record follow the event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('source_verified') ON CONFLICT DO NOTHING;
`,
};

export const oauthRevocationEvent: Migration = {
  id: '038_oauth_revocation_event',
  // Move 88. A client ends its own session through RFC 7009 revocation;
  // the family revoke that follows is ledgered under its own type, apart
  // from the reuse-triggered revoke of migration 032.
  up: `
INSERT INTO canon.event_type(type) VALUES ('oauth_refresh_revoked') ON CONFLICT DO NOTHING;
`,
};

export const roleChangeEvent: Migration = {
  id: '039_role_change_event',
  // Move 89. A role change moves the live sign-in bindings of the prior
  // grant to the new grant; the move is ledgered under its own type.
  up: `
INSERT INTO canon.event_type(type) VALUES ('oauth_subject_binding_rebound') ON CONFLICT DO NOTHING;
`,
};

export const tenantPlanFoundation: Migration = {
  id: '040_tenant_plan_foundation',
  // COM-01 revision 2, Move 91. One plan row per tenant, learned from the
  // Clerk Billing webhook or set by the local operator. No row is the Free
  // plan. Tenant-scoped like every knowledge table; every change is one
  // ledger event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('tenant_plan_set') ON CONFLICT DO NOTHING;
CREATE TABLE canon.tenant_plan (
  tenant_id text PRIMARY KEY DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  plan_id text NOT NULL CHECK (plan_id <> ''),
  source text NOT NULL CHECK (source IN ('clerk_billing', 'local')),
  status text NOT NULL CHECK (status IN ('active', 'past_due', 'ended')),
  subscription_item_id text,
  period_start timestamptz,
  period_end timestamptz,
  recorded_at timestamptz NOT NULL,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
ALTER TABLE canon.tenant_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.tenant_plan FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.tenant_plan FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const tenantScopedAccessSegments: Migration = {
  id: '041_tenant_scoped_access_segments',
  // Move 90 follow-up (2026-09-04). A segment id derives from its name, and
  // every tenant holds one segment named 'tenant', so the global primary
  // key collided the moment a second organization onboarded on the shared
  // database: row-level security hid the first tenant's row from the
  // existence check and the insert failed. The key and the name become
  // tenant-leading, like the identity surfaces of migration 033.
  up: `
ALTER TABLE canon.artifact_access_segment DROP CONSTRAINT artifact_access_segment_segment_id_fkey;
ALTER TABLE canon.access_segment DROP CONSTRAINT access_segment_pkey;
ALTER TABLE canon.access_segment DROP CONSTRAINT access_segment_name_key;
ALTER TABLE canon.access_segment ADD PRIMARY KEY (tenant_id, segment_id);
CREATE UNIQUE INDEX access_segment_tenant_name ON canon.access_segment(tenant_id, name);
ALTER TABLE canon.artifact_access_segment
  ADD CONSTRAINT artifact_access_segment_tenant_segment_fkey
  FOREIGN KEY (tenant_id, segment_id) REFERENCES canon.access_segment(tenant_id, segment_id);
`,
};

export const globalEventSequence: Migration = {
  id: '042_global_event_sequence',
  // Move 90 follow-up (2026-09-04). The ledger is one hash chain for each
  // tenant, but seq is one global primary key that dozens of tables
  // reference. A tenant numbered its events from its own view of the table,
  // so the second organization's first event collided with seq 1 of the
  // first. One allocator now hands out every number; a tenant's chain keeps
  // its prev_hash links and gains gaps, which verification accepts. The
  // check that tied prev_hash to seq 1 goes with it.
  up: `
CREATE SEQUENCE IF NOT EXISTS canon.event_seq;
SELECT setval('canon.event_seq', COALESCE((SELECT max(seq) FROM canon.event), 0) + 1, false);
DO $$
DECLARE
  name text;
BEGIN
  SELECT conname INTO name FROM pg_constraint
    WHERE conrelid = 'canon.event'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%prev_hash IS NULL%' AND pg_get_constraintdef(oid) LIKE '%seq = 1%';
  IF name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE canon.event DROP CONSTRAINT %I', name);
  END IF;
END $$;
`,
};

export const tenantScopedNamedKeys: Migration = {
  id: '043_tenant_scoped_named_keys',
  // Move 90 follow-up (2026-09-05). The sweep after migrations 041 and 042
  // found the rest of one defect class: a key the whole database shares
  // whose value a tenant computes from a name, a caller-supplied
  // identifier, or a principal id, none of which is unique across tenants.
  // Row-level security hides the other tenant's row, so the existence
  // check that precedes the write reports the row absent and the insert
  // fails. Each key becomes tenant-leading.
  //
  // Not changed, and why: `derived.projection_generation` and the
  // `derived.standing_context_pack` and `derived.context_generation` keys
  // that derive from it all fold in the tenant's highest ledger sequence,
  // which migration 042 made globally unique, so they separate already.
  // `canon.audit_record` has no writer in this build.
  up: `
ALTER TABLE canon.project_record_revision
  DROP CONSTRAINT project_record_revision_record_key_revision_number_key;
CREATE UNIQUE INDEX project_record_revision_tenant_key
  ON canon.project_record_revision(tenant_id, record_key, revision_number);

ALTER TABLE canon.evidence_feedback_batch
  DROP CONSTRAINT evidence_feedback_batch_trace_id_actor_principal_key;
CREATE UNIQUE INDEX evidence_feedback_batch_tenant_trace
  ON canon.evidence_feedback_batch(tenant_id, trace_id, actor_principal);

ALTER TABLE derived.retrieval_trace
  DROP CONSTRAINT retrieval_trace_request_id_actor_principal_key;
ALTER TABLE derived.retrieval_trace DROP CONSTRAINT retrieval_trace_pkey;
ALTER TABLE derived.retrieval_trace ADD PRIMARY KEY (tenant_id, trace_id);
CREATE UNIQUE INDEX retrieval_trace_tenant_request
  ON derived.retrieval_trace(tenant_id, request_id, actor_principal);

ALTER TABLE derived.query_embedding_cache DROP CONSTRAINT query_embedding_cache_pkey;
ALTER TABLE derived.query_embedding_cache
  ADD PRIMARY KEY (tenant_id, provider_id, model, query_sha256);

ALTER TABLE canon.collection_membership DROP CONSTRAINT collection_membership_collection_id_fkey;
ALTER TABLE canon.collection DROP CONSTRAINT collection_parent_collection_id_fkey;
ALTER TABLE canon.collection DROP CONSTRAINT collection_parent_collection_id_name_key;
ALTER TABLE canon.collection DROP CONSTRAINT collection_pkey;
ALTER TABLE canon.collection ADD PRIMARY KEY (tenant_id, collection_id);
CREATE UNIQUE INDEX collection_tenant_parent_name
  ON canon.collection(tenant_id, parent_collection_id, name) NULLS NOT DISTINCT;
ALTER TABLE canon.collection ADD CONSTRAINT collection_tenant_parent_fkey
  FOREIGN KEY (tenant_id, parent_collection_id)
  REFERENCES canon.collection(tenant_id, collection_id);
ALTER TABLE canon.collection_membership ADD CONSTRAINT collection_membership_tenant_collection_fkey
  FOREIGN KEY (tenant_id, collection_id)
  REFERENCES canon.collection(tenant_id, collection_id);
`,
};

export const clientApprovalFoundation: Migration = {
  id: '044_client_approval',
  // Move 98 (2026-09-09). The connect ceremony asked a person to approve the
  // client on every connection, including the dashboard, which is this
  // service's own front. One approval per principal, client, and redirect
  // uri is kept here, so a later ceremony for the same three values needs no
  // page. The key leads with the tenant, as migration 043 requires of every
  // named key.
  //
  // A dynamically registered client still needs its first approval: this
  // service holds one static credential at the sign-in provider while
  // clients register themselves, which is the confused-deputy shape, and an
  // approval is the only thing that separates a stranger's client from the
  // person's own.
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('oauth_client_approved'), ('oauth_client_approval_revoked')
ON CONFLICT DO NOTHING;
CREATE TABLE canon.oauth_client_approval (
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  principal_id text NOT NULL CHECK (principal_id <> ''),
  client_id text NOT NULL REFERENCES canon.oauth_client(client_id),
  redirect_uri text NOT NULL CHECK (redirect_uri <> ''),
  approved_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  PRIMARY KEY (tenant_id, principal_id, client_id, redirect_uri)
);
`,
};

export const embeddingCacheBedrock: Migration = {
  id: '045_embedding_cache_bedrock',
  // Move 105 (2026-09-10). The query embedding cache admitted only the two
  // local providers, so the hosted path could not cache a Bedrock query
  // embedding and hosted search stayed lexical. The check now names the
  // third provider the catalog already accepts.
  up: `
ALTER TABLE derived.query_embedding_cache DROP CONSTRAINT query_embedding_cache_provider_id_check;
ALTER TABLE derived.query_embedding_cache
  ADD CONSTRAINT query_embedding_cache_provider_id_check CHECK (provider_id IN ('ollama', 'lmstudio', 'bedrock'));
`,
};

export const memoryDeletionFoundation: Migration = {
  id: '046_memory_deletion',
  // Move 138 (2026-09-13). Deletion existed in the repository and was called
  // by nothing: deleteArtifact already appends object_deleted, sets the
  // artifact's deleted_seq, and writes a deletion record. Two things were
  // missing to make it a product feature a person can be promised.
  //
  // A recovery window, so a deletion is undoable for a stated time: the
  // deletion record now says when its content may be erased. And the two
  // events that close the cycle — a restore, and an erasure. Erasure removes
  // what the ledger points at, never the ledger: the event chain and the
  // artifact row survive, so the record that something existed and was erased
  // is still there to read.
  up: `
INSERT INTO canon.event_type(type) VALUES ('object_restored'), ('object_erased')
ON CONFLICT DO NOTHING;

ALTER TABLE canon.deletion_record ADD COLUMN retain_until timestamptz;
ALTER TABLE canon.deletion_record ADD COLUMN erased_seq bigint REFERENCES canon.event(seq);
-- A deletion ends one of two ways, and the record says which. Without this a
-- restored memory keeps an open record, and the purge erases it the moment the
-- original window passes: the worst failure this move could ship.
ALTER TABLE canon.deletion_record ADD COLUMN restored_seq bigint REFERENCES canon.event(seq);

-- The purge reads this every day and finds nothing almost every time.
CREATE INDEX deletion_record_retain_until_idx
  ON canon.deletion_record(retain_until) WHERE erased_seq IS NULL AND restored_seq IS NULL;
`,
};

export const memoryDeletionState: Migration = {
  id: '047_memory_deletion_state',
  // Move 138, found by a test. `one_active_memory_key` is a unique index over
  // (tenant, creator, memory_key) where the state is active. A tombstone on
  // the artifact does not touch that index, so a deleted memory went on
  // holding its key: the key could never be written again, and the store said
  // "that key is taken" about a record nobody could read.
  //
  // So a deletion ends the memory's lifecycle as well as the artifact's. The
  // artifact's `deleted_seq` stays the authoritative tombstone — it is what
  // the authorization predicate reads — and this is that fact projected into
  // the state the memory tables already speak. The prior state is kept on the
  // deletion record because a restore must put back what was there: a deleted
  // revision of a corrected memory returns as `superseded`, not as `active`,
  // which would resurrect it as the current statement under its key.
  up: `
ALTER TABLE canon.memory_record DROP CONSTRAINT memory_record_state_check;
ALTER TABLE canon.memory_record ADD CONSTRAINT memory_record_state_check CHECK (state IN (
  'proposed', 'active', 'rejected', 'superseded', 'contradicted', 'stale', 'deleted'
));
ALTER TABLE canon.memory_state_history DROP CONSTRAINT memory_state_history_state_check;
ALTER TABLE canon.memory_state_history ADD CONSTRAINT memory_state_history_state_check CHECK (state IN (
  'proposed', 'active', 'rejected', 'superseded', 'contradicted', 'stale', 'deleted'
));

ALTER TABLE canon.deletion_record ADD COLUMN prior_memory_state text;

-- The daily erasure has to find work across every tenant, and every canonical
-- table above forces row-level security: a sweep bound to one tenant cannot
-- see that another tenant has a window closing today, and a sweep that could
-- see it would be a hole in the isolation the whole store rests on.
--
-- So this table, and only this table, sits outside the policy. It carries what
-- the schedule needs and nothing else: which tenant, which artifact, and when.
-- No title, no key, no text. The sweep reads it to learn which tenants have
-- work, then binds a runtime per tenant and does the work under that tenant's
-- own policy, where every read and write is checked as usual.
--
-- A row lives exactly as long as the deletion is pending: the restore removes
-- it, and so does the erasure.
CREATE TABLE canon.erasure_schedule (
  artifact_id text PRIMARY KEY REFERENCES canon.artifact(artifact_id),
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  retain_until timestamptz NOT NULL
);
CREATE INDEX erasure_schedule_due_idx ON canon.erasure_schedule(retain_until);
`,
};

export const termsAcceptanceFoundation: Migration = {
  id: '048_terms_acceptance',
  // Move 147 (2026-09-13). Before the product opens to anyone but its owner,
  // a person is told what it does with what they write and says yes to it.
  //
  // The row is (tenant, principal, revision) and nothing else: which terms,
  // who, and when. A new revision is a new row, so the record of what someone
  // accepted at the time survives a rewrite of the terms — which is the whole
  // point of keeping it rather than a boolean.
  //
  // It carries no row-level security, and sits beside the client approvals for
  // the same reason they do: acceptance is checked while a session is being
  // established, when the tenant runtime is not yet the one the session ends
  // in. The key still leads with the tenant, as migration 043 requires.
  up: `
INSERT INTO canon.event_type(type) VALUES ('terms_accepted') ON CONFLICT DO NOTHING;
CREATE TABLE canon.terms_acceptance (
  tenant_id text NOT NULL CHECK (tenant_id <> ''),
  principal_id text NOT NULL CHECK (principal_id <> ''),
  revision text NOT NULL CHECK (revision <> ''),
  accepted_at timestamptz NOT NULL,
  created_seq bigint NOT NULL REFERENCES canon.event(seq),
  PRIMARY KEY (tenant_id, principal_id, revision)
);
`,
};

export const skillPartFoundation: Migration = {
  id: '049_skill_parts',
  // Moves 187 and 188 (2026-09-23). A skill version is a bundle: the body
  // artifact, plus one row for each file beside it, with its path inside the
  // bundle, its class, and its hash. The bytes live in the content-addressed
  // blob store, so a part that did not change between versions is one blob.
  // An executable part is stored as bytes and named as code; nothing runs it.
  // Append-only, like the version it belongs to.
  up: `
CREATE TABLE canon.skill_part (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  skill_version_id text NOT NULL REFERENCES canon.skill_version(skill_version_id),
  path text NOT NULL CHECK (char_length(path) <= 500 AND path ~ '^(references|scripts|assets)/[A-Za-z0-9][A-Za-z0-9._/-]*$' AND path !~ '(^|/)\\.\\.(/|$)'),
  part_class text NOT NULL CHECK (part_class IN ('reference', 'executable', 'asset')),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  byte_length integer NOT NULL CHECK (byte_length BETWEEN 0 AND 1048576),
  PRIMARY KEY (tenant_id, skill_version_id, path)
);
CREATE TRIGGER skill_part_append_only
BEFORE UPDATE OR DELETE OR TRUNCATE ON canon.skill_part
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
ALTER TABLE canon.skill_part ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.skill_part FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.skill_part FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const sourceAudienceFoundation: Migration = {
  id: '050_source_audience',
  // Move 198 (2026-09-23). The audience of one import: the access segments
  // that read a captured artifact which has no segments of its own. Before
  // this, such an artifact was scoped to its own connection, which no member
  // grant names. The current audience is the rows with no replaced_seq; a
  // change replaces them under one event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('source_audience_changed') ON CONFLICT DO NOTHING;
CREATE TABLE canon.source_audience (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  connection_id text NOT NULL REFERENCES canon.source_connection(connection_id),
  segment_id text NOT NULL CHECK (segment_id ~ '^seg_[0-9a-f]{24}$'),
  assigned_seq bigint NOT NULL REFERENCES canon.event(seq),
  replaced_seq bigint REFERENCES canon.event(seq),
  PRIMARY KEY (tenant_id, connection_id, segment_id, assigned_seq)
);
CREATE INDEX source_audience_current ON canon.source_audience(connection_id) WHERE replaced_seq IS NULL;
ALTER TABLE canon.source_audience ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.source_audience FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.source_audience FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const modelCallMeterFoundation: Migration = {
  id: '051_model_call_meter',
  // Owner decision (2026-09-23): the plan counts every read that used a
  // model, one event per such MCP call, and stops at the limit. The partial
  // index serves the one query that runs before each such call: how many
  // this tenant has made this month.
  up: `
INSERT INTO canon.event_type(type) VALUES ('model_call_metered') ON CONFLICT DO NOTHING;
CREATE INDEX event_model_call_time ON canon.event(tenant_id, recorded_at) WHERE type = 'model_call_metered';
`,
};

export const vaultSynchronizedEvent: Migration = {
  id: '052_vault_synchronized',
  // Move 192 (2026-09-25). One event when a person's vault import finishes,
  // with its counts only: no path and no text of a note.
  up: `
INSERT INTO canon.event_type(type) VALUES ('vault_synchronized') ON CONFLICT DO NOTHING;
`,
};

export const graphVisitedEvent: Migration = {
  id: '053_graph_visited',
  // Graph v1 (Moves 218 and 220, 2026-09-27). One event records that one
  // person opened the team map on one UTC day. The outcome read counts these
  // events. The unique index keeps one event for each tenant, person, and
  // day, so a second visit on the same day, or two requests at once, never
  // counts twice.
  up: `
INSERT INTO canon.event_type(type) VALUES ('graph_visited') ON CONFLICT DO NOTHING;
CREATE UNIQUE INDEX event_graph_visit_day ON canon.event(tenant_id, actor_principal, (payload->>'day'))
  WHERE type = 'graph_visited';
`,
};

export const graphTopicListFoundation: Migration = {
  id: '054_graph_topic_list',
  // Graph v1, the topic list (owner, 2026-09-29). The topics that an admin
  // saves for the topic map, one list for each tenant. No current row is the
  // default list. A save replaces the current rows under one event, so the
  // rows of a prior list stay with the event that replaced them. The bounds
  // of the text are the ones of src/knowledge/graph-topic-list.ts. No label
  // is stored on an element. A Graph v1 miss drops this table with a later
  // forward-only migration.
  up: `
INSERT INTO canon.event_type(type) VALUES ('graph_topics_set') ON CONFLICT DO NOTHING;
CREATE TABLE canon.graph_topic (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  topic_id text NOT NULL CHECK (topic_id ~ '^top_[0-9a-f]{24}$'),
  position smallint NOT NULL CHECK (position >= 0),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  description text NOT NULL CHECK (char_length(description) <= 160),
  assigned_seq bigint NOT NULL REFERENCES canon.event(seq),
  replaced_seq bigint REFERENCES canon.event(seq),
  PRIMARY KEY (tenant_id, topic_id, assigned_seq),
  CHECK (replaced_seq IS NULL OR replaced_seq > assigned_seq)
);
CREATE UNIQUE INDEX graph_topic_current_id ON canon.graph_topic(tenant_id, topic_id) WHERE replaced_seq IS NULL;
CREATE UNIQUE INDEX graph_topic_current_position ON canon.graph_topic(tenant_id, position) WHERE replaced_seq IS NULL;
CREATE UNIQUE INDEX graph_topic_current_name ON canon.graph_topic(tenant_id, lower(name)) WHERE replaced_seq IS NULL;
ALTER TABLE canon.graph_topic ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.graph_topic FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.graph_topic FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const mcpSessionOpenedEvent: Migration = {
  id: '055_mcp_session_opened',
  // The Mana plugin, slice C1 (owner, 2026-09-30). One bookkeeping event
  // records that one grant opened an MCP session: its principal and its
  // acting agent are the actor, and the payload names the grant only. No
  // content. The gate records at most one for a grant in 10 minutes, and the
  // capture rate reads the events of one principal in a window. The partial
  // index serves both reads.
  up: `
INSERT INTO canon.event_type(type) VALUES ('mcp_session_opened') ON CONFLICT DO NOTHING;
CREATE INDEX event_mcp_session_opened ON canon.event(tenant_id, actor_principal, actor_agent, recorded_at)
  WHERE type = 'mcp_session_opened';
`,
};

export const inactiveGenerationPrune: Migration = {
  id: '056_prune_inactive_generations',
  // Slice S1 (2026-10-02). Each rebuild kept every earlier search and context
  // generation, a full copy of the tenant's projection for each write, and
  // nothing deleted one. The context rebuild now deletes them. This
  // migration deletes those already stored, with no grace and for every
  // tenant the session can see: it keeps each active generation,
  // each search generation an active context generation names, and each
  // young search generation that no context generation names, which can be
  // the build of a rebuild in progress. The rows are derived, so canonical
  // data can build every one of them again.
  //
  // The column retired_at records when a generation stops being active. The
  // runtime prune keeps a retired generation for a grace after that time,
  // because a request that read the generation before can still use it. The
  // generations this migration deletes retired before the deploy: the deploy
  // updates the function first, and the new function refuses to open the
  // store until this migration commits.
  //
  // The new index serves the foreign key from an alias to its node: without
  // it, each deleted node reads every alias of its generation, which is
  // quadratic (1.5 s for one generation of 4,000 elements, 42 ms with it).
  // The locks come first, in the order a context rebuild takes them: context
  // generations, search generations, then search documents. A request of the
  // earlier function that is still in flight waits for the commit.
  up: `
ALTER TABLE derived.context_generation ADD COLUMN retired_at timestamptz;
ALTER TABLE derived.projection_generation ADD COLUMN retired_at timestamptz;
LOCK TABLE derived.search_document IN SHARE ROW EXCLUSIVE MODE;
CREATE INDEX context_alias_node ON derived.context_alias(generation_id, node_id);
WITH search AS (
  SELECT search.generation_id FROM derived.projection_generation search
   WHERE NOT search.active
     AND NOT EXISTS (
       SELECT 1 FROM derived.context_generation context
        WHERE context.active AND context.search_generation_id = search.generation_id)
     AND (search.created_at < now() - interval '15 minutes' OR EXISTS (
       SELECT 1 FROM derived.context_generation context
        WHERE NOT context.active AND context.search_generation_id = search.generation_id))
   FOR UPDATE OF search SKIP LOCKED
), retired AS (
  SELECT generation_id FROM derived.context_generation WHERE NOT active
), documents AS (
  DELETE FROM derived.search_document document USING search WHERE document.generation_id = search.generation_id
), aliases AS (
  DELETE FROM derived.context_alias alias USING retired WHERE alias.generation_id = retired.generation_id
), nodes AS (
  DELETE FROM derived.context_node node USING retired WHERE node.generation_id = retired.generation_id
), contexts AS (
  DELETE FROM derived.context_generation context USING retired WHERE context.generation_id = retired.generation_id
), packs AS (
  DELETE FROM derived.standing_context_pack pack
   WHERE NOT EXISTS (
     SELECT 1 FROM derived.projection_generation generation
      WHERE generation.active AND generation.generation_id = pack.generation_id)
)
DELETE FROM derived.projection_generation generation USING search WHERE generation.generation_id = search.generation_id;
`,
};

export const searchDocumentArtifactIndex: Migration = {
  id: '057_search_document_artifact',
  // Slice S3 (2026-10-02). The candidate query of each search joins a search
  // document to its artifact. No index led with artifact_id, so after an
  // ANALYZE the planner read the whole generation again for each artifact:
  // 4,002,000 rows for 2,001 elements, 1,974 ms on the PGlite bench. With
  // this index the join reads one entry for each artifact, 88 ms. The
  // generation is the second key, so a lookup of one artifact in one
  // generation is one exact index condition, and a delete of the copies of
  // one artifact uses the first key. The rows are derived. CREATE INDEX
  // holds a SHARE lock: a search continues, and a rebuild waits until the
  // build of the index ends.
  up: `
CREATE INDEX search_document_artifact ON derived.search_document(artifact_id, generation_id);
`,
};

export const closureIndexes: Migration = {
  id: '058_closure_indexes',
  // Slice W2 of design W (2026-10-03). A write will replace only the
  // projected rows that its events can change. From the touched artifacts it
  // finds the memories that cite one, the revisions of a touched project
  // record, the collection leaves of each artifact, and the family component
  // over the provenance edges. No index served these four lookups, so each
  // one read its whole table. On a PGlite store of 20,000 elements after an
  // ANALYZE, the closure statement takes 0.56 ms in place of 3.0 ms, the
  // family component 0.26 ms in place of 15.9 ms, and the prototype delta
  // 5.6 ms in place of 23.5 ms. With no statistics, the closure statement
  // and the provenance read still use the new indexes, but the family
  // component does not use the edge index, so the delta stays at 20.5 ms.
  // Hosted Postgres gathers statistics by autovacuum; PGlite has no
  // autovacuum. The edge index also serves the
  // provenance read of each search result, which reads the edges by target:
  // 0.14 ms in place of 12.0 ms for one result.
  //
  // Canonical tables, no row written, no data changed. CREATE INDEX holds a
  // SHARE lock on its table until the commit, so a write to one of the four
  // tables waits until the builds end. The edge index comes first: each
  // capture writes an edge before it writes one of the three other tables,
  // so a capture in flight holds the first lock that this migration needs,
  // the migration waits, and no deadlock forms.
  up: `
CREATE INDEX provenance_edge_target ON canon.provenance_edge(to_kind, to_id);
CREATE INDEX memory_record_source ON canon.memory_record(source_artifact_id);
CREATE INDEX project_record_revision_artifact ON canon.project_record_revision(artifact_id);
CREATE INDEX collection_membership_artifact ON canon.collection_membership(artifact_id);
`,
};

export const tenantRateWindow: Migration = {
  id: '059_tenant_rate_window',
  // Slice L1 of design L (2026-10-04). The rate gate counted the calls of a
  // tenant in the memory of each function container, so a tenant made the
  // bound once for each warm container (S4: 360 calls against a bound of
  // 300). One row for each tenant and minute now holds the count that every
  // container shares (src/mcp/tenant-rate-count.ts).
  //
  // The row is operational state, not knowledge: no event records it, and an
  // empty table is a valid state. UNLOGGED writes no WAL record and flushes
  // nothing at commit; a crash or a failover empties the table, which
  // restarts at most one window at 0. The fill factor leaves room on each
  // page, so the update of the one hot row of a tenant stays a HOT update.
  // The table carries the standard tenant column, default and policy of
  // migration 043, so a session of one tenant reads and changes only its own
  // count.
  up: `
CREATE UNLOGGED TABLE derived.tenant_rate_window (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  window_start timestamptz NOT NULL,
  call_count integer NOT NULL CHECK (call_count > 0),
  PRIMARY KEY (tenant_id, window_start)
) WITH (fillfactor = 50);
ALTER TABLE derived.tenant_rate_window ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.tenant_rate_window FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.tenant_rate_window FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const tokenRateWindow: Migration = {
  id: '060_token_rate_window',
  // Slice L2 of design L (2026-10-04). Migration 059 shares the tenant count
  // across containers, and the per-token count stayed in the memory of each
  // container. One token spread over several warm containers then passed
  // its bound in each of them and could take the whole shared tenant bound,
  // so every other token of the tenant got 429. One row for each token and
  // minute now holds the token count that every container shares; the gate
  // counts the token row and then the tenant row in one statement
  // (src/mcp/tenant-rate-count.ts).
  //
  // The same terms as 059: operational state, no event, UNLOGGED, the fill
  // factor for HOT updates, and the standard tenant column, default and
  // policy. The key is a hash of the token that no other table holds, never
  // the token or its lookup hash.
  up: `
CREATE UNLOGGED TABLE derived.token_rate_window (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  token_key text NOT NULL CHECK (token_key ~ '^[0-9a-f]{64}$'),
  window_start timestamptz NOT NULL,
  call_count integer NOT NULL CHECK (call_count > 0),
  PRIMARY KEY (tenant_id, token_key, window_start)
) WITH (fillfactor = 50);
ALTER TABLE derived.token_rate_window ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.token_rate_window FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.token_rate_window FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const projectionFullCheck: Migration = {
  id: '061_projection_full_check',
  // Slice W8 of design W (2026-10-04). The hourly run validates the whole
  // search projection of a tenant about once a day. It chose the tenants by
  // an hour of the day that the tenant id gave, so a tenant that one run did
  // not reach in time waited until the same hour of the next day. The time
  // of a clean full check is now kept on the generation that it validated;
  // with the build time of the generation, which a full rebuild validates
  // whole, it says when the tenant is due again (src/search/projection-drift.ts).
  //
  // Derived state: a full rebuild makes a generation with no time, and its
  // build time stands for it. No event records it, and no row is written.
  // ADD COLUMN with no default changes the catalog only and rewrites no row.
  up: `
ALTER TABLE derived.projection_generation ADD COLUMN full_checked_at timestamptz;
`,
};

export const documentLinkFoundation: Migration = {
  id: '062_document_link',
  // Slice LK3a of the links plan (Move 217, 2026-10-04). The derived link
  // index: the links that the parser reads from the text of each document
  // (src/knowledge/link-parse.ts). A state row records that the parser read
  // one artifact at one parser version, how many links it found, and, for a
  // vault note, the note's own name. A link row holds one raw target and its
  // name, never a resolved target: a link resolves at read time inside the
  // reader's authorized set, so a stored target would let a reader learn of
  // a note that the reader cannot read. No column holds a principal, a
  // segment, an audience or a label. The bounds are the parser's
  // (LINK_LIMIT, RAW_TARGET_MAXIMUM and TAIL_MAXIMUM), so every row that it
  // gives fits.
  //
  // The rows are derived: a rebuild makes all of them again from canonical
  // text (slice LK3b). No writer exists yet, and this migration writes no
  // row and no event. Erasure deletes the rows of an erased artifact in its
  // own transaction (src/storage/repository.ts), because a raw target is
  // text of the note. Both tables carry the standard tenant column, default
  // and policy of migration 054.
  //
  // The index on canon.local_source_inventory holds no data. It serves the
  // read of a vault note's path by its artifact (slice LK5a) and the delete
  // of an erasure, which read the whole table before. CREATE INDEX holds a
  // SHARE lock on the inventory until the commit, so a synchronization waits
  // until the build ends.
  up: `
CREATE TABLE derived.document_link_state (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  artifact_id text NOT NULL,
  connection_id text NOT NULL,
  parser_version text NOT NULL,
  self_tail text CHECK (char_length(self_tail) BETWEEN 1 AND 255),
  links smallint NOT NULL CHECK (links BETWEEN 0 AND 500),
  PRIMARY KEY (tenant_id, artifact_id)
);
CREATE INDEX document_link_state_name ON derived.document_link_state(tenant_id, connection_id, self_tail)
  WHERE self_tail IS NOT NULL;
CREATE TABLE derived.document_link (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  artifact_id text NOT NULL,
  connection_id text NOT NULL,
  ordinal smallint NOT NULL CHECK (ordinal BETWEEN 0 AND 499),
  link_kind text NOT NULL CHECK (link_kind IN ('markdown', 'wikilink', 'key')),
  raw_target text NOT NULL CHECK (char_length(raw_target) BETWEEN 1 AND 1000),
  target_tail text NOT NULL CHECK (char_length(target_tail) BETWEEN 1 AND 255),
  PRIMARY KEY (tenant_id, artifact_id, ordinal)
);
CREATE INDEX document_link_tail ON derived.document_link(tenant_id, target_tail, connection_id);
ALTER TABLE derived.document_link_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.document_link_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.document_link_state FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
ALTER TABLE derived.document_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.document_link FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.document_link FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
CREATE INDEX local_inventory_artifact ON canon.local_source_inventory(artifact_id);
`,
};

export const linkKeyIndexes: Migration = {
  id: '063_link_key_indexes',
  // Slice LK5a of the links plan (Moves 217 and 248, 2026-10-05). The links
  // read of one item finds the memories, records and skills that a key link
  // names by the tenant and the key, and the skill of an artifact by its id.
  // No index served the memory key in every state (one_active_memory_key
  // holds active memories only, after the creator) or a skill by its tenant
  // or its artifact, so each read of a memory, a record or a skill read the
  // whole memory and skill tables of every tenant. Row-level security only
  // filters such a scan; it does not shrink it. The tenant also leads the
  // skill key index, so the check for a later version of a skill reads its
  // own tenant's versions only. The indexes hold no data. CREATE INDEX holds
  // a SHARE lock on each table until the commit, so a skill or a memory
  // write waits until the builds end; no writer writes both tables in one
  // transaction, so no deadlock forms.
  up: `
CREATE INDEX skill_version_tenant_key ON canon.skill_version(tenant_id, skill_key, created_seq);
CREATE INDEX skill_version_artifact ON canon.skill_version(artifact_id);
CREATE INDEX memory_record_tenant_key ON canon.memory_record(tenant_id, memory_key) WHERE memory_key IS NOT NULL;
`,
};

export const linkEventsFoundation: Migration = {
  id: '064_link_events',
  // Slice LK7a of the links plan (Move 248, 2026-10-05). Two bookkeeping
  // events: `link_shown`, one person opened a Library item that showed a
  // resolved link or a backlink, and `link_followed`, one person opened a
  // Library item through a link or a backlink. Each payload is the UTC day
  // only, and the person is the actor. The keep gate G2 counts the distinct
  // days of each person. One unique index for each type keeps one event for
  // each tenant, person and day, so a second view on the same day, or two
  // requests at once, never counts twice. The indexes hold no content.
  // CREATE INDEX holds a SHARE lock on canon.event until the commit, so an
  // append waits until the two builds end. Each build reads the whole table,
  // and no stored row has a new type.
  up: `
INSERT INTO canon.event_type(type) VALUES ('link_shown'), ('link_followed') ON CONFLICT DO NOTHING;
CREATE UNIQUE INDEX event_link_shown_day ON canon.event(tenant_id, actor_principal, (payload->>'day'))
  WHERE type = 'link_shown';
CREATE UNIQUE INDEX event_link_followed_day ON canon.event(tenant_id, actor_principal, (payload->>'day'))
  WHERE type = 'link_followed';
`,
};

export const ledgerCheckFoundation: Migration = {
  id: '065_ledger_check',
  // Slice LC2 of design LC (2026-10-05). The bounded ledger check reads one
  // tenant's events by range, and the store must refuse each change of a
  // stored event that it can refuse.
  //
  // - event_tenant_seq serves the head read of each append and the range
  //   reads of one tenant. Without it, such a read walks the primary key
  //   and filters out every other tenant's events.
  // - ENABLE ALWAYS: session_replication_role = replica no longer skips the
  //   append-only trigger.
  // - event_append_only_row: the apply process of a logical replication
  //   subscription fires row triggers only, so a statement trigger alone let
  //   a replicated UPDATE or DELETE through (measured on Postgres 16).
  // - canon.ledger_hold: a tenant whose chain a check doubts. No writer yet:
  //   slice LC5 places a hold and slice LC6 releases it. A hold row is kept:
  //   only its release may change it, once, and no row is deleted.
  // - mana_ledger: the read-only role of the ledger function (slice LC4).
  //   It reads each tenant under row-level security and gets no login here;
  //   slice LC4 gives it one. A role of that name made before is kept only
  //   when it holds read rights alone: no role attribute beyond a login, no
  //   membership of a role (rds_superuser, pg_write_all_data, the
  //   application role), no owned object, and no grant beyond a read in this
  //   database. An admin can still grant it more after the migration; the
  //   check is a guard at the apply, not a lasting one.
  //
  // Not here, by the owner's decision of 2026-10-04: the insert trigger
  // that refuses an event that does not link to its tenant's head, and the
  // two unique indexes that refuse a fork. The owner applies them after the
  // census of slice LC0 (src/storage/ledger-guard.ts). The deploy revokes
  // UPDATE, DELETE and TRUNCATE on canon.event from the application role
  // (src/storage/application-role.ts).
  //
  // The migration writes no row of canon.event. The index build reads the
  // whole table and holds a SHARE lock on it, so every append waits until
  // the build ends.
  up: `
CREATE INDEX event_tenant_seq ON canon.event(tenant_id, seq);
ALTER TABLE canon.event ENABLE ALWAYS TRIGGER event_append_only;
CREATE TRIGGER event_append_only_row
BEFORE UPDATE OR DELETE ON canon.event
FOR EACH ROW EXECUTE FUNCTION canon.reject_event_mutation();
ALTER TABLE canon.event ENABLE ALWAYS TRIGGER event_append_only_row;
INSERT INTO canon.event_type(type) VALUES ('ledger_hold_placed'), ('ledger_hold_released') ON CONFLICT DO NOTHING;
CREATE TABLE canon.ledger_hold (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  placed_seq bigint NOT NULL REFERENCES canon.event(seq),
  kind text NOT NULL CHECK (kind IN ('order', 'hash', 'link', 'witness', 'witness-missing', 'checkpoint')),
  found_at timestamptz NOT NULL,
  released_seq bigint REFERENCES canon.event(seq),
  PRIMARY KEY (tenant_id, placed_seq),
  CHECK (released_seq > placed_seq)
);
ALTER TABLE canon.ledger_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.ledger_hold FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.ledger_hold FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
CREATE FUNCTION canon.keep_ledger_hold() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.released_seq IS NULL AND NEW.released_seq IS NOT NULL
    AND NEW.tenant_id = OLD.tenant_id AND NEW.placed_seq = OLD.placed_seq
    AND NEW.kind = OLD.kind AND NEW.found_at = OLD.found_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'A ledger hold is kept: only its release may change it, once.';
END;
$$;
CREATE TRIGGER ledger_hold_kept
BEFORE UPDATE OR DELETE ON canon.ledger_hold
FOR EACH ROW EXECUTE FUNCTION canon.keep_ledger_hold();
ALTER TABLE canon.ledger_hold ENABLE ALWAYS TRIGGER ledger_hold_kept;
DO $$
DECLARE
  ledger_role oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'mana_ledger');
BEGIN
  IF ledger_role IS NULL THEN
    CREATE ROLE mana_ledger NOLOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION NOCREATEROLE NOCREATEDB;
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE oid = ledger_role
      AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreaterole OR rolcreatedb))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = ledger_role)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relowner = ledger_role)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspowner = ledger_role)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE proowner = ledger_role)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_class relation, pg_catalog.aclexplode(relation.relacl) acl
      WHERE acl.grantee = ledger_role AND acl.privilege_type <> 'SELECT')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute attribute, pg_catalog.aclexplode(attribute.attacl) acl
      WHERE acl.grantee = ledger_role AND acl.privilege_type <> 'SELECT')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace namespace, pg_catalog.aclexplode(namespace.nspacl) acl
      WHERE acl.grantee = ledger_role AND acl.privilege_type <> 'USAGE')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_database base, pg_catalog.aclexplode(base.datacl) acl
      WHERE base.datname = pg_catalog.current_database() AND acl.grantee = ledger_role
        AND acl.privilege_type NOT IN ('CONNECT', 'TEMPORARY'))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl defaults, pg_catalog.aclexplode(defaults.defaclacl) acl
      WHERE acl.grantee = ledger_role AND acl.privilege_type NOT IN ('SELECT', 'USAGE', 'EXECUTE')) THEN
    RAISE EXCEPTION 'The role mana_ledger exists with more than read rights.';
  END IF;
END $$;
GRANT USAGE ON SCHEMA canon TO mana_ledger;
GRANT SELECT ON canon.event, canon.ledger_hold TO mana_ledger;
GRANT SELECT (tenant_id) ON canon.oauth_subject_binding, canon.mcp_token TO mana_ledger;
`,
};

export const ledgerEveryTenant: Migration = {
  id: '066_ledger_every_tenant',
  // Design LC, the owner's request of 2026-10-05: the witness covers every
  // tenant that holds events. The census of dev listed seven tenants with
  // events and no token or sign-in binding. Their events stay: canon.event
  // is append-only, and a delete of its rows is the tampering that the
  // design detects. The ledger function found its tenants in the token and
  // binding tables only, because mana_ledger reads canon.event under
  // row-level security, one bound tenant at a time.
  //
  // canon.ledger_tenant_heads() gives each tenant id that canon.event holds
  // and the highest sequence of its events: no content, no hash, no other
  // column. It takes no argument.
  //
  // - SECURITY DEFINER: it reads as its owner, the migration role, which
  //   reads past the policy (a superuser locally; on RDS the master, which
  //   the census of 2026-10-05 saw read past it through rds_superuser).
  // - row_security = off: when the owner does not read past the policy, the
  //   call fails, so it never returns the caller's bound tenant alone. The
  //   ledger run then writes no record, and the stale alarm fires.
  // - BEGIN ATOMIC: the body is parsed once, here, and names its table, its
  //   operators and its function by object, so the search_path of a call
  //   cannot change what it reads. Each name is also qualified, and the
  //   search_path of the call is pinned to pg_catalog, then pg_temp.
  // - EXECUTE for mana_ledger alone: PUBLIC loses the default right, and the
  //   deploy grant of the application role names no function.
  //
  // A holder of mana_ledger learns each tenant id with events and its head
  // sequence. It could already read each tenant's events by binding that
  // id, and the witness records already hold each head under a hash of the
  // tenant id.
  //
  // The function walks the index event_tenant_seq one tenant at a time
  // (two short index reads for each tenant), not the whole table. The
  // migration writes no row of canon.event. The function's catalog row is
  // part of the tripwire (src/storage/ledger-reads.ts), so the migration
  // moves it once, before any genesis, and a later replace, owner, grant or
  // drop of the function moves it again. The census compares the row's
  // version with the one of this migration's own record.
  up: `
CREATE FUNCTION canon.ledger_tenant_heads()
RETURNS TABLE (tenant_id text, head bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
BEGIN ATOMIC
  WITH RECURSIVE listed(tenant_id) AS (
    (SELECT e.tenant_id FROM canon.event e ORDER BY e.tenant_id LIMIT 1)
    UNION ALL
    SELECT (SELECT e.tenant_id FROM canon.event e
             WHERE e.tenant_id OPERATOR(pg_catalog.>) l.tenant_id
             ORDER BY e.tenant_id LIMIT 1)
      FROM listed l
     WHERE l.tenant_id IS NOT NULL
  )
  SELECT l.tenant_id,
         (SELECT pg_catalog.max(e.seq) FROM canon.event e WHERE e.tenant_id OPERATOR(pg_catalog.=) l.tenant_id)
    FROM listed l
   WHERE l.tenant_id IS NOT NULL
   ORDER BY l.tenant_id;
END;
REVOKE ALL ON FUNCTION canon.ledger_tenant_heads() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION canon.ledger_tenant_heads() TO mana_ledger;
`,
};

export const agentCallDay: Migration = {
  id: '067_agent_call_day',
  // Agent usage, part 1 (issue #29, owner 2026-10-25). The owner must see,
  // day by day, that agents use Mana, and the rate windows of migrations 059
  // and 060 keep no call history. One row for each tenant, grant, tool and
  // UTC day holds the count of the tools/call requests that passed the grant
  // check of the gate (src/mcp/agent-call-count.ts).
  //
  // The row is operational telemetry, not knowledge: no event records it, it
  // is not rebuilt, and an empty table is a valid state. The table is logged,
  // so a crash keeps the history. The gate prunes the rows older than 180
  // days. The table carries the standard tenant column, default and policy
  // of migration 043. The tool is a public tool name or 'other', as the
  // request line of the gate names it, never an argument.
  up: `
CREATE TABLE derived.agent_call_day (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  grant_id text NOT NULL CHECK (grant_id <> ''),
  tool text NOT NULL CHECK (tool ~ '^(mana_[a-z_]{1,60}|other)$'),
  day date NOT NULL,
  call_count integer NOT NULL CHECK (call_count > 0),
  PRIMARY KEY (tenant_id, grant_id, tool, day)
) WITH (fillfactor = 50);
CREATE INDEX agent_call_day_tenant_day ON derived.agent_call_day(tenant_id, day);
ALTER TABLE derived.agent_call_day ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.agent_call_day FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.agent_call_day FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const roleEventMark: Migration = {
  id: '068_role_event_mark',
  // Issue #60. Svix does not keep event order, so a late role event of the
  // sign-in provider could undo a newer one. The binding keeps the provider
  // time (`data.updated_at`, epoch milliseconds) of the last role event that
  // had a final answer; an event at or before that time changes nothing.
  // The mark lives on the binding row, so a rebound keeps it. Each write of
  // the mark is one ledger event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('oauth_subject_binding_role_event') ON CONFLICT DO NOTHING;
ALTER TABLE canon.oauth_subject_binding ADD COLUMN role_event_at bigint CHECK (role_event_at > 0);
`,
};

export const oauthClientPrunedEvent: Migration = {
  id: '069_oauth_client_pruned',
  // Issue #42 (owner, 2026-10-28). Registration needs no credential and the
  // client cap counts every client, so the scheduled purge removes a client
  // that stayed unused for one day (src/mcp/oauth-client-prune.ts). One event
  // names the removed clients.
  up: `
INSERT INTO canon.event_type(type) VALUES ('oauth_client_pruned') ON CONFLICT DO NOTHING;
`,
};

export const memoryReviewKeepFoundation: Migration = {
  id: '070_memory_review_keep',
  // Move 230 (issue #162). A person keeps one review queue row: the memory
  // is right as it stands, so its signals are true negatives. The event
  // `memory_review_kept` records the decision with the artifact id and the
  // kept signals only. The append-only ledger keeps no text that a person
  // wrote (owner, 2026-10-06), so the reason lives in this mutable row, and
  // an erasure blanks it. The queue drops a row only while the artifact id
  // and its signal set match a keep, so a correction or a new signal brings
  // the row back. No memory row changes. The table carries the standard
  // tenant column, default and policy of migration 043.
  up: `
INSERT INTO canon.event_type(type) VALUES ('memory_review_kept') ON CONFLICT DO NOTHING;
CREATE TABLE canon.memory_review_keep (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  artifact_id text NOT NULL REFERENCES canon.memory_record(artifact_id),
  event_seq bigint NOT NULL REFERENCES canon.event(seq),
  signals text[] NOT NULL CHECK (cardinality(signals) > 0),
  reason text NOT NULL,
  PRIMARY KEY (tenant_id, artifact_id, event_seq)
);
ALTER TABLE canon.memory_review_keep ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.memory_review_keep FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.memory_review_keep FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const demoResetEvent: Migration = {
  id: '071_demo_reset',
  // Issue #176 (Demo and proof). The scheduled reset of the demo tenant
  // writes one event with the seed manifest hash and the counts of the
  // records that it tombstoned, corrected and created. The catalog checks
  // the payload shape (src/audit/event-ledger.ts).
  up: `
INSERT INTO canon.event_type(type) VALUES ('demo_reset') ON CONFLICT DO NOTHING;
`,
};

export const tenantClosureFoundation: Migration = {
  id: '072_tenant_closure',
  // Issue #585. The organization of a tenant was deleted in the sign-in
  // provider, so the tenant is closed: no token, refresh or sign-in serves it,
  // and its data stays restorable until `erase_after`. One row for each
  // tenant; `reopened_at` is set by the operator reopen. The table is the
  // pre-authentication class of migration 031: no row-level security, because
  // the token and sign-in checks read it before any tenant is known.
  up: `
INSERT INTO canon.event_type(type) VALUES ('tenant_closed') ON CONFLICT DO NOTHING;
CREATE TABLE canon.tenant_closure (
  tenant_id text PRIMARY KEY CHECK (tenant_id <> ''),
  closed_at timestamptz NOT NULL,
  erase_after timestamptz NOT NULL CHECK (erase_after > closed_at),
  reopened_at timestamptz,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
`,
};

export const oauthCodeFamily: Migration = {
  id: '073_oauth_code_family',
  // Issue #317. The consume of an authorization code records the refresh
  // family that its exchange mints. A replay of the code then revokes that
  // family (RFC 6749 section 4.1.2). A code consumed before this migration
  // has no family, so its replay revokes nothing.
  up: `
ALTER TABLE canon.oauth_code ADD COLUMN family_id text
  CHECK (family_id IS NULL OR family_id ~ '^orf_[0-9a-f]{32}$');
`,
};

export const oauthCodeReplayed: Migration = {
  id: '074_oauth_code_replayed',
  // Issue #422. replayed_at records the first replay of an authorization
  // code, so a replay revokes and writes the ledger once. The exchange
  // re-checks it after the mint, so a replay before the mint also revokes.
  up: `
ALTER TABLE canon.oauth_code ADD COLUMN replayed_at timestamptz;
`,
};

export const tenantMemoryKey: Migration = {
  id: '075_tenant_memory_key',
  // Issue #500. A memory key is one record for the tenant, but migration 034
  // keyed the index on (tenant, creator, key): two principals could each hold
  // an active record under one key. The block refuses a store that already
  // holds such a pair, so the owner decides which record stays; it names no
  // row content. Then the index becomes (tenant, key).
  up: `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM canon.memory_record
    WHERE memory_key IS NOT NULL AND state = 'active'
    GROUP BY tenant_id, memory_key HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'A tenant holds two active memory records under one memory key.';
  END IF;
END
$$;
DROP INDEX canon.one_active_memory_key;
CREATE UNIQUE INDEX one_active_memory_key
  ON canon.memory_record(tenant_id, memory_key)
  WHERE memory_key IS NOT NULL AND state = 'active';
`,
};

export const tenantJudgmentFoundation: Migration = {
  id: '076_tenant_judgment',
  // Issue #881, Plan A slice A1. One answer check switch per tenant: 'off' or
  // 'typesafe'. No row is off. Tenant-scoped like every knowledge table;
  // every change of mode is one ledger event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('tenant_judgment_set') ON CONFLICT DO NOTHING;
CREATE TABLE canon.tenant_judgment (
  tenant_id text PRIMARY KEY DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  mode text NOT NULL CHECK (mode IN ('off', 'typesafe')),
  recorded_at timestamptz NOT NULL,
  created_seq bigint NOT NULL REFERENCES canon.event(seq)
);
ALTER TABLE canon.tenant_judgment ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.tenant_judgment FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.tenant_judgment FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const memoryCreatorRecent: Migration = {
  id: '077_memory_creator_recent',
  // Issue #907, step 6. The duplicate check of a memory write reads the
  // writer's most recent active memories (DUPLICATE_CHECK_WINDOW), newest
  // first; this index serves that read without a scan of the writer's store.
  up: `
CREATE INDEX memory_record_creator_recent
  ON canon.memory_record(creator_principal, created_seq DESC)
  WHERE state = 'active';
`,
};

export const oauthRefreshSuccessor: Migration = {
  id: '078_oauth_refresh_successor',
  // Issue #224. parent_hash links a rotated refresh token to the token it
  // replaced. reaccepted_at records the one re-acceptance of a consumed token
  // whose successor was never used, after a lost response. A row from before
  // this migration has no parent, so its token is never re-accepted.
  up: `
ALTER TABLE canon.oauth_refresh_token
  ADD COLUMN parent_hash text CHECK (parent_hash IS NULL OR parent_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN reaccepted_at timestamptz;
CREATE INDEX oauth_refresh_token_parent ON canon.oauth_refresh_token(parent_hash)
  WHERE parent_hash IS NOT NULL;
`,
};

export const oauthRefreshReacceptEvents: Migration = {
  id: '079_oauth_refresh_reaccept_events',
  // Issue #224, review of #965. A re-acceptance of a consumed refresh token
  // and the undo of a failed one each append one ledger event in their own
  // transaction, so each change of reaccepted_at and of the successor is
  // recorded.
  up: `
INSERT INTO canon.event_type(type) VALUES
  ('oauth_refresh_reaccepted'), ('oauth_refresh_reaccept_undone')
ON CONFLICT DO NOTHING;
`,
};

export const embeddingCacheRemote: Migration = {
  id: '081_embedding_cache_remote',
  // Company edition step 2 (2026-12-19); 081 because open #1092 holds 080.
  // The operator's gateway is a fourth provider; its model column holds the
  // model at the gateway host and base path.
  up: `
ALTER TABLE derived.query_embedding_cache DROP CONSTRAINT query_embedding_cache_provider_id_check;
ALTER TABLE derived.query_embedding_cache
  ADD CONSTRAINT query_embedding_cache_provider_id_check CHECK (provider_id IN ('ollama', 'lmstudio', 'bedrock', 'remote'));
`,
};

export const skillPartOpenPaths: Migration = {
  id: '082_skill_part_open_paths',
  // Issue #1129. A skill part is any safe relative path, as in the Agent
  // Skills layout (templates/, examples/, root files, nested folders), and
  // holds at most 8 MiB. Every row of 049 satisfies the wider checks, so no
  // row and no version digest changes.
  up: `
ALTER TABLE canon.skill_part DROP CONSTRAINT skill_part_path_check;
ALTER TABLE canon.skill_part DROP CONSTRAINT skill_part_byte_length_check;
ALTER TABLE canon.skill_part ADD CONSTRAINT skill_part_path_check CHECK (
  char_length(path) <= 500 AND path ~ '^[A-Za-z0-9_][A-Za-z0-9._/-]*$'
  AND path !~ '(//|/\\.|/$)' AND path <> 'SKILL.md');
ALTER TABLE canon.skill_part ADD CONSTRAINT skill_part_byte_length_check CHECK (byte_length BETWEEN 0 AND 8388608);
`,
};

export const eventLookupIndexes: Migration = {
  id: '083_event_lookup_indexes',
  // Issue #1130, from the scale benchmark of 2026-12-19 (#907). Each write
  // counts the policy_epoch_advanced events, and the history of an artifact
  // reads its events by payload artifact_id or affected_artifact_ids. Both
  // read every event without these indexes (a projected 4 s history read at
  // 1M events). The migration writes no row of canon.event. The index build
  // reads the whole table and holds a SHARE lock on it, so every append
  // waits until the build ends.
  up: `
CREATE INDEX event_by_type ON canon.event(type);
CREATE INDEX event_artifact_id ON canon.event((payload->>'artifact_id'));
CREATE INDEX event_affected_artifacts ON canon.event USING gin ((payload->'affected_artifact_ids') jsonb_path_ops);
`,
};

export const modelContentSent: Migration = {
  id: '084_model_content_sent',
  // Company edition step 2 (2026-12-19): one ledger line per send of content
  // to the operator's remote model gateway, with no content in it. 084
  // because open #1131 holds 082 and open #1138 holds 083.
  up: `
INSERT INTO canon.event_type(type) VALUES ('model_content_sent') ON CONFLICT DO NOTHING;
`,
};

export const oauthSubjectScimId: Migration = {
  id: '085_oauth_subject_scim_id',
  // Issue #1162. The SCIM id of a person, the digest of the immutable claim
  // that the company sends as the SCIM userName, recorded at each OIDC
  // sign-in. A SCIM deprovisioning finds the binding by it. One live binding
  // of an issuer holds one id. Each later record of an id is one event.
  up: `
INSERT INTO canon.event_type(type) VALUES ('oauth_subject_binding_scim_id') ON CONFLICT DO NOTHING;
ALTER TABLE canon.oauth_subject_binding ADD COLUMN scim_id text CHECK (scim_id ~ '^scim-[0-9a-f]{32}$');
CREATE UNIQUE INDEX oauth_subject_binding_live_scim_id ON canon.oauth_subject_binding(issuer, scim_id)
  WHERE revoked_at IS NULL AND scim_id IS NOT NULL;
`,
};

export const scimRemovalTime: Migration = {
  id: '086_scim_removal_time',
  // Issue #1162. The time of the last SCIM removal of one person, also before
  // the person's first sign-in. A sign-in that started at or before it gives
  // no access, so a sign-in that is under way cannot outlive the removal.
  up: `
CREATE TABLE canon.scim_removal (
  issuer text NOT NULL CHECK (issuer <> ''),
  scim_id text NOT NULL CHECK (scim_id ~ '^scim-[0-9a-f]{32}$'),
  removed_at timestamptz NOT NULL,
  PRIMARY KEY (issuer, scim_id)
);
`,
};

export const personTeamFoundation: Migration = {
  id: '087_person_team',
  // Owner, 2026-12-22: a person holds teams, and each agent of theirs
  // inherits them. A row is one team of one person, with the agents that an
  // admin left out; the current rows are the ones with no ended_seq. The
  // migration writes no row and changes no grant: a team that a grant holds
  // already is read from the grant (src/authorization/person-teams.ts).
  up: `
INSERT INTO canon.event_type(type) VALUES ('access_team_given') ON CONFLICT DO NOTHING;
CREATE TABLE canon.person_team (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  principal_id text NOT NULL CHECK (principal_id <> ''),
  segment_id text NOT NULL CHECK (segment_id ~ '^seg_[0-9a-f]{24}$'),
  except_agents jsonb NOT NULL CHECK (jsonb_typeof(except_agents) = 'array'),
  given_seq bigint NOT NULL REFERENCES canon.event(seq),
  ended_seq bigint REFERENCES canon.event(seq),
  PRIMARY KEY (tenant_id, principal_id, segment_id, given_seq)
);
CREATE UNIQUE INDEX person_team_held ON canon.person_team(tenant_id, principal_id, segment_id) WHERE ended_seq IS NULL;
ALTER TABLE canon.person_team ENABLE ROW LEVEL SECURITY;
ALTER TABLE canon.person_team FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON canon.person_team FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const embeddingLanguage: Migration = {
  id: '088_embedding_language',
  // The language of the embedded text. Null for a row that no run has labelled yet and for a text
  // in neither language. No default, so the change rewrites no row. The check reads the table once
  // under its lock: 0.2 s for 50,000 rows. The number is lower than 089, which a hosted store
  // already holds; applyMigrations applies each missing id, so the order of arrival is free.
  up: `
ALTER TABLE derived.embedding_document ADD COLUMN language text CHECK (language IN ('en', 'fr'));
`,
};

export const exportJobFoundation: Migration = {
  id: '089_export_job',
  // Issue #908. An admin export ran in one request, which the function cuts at
  // 25 s and the platform at 6 MB. A row lets one call start the export and
  // short calls read it slice by slice, on any container. The archive bytes
  // live in the blob store; the row holds their hashes and the counts. It is
  // operational state, not knowledge: no event records it, it expires, and an
  // empty table is a valid state. A grant has one running export at most.
  up: `
CREATE TABLE derived.export_job (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  job_id text NOT NULL CHECK (job_id ~ '^exj_[0-9a-f]{32}$'),
  principal_id text NOT NULL CHECK (principal_id <> ''),
  grant_id text NOT NULL CHECK (grant_id <> ''),
  state text NOT NULL CHECK (state IN ('pending', 'ready', 'failed')),
  cursor text CHECK (cursor <> ''),
  slice_hashes text[] NOT NULL DEFAULT '{}' CHECK (array_to_string(slice_hashes, ',') ~ '^([0-9a-f]{64}(,[0-9a-f]{64})*)?$'),
  named_hashes text[] NOT NULL DEFAULT '{}' CHECK (array_to_string(named_hashes, ',') ~ '^([0-9a-f]{64}(,[0-9a-f]{64})*)?$'),
  items_read integer NOT NULL DEFAULT 0 CHECK (items_read >= 0),
  items_total integer NOT NULL CHECK (items_total >= 0),
  omitted integer NOT NULL DEFAULT 0 CHECK (omitted >= 0),
  lease_until timestamptz,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  PRIMARY KEY (tenant_id, job_id),
  CHECK (slice_hashes <@ named_hashes)
);
CREATE UNIQUE INDEX export_job_one_running ON derived.export_job(tenant_id, grant_id) WHERE state = 'pending';
ALTER TABLE derived.export_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.export_job FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.export_job FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const oauthUnusedClientPool: Migration = {
  id: '091_oauth_unused_client_pool',
  // Issue #1121. An unauthenticated party creates a client row, so a client
  // has no ledger sequence until a person first uses it, as a ceremony has
  // none (migration 032). A NULL created_seq is the unused pool. The indexes
  // serve the count and the oldest of the pool, and the foreign key checks of
  // a client delete. The migration changes no row.
  up: `
ALTER TABLE canon.oauth_client ALTER COLUMN created_seq DROP NOT NULL;
CREATE INDEX oauth_client_unused ON canon.oauth_client(registered_at) WHERE created_seq IS NULL;
CREATE INDEX oauth_ceremony_client ON canon.oauth_ceremony(client_id);
CREATE INDEX oauth_code_client ON canon.oauth_code(client_id);
CREATE INDEX oauth_refresh_token_client ON canon.oauth_refresh_token(client_id);
CREATE INDEX oauth_client_approval_client ON canon.oauth_client_approval(client_id);
`,
};

export const oauthCeremonyBound: Migration = {
  id: '092_oauth_ceremony_bound',
  // The rest of issue #1121. A sign-in start needs no credential and writes
  // one row, so each start removes a small batch of old ones. The indexes
  // serve the expired rows, and the count and the oldest of the pending ones.
  up: `
CREATE INDEX oauth_ceremony_expiry ON canon.oauth_ceremony(expires_at);
CREATE INDEX oauth_ceremony_pending ON canon.oauth_ceremony(expires_at) WHERE phase = 'pending';
`,
};

export const paymentGrace: Migration = {
  id: '093_payment_grace',
  // The late payment rule (owner, 2026-12-23). `unpaid_since` is the first
  // failed payment that no payment answered, `fact_at` the time of the newest
  // provider event of the item, and `attempt_*` its newest payment attempt.
  // Null in an old row: a row that is unpaid already gets no grace.
  up: `
ALTER TABLE canon.tenant_plan
  ADD COLUMN unpaid_since timestamptz,
  ADD COLUMN fact_at timestamptz,
  ADD COLUMN attempt_status text CHECK (attempt_status IN ('paid', 'failed')),
  ADD COLUMN attempt_at timestamptz;
`,
};

export const skillRevisionReason: Migration = {
  id: '094_skill_revision_reason',
  // Issue #1409. A revision of a reference asks for a reason and dropped it;
  // now its version keeps it, as an adaptation does. No row changes.
  up: `
ALTER TABLE canon.skill_version DROP CONSTRAINT skill_version_check1;
ALTER TABLE canon.skill_version ADD CONSTRAINT skill_version_adaptation_summary
  CHECK (role = 'reference' OR change_summary IS NOT NULL);
`,
};

const APPEND_ONLY_UNTIL_ERASE = [
  ['evidence_feedback_batch', 'evidence_feedback_batch_append_only'],
  ['evidence_feedback_item', 'evidence_feedback_item_append_only'],
  ['exposure_ledger', 'exposure_append_only'],
  ['retrieval_feedback', 'retrieval_feedback_append_only'],
  ['session_message', 'session_message_append_only'],
  ['skill_part', 'skill_part_append_only'],
  ['skill_version', 'skill_version_append_only'],
] as const;

export const planCanceled: Migration = {
  id: '095_plan_canceled',
  // A cancelled item keeps its plan to its period end and does not renew.
  up: `
ALTER TABLE canon.tenant_plan ADD COLUMN canceled boolean NOT NULL DEFAULT false;
`,
};

export const tenantErasure: Migration = {
  id: '096_tenant_erasure',
  // Issue #1471. The erase of a closed tenant, 30 days after its closing. The
  // closure row says when it started and ended, and which run holds it. A
  // tenant that is open again has no erase, a started erase never opens
  // again, and none starts before 30 days. The rows of seven append-only
  // tables can be deleted for a tenant whose erase started, and for no other
  // one. The ledger keeps its own rule.
  up: `
INSERT INTO canon.event_type(type)
  VALUES ('tenant_reopened'), ('tenant_erase_started'), ('tenant_erased') ON CONFLICT DO NOTHING;
ALTER TABLE canon.tenant_closure
  ADD COLUMN erase_started_at timestamptz,
  ADD COLUMN erase_lease_until timestamptz,
  ADD COLUMN erased_at timestamptz,
  ADD CONSTRAINT tenant_closure_open_not_erased CHECK (reopened_at IS NULL OR erase_started_at IS NULL),
  ADD CONSTRAINT tenant_closure_erase_order CHECK (erased_at IS NULL OR erase_started_at IS NOT NULL),
  ADD CONSTRAINT tenant_closure_erase_delay CHECK (erase_started_at IS NULL
    OR (erase_started_at >= erase_after AND erase_after >= closed_at + interval '720 hours'));
CREATE FUNCTION canon.reject_delete_before_erase() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM canon.tenant_closure closure
      WHERE closure.tenant_id = OLD.tenant_id AND closure.erase_started_at IS NOT NULL
        AND closure.erase_after <= clock_timestamp()) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'This table is append-only.';
END
$$;
${APPEND_ONLY_UNTIL_ERASE.map(([table, trigger]) => `DROP TRIGGER ${trigger} ON canon.${table};
CREATE TRIGGER ${trigger} BEFORE UPDATE OR TRUNCATE ON canon.${table}
FOR EACH STATEMENT EXECUTE FUNCTION canon.reject_event_mutation();
CREATE TRIGGER ${trigger}_row BEFORE DELETE ON canon.${table}
FOR EACH ROW EXECUTE FUNCTION canon.reject_delete_before_erase();
`).join('')}`,
};

export const professionalPurchaseEvent: Migration = {
  id: '097_professional_purchase',
  // Before the checkout of Small, an organization says that it buys for work
  // (src/account/professional-purchase.ts).
  up: `
INSERT INTO canon.event_type(type) VALUES ('professional_purchase_stated') ON CONFLICT DO NOTHING;
`,
};

export const readLog: Migration = {
  id: '098_read_log',
  // Who was given a record (owner, 2026-12-26). One row for each call that
  // gave out records (src/audit/read-log.ts). Operational data: no event
  // records it and it is not rebuilt. `missed` is the number of calls of one
  // process before this one that have no row.
  up: `
CREATE TABLE derived.read_log (
  tenant_id text NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '') CHECK (tenant_id <> ''),
  grant_id text NOT NULL CHECK (grant_id <> ''),
  tool text NOT NULL CHECK (tool ~ '^(mana|app)_[a-z_]{1,60}$'),
  at timestamptz NOT NULL,
  records bytea[] NOT NULL CHECK (cardinality(records) > 0),
  missed integer NOT NULL DEFAULT 0 CHECK (missed >= 0)
);
CREATE INDEX read_log_tenant_at ON derived.read_log(tenant_id, at);
ALTER TABLE derived.read_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE derived.read_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON derived.read_log FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`,
};

export const mcpTokenFirstUse: Migration = {
  id: '099_mcp_token_first_use',
  // Whether anybody ever presented an access token. A refresh whose answer was
  // lost leaves a pair that nobody uses (refreshDecision). A token from before
  // this column counts as used, because nobody wrote its use down.
  up: `
ALTER TABLE canon.mcp_token ADD COLUMN first_used_at timestamptz;
UPDATE canon.mcp_token SET first_used_at = issued_at;
`,
};

export const unaskedSavingEvent: Migration = {
  id: '100_unasked_saving',
  // An admin says whether agents store without being asked (src/account/unasked-saving.ts).
  up: `
INSERT INTO canon.event_type(type) VALUES ('unasked_saving_set') ON CONFLICT DO NOTHING;
`,
};

export const mcpTokenGrantIndex: Migration = {
  id: '101_mcp_token_grant',
  // Each memory of a batch asks whether the token of its grant still lives
  // (mintedGrantEnded, src/account/agent-tokens.ts), under the ledger lock.
  up: `
CREATE INDEX mcp_token_grant ON canon.mcp_token(grant_id);
`,
};

export const CANONICAL_MIGRATIONS: readonly Migration[] = [
  canonicalFoundation,
  derivedSearch,
  governanceFoundation,
  progressiveReadFoundation,
  rankedSearchFoundation,
  webSourceFoundation,
  embeddingSearchFoundation,
  progressiveSummaryFoundation,
  familySummaryFoundation,
  contextNamespaceFoundation,
  retrievalTraceFoundation,
  localKnowledgeFoundation,
  contextGenerationRepair,
  interestReviewFoundation,
  accessSegmentFoundation,
  explicitMemoryFoundation,
  memoryLifecycleFoundation,
  projectRecordFoundation,
  sourceRecordSecurityFoundation,
  retrievalFeedbackFoundation,
  governedSkillFoundation,
  evidenceUsefulnessFoundation,
  stableMemoryKeyFoundation,
  queryEmbeddingCacheFoundation,
  agentSessionFoundation,
  sqlVectorSearchFoundation,
  evidenceBlockSearchFoundation,
  standingContextFoundation,
  quarantineReleaseFoundation,
  tenantFoundation,
  mcpTokenFoundation,
  oauthAuthorizationFoundation,
  tenantScopedIdentity,
  tenantScopedGenerations,
  artifactLabelFoundation,
  sourceDriftFoundation,
  sourceVerificationFoundation,
  oauthRevocationEvent,
  roleChangeEvent,
  tenantPlanFoundation,
  tenantScopedAccessSegments,
  globalEventSequence,
  tenantScopedNamedKeys,
  clientApprovalFoundation,
  embeddingCacheBedrock,
  memoryDeletionFoundation,
  memoryDeletionState,
  termsAcceptanceFoundation,
  skillPartFoundation,
  sourceAudienceFoundation,
  modelCallMeterFoundation,
  vaultSynchronizedEvent,
  graphVisitedEvent,
  graphTopicListFoundation,
  mcpSessionOpenedEvent,
  inactiveGenerationPrune,
  searchDocumentArtifactIndex,
  closureIndexes,
  tenantRateWindow,
  tokenRateWindow,
  projectionFullCheck,
  documentLinkFoundation,
  linkKeyIndexes,
  linkEventsFoundation,
  ledgerCheckFoundation,
  ledgerEveryTenant,
  agentCallDay,
  roleEventMark,
  oauthClientPrunedEvent,
  memoryReviewKeepFoundation,
  demoResetEvent,
  tenantClosureFoundation,
  oauthCodeFamily,
  oauthCodeReplayed,
  tenantMemoryKey,
  tenantJudgmentFoundation,
  memoryCreatorRecent,
  oauthRefreshSuccessor,
  oauthRefreshReacceptEvents,
  embeddingCacheRemote,
  skillPartOpenPaths,
  eventLookupIndexes,
  modelContentSent,
  oauthSubjectScimId,
  scimRemovalTime,
  personTeamFoundation,
  embeddingLanguage,
  exportJobFoundation,
  oauthUnusedClientPool,
  oauthCeremonyBound,
  paymentGrace,
  skillRevisionReason,
  planCanceled,
  tenantErasure,
  professionalPurchaseEvent,
  readLog,
  mcpTokenFirstUse,
  unaskedSavingEvent,
  mcpTokenGrantIndex,
];

import { createHash } from 'node:crypto';

export const CANONICAL_FORM_VERSION = 2;
export const POLICY_EPOCH_EVENT = 'policy_epoch_advanced';

export type EventDraft = {
  readonly type: string;
  readonly payload: unknown;
  readonly recordedAt: string;
  readonly validFrom: string;
  readonly actorPrincipal: string;
  readonly actorAgent: string | null;
  readonly policyEpoch: bigint;
};

export type SealedEvent = EventDraft & {
  readonly sequence: bigint;
  readonly previousHash: string | null;
  readonly hash: string;
};

export type ChainHead = { readonly sequence: bigint; readonly hash: string };

export type ChainVerification =
  | { readonly ok: true; readonly brokenAt: null }
  | { readonly ok: false; readonly brokenAt: bigint };

export class LedgerRuleViolation extends Error {
  override readonly name = 'LedgerRuleViolation';
  readonly code = 'CANONICAL_FORM_VIOLATION';
}

const hexadecimal = '0123456789abcdef';
const digestPattern = /^[0-9a-f]{64}$/;
const instantPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function fail(message: string): never {
  throw new LedgerRuleViolation(message);
}

function renderString(value: string): string {
  let output = '"';
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        fail('A canonical string has a lone surrogate.');
      }
      output += `${value[index]}${value[index + 1]}`;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      fail('A canonical string has a lone surrogate.');
    } else if (unit === 0x22) {
      output += '\\"';
    } else if (unit === 0x5c) {
      output += '\\\\';
    } else if (unit < 0x20) {
      output += `\\u00${hexadecimal[(unit >> 4) & 0xf]}${hexadecimal[unit & 0xf]}`;
    } else if (unit === 0x2028) {
      output += '\\u2028';
    } else if (unit === 0x2029) {
      output += '\\u2029';
    } else {
      output += value[index];
    }
  }
  return `${output}"`;
}

function renderCanonical(
  value: unknown,
  version: 1 | 2,
  depth: number,
  seen: Set<object>,
): string {
  if (depth > 64) {
    fail('A canonical value exceeds the maximum depth.');
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return renderString(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'bigint') {
    return version === 2
      ? `{"$bigint":"${value.toString()}"}`
      : `"${value.toString()}"`;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      fail('A canonical number must be a safe integer and must not be negative zero.');
    }
    return value.toString();
  }
  if (typeof value !== 'object' || value === undefined) {
    fail('The canonical form does not accept this value type.');
  }
  if (seen.has(value)) {
    fail('The canonical form does not accept a circular value.');
  }
  seen.add(value);

  let output: string;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index) || value[index] === undefined) {
        fail('A canonical array cannot contain a hole or undefined.');
      }
    }
    const ownNames = Object.keys(value);
    if (ownNames.some((name, index) => name !== String(index))) {
      fail('A canonical array cannot contain a named property.');
    }
    output = `[${value.map((item) => renderCanonical(item, version, depth + 1, seen)).join(',')}]`;
  } else {
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      fail('A canonical object must have a plain-object prototype.');
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      fail('A canonical object cannot have a symbol property.');
    }
    const source = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(source).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (descriptor?.enumerable !== true) {
        fail('A canonical object cannot have a non-enumerable property.');
      }
      const item = source[key];
      if (item !== undefined) {
        parts.push(`${renderString(key)}:${renderCanonical(item, version, depth + 1, seen)}`);
      }
    }
    output = `{${parts.join(',')}}`;
  }

  seen.delete(value);
  return output;
}

export function canonicalize(
  value: unknown,
  version: 1 | 2 = CANONICAL_FORM_VERSION,
): string {
  return renderCanonical(value, version, 0, new Set());
}

function assertLabel(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    fail(`${field} must be a nonempty label without outer whitespace.`);
  }
  renderString(value);
  return value;
}

function assertInstant(field: string, value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim()) {
    fail(`${field} must be an RFC 3339 instant.`);
  }
  const match = instantPattern.exec(value);
  if (match === null) {
    fail(`${field} must be an RFC 3339 instant.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maximumDay = month === 2 && leap ? 29 : monthDays[month - 1];
  if (month < 1 || month > 12 || maximumDay === undefined || day < 1 || day > maximumDay) {
    fail(`${field} must be a calendar date.`);
  }
  if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) {
    fail(`${field} must contain a valid time.`);
  }
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute > 0)) {
      fail(`${field} has an invalid offset.`);
    }
  }
  return value;
}

function assertPositiveBigint(field: string, value: unknown): bigint {
  if (typeof value !== 'bigint' || value <= 0n) {
    fail(`${field} must be a positive bigint.`);
  }
  return value;
}

export function assertDraftWellFormed(draft: EventDraft): EventDraft {
  const checked = {
    type: assertLabel('type', draft.type),
    payload: draft.payload,
    recordedAt: assertInstant('recordedAt', draft.recordedAt),
    validFrom: assertInstant('validFrom', draft.validFrom),
    actorPrincipal: assertLabel('actorPrincipal', draft.actorPrincipal),
    actorAgent: draft.actorAgent === null ? null : assertLabel('actorAgent', draft.actorAgent),
    policyEpoch: assertPositiveBigint('policyEpoch', draft.policyEpoch),
  };
  canonicalize(checked.payload);
  return Object.freeze(checked);
}

export function computeEventHash(
  sequence: bigint,
  previousHash: string | null,
  draft: EventDraft,
  version: 1 | 2 = CANONICAL_FORM_VERSION,
): string {
  assertPositiveBigint('sequence', sequence);
  const text = canonicalize({
    seq: sequence.toString(),
    prev: previousHash,
    type: draft.type,
    payload: draft.payload,
    recorded_at: draft.recordedAt,
    valid_from: draft.validFrom,
    actor_principal: draft.actorPrincipal,
    actor_agent: draft.actorAgent,
    policy_epoch: assertPositiveBigint('policyEpoch', draft.policyEpoch).toString(),
  }, version);
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// The chain is the prev_hash link, not the numbering. On a shared database
// the sequence number comes from one global allocator, so a tenant's chain
// has gaps; an allocated number must still rise above the tenant's head.
export function seal(head: ChainHead | null, draft: EventDraft, allocated?: bigint): SealedEvent {
  const checked = assertDraftWellFormed(draft);
  if (head !== null
    && (!digestPattern.test(head.hash) || typeof head.sequence !== 'bigint' || head.sequence <= 0n)) {
    fail('The chain head is not valid.');
  }
  if (allocated !== undefined) {
    assertPositiveBigint('sequence', allocated);
    if (head !== null && allocated <= head.sequence) fail('The allocated sequence does not follow the chain head.');
  }
  const sequence = allocated ?? (head === null ? 1n : head.sequence + 1n);
  const previousHash = head?.hash ?? null;
  return Object.freeze({
    ...checked,
    sequence,
    previousHash,
    hash: computeEventHash(sequence, previousHash, checked),
  });
}

export function verifyChain(
  events: readonly SealedEvent[],
  version: 1 | 2 = CANONICAL_FORM_VERSION,
): ChainVerification {
  let previous: SealedEvent | null = null;
  for (const event of events) {
    try {
      // Numbers rise along the chain; gaps are normal on a shared database
      // where one allocator serves every tenant.
      if (previous !== null && event.sequence <= previous.sequence) {
        return { ok: false, brokenAt: event.sequence };
      }
      if (previous !== null && event.previousHash !== previous.hash) {
        return { ok: false, brokenAt: event.sequence };
      }
      if (computeEventHash(event.sequence, event.previousHash, event, version) !== event.hash) {
        return { ok: false, brokenAt: event.sequence };
      }
    } catch {
      return { ok: false, brokenAt: event.sequence };
    }
    previous = event;
  }
  return { ok: true, brokenAt: null };
}

// One stored event with the canonical form version that sealed it.
export type StoredEvent = SealedEvent & { readonly canonicalFormVersion: number };

// The rules of a strict chain (design LC, section 2.2): the sequence rises,
// each own hash recomputes, and each event links to the one before it.
export type ChainRule = 'order' | 'hash' | 'link';

// An event that a genesis record or an operator release names. It may break
// one rule, 'hash' or 'link', and only where it stands: its stored hash is
// `hash`, and the event before it in the tenant's chain has the hash
// `previous`, or no event comes before it when `previous` is null. Thus a
// deletion before an excepted event still breaks the chain. The order rule
// has no exception. A 'link' exception leaves the hash rule in force, so an
// edit of the event's content still breaks it. A 'hash' exception lifts that
// rule, so it also names `content`, the digest of the stored content at the
// release (storedEventDigest), and it applies only while the content still
// gives that digest.
export type ChainException =
  | {
    readonly sequence: bigint;
    readonly hash: string;
    readonly previous: string | null;
    readonly rule: 'link';
  }
  | {
    readonly sequence: bigint;
    readonly hash: string;
    readonly previous: string | null;
    readonly rule: 'hash';
    readonly content: string;
  };

export type SegmentVerification =
  | { readonly ok: true; readonly head: ChainHead | null }
  | { readonly ok: false; readonly brokenAt: bigint; readonly rule: ChainRule };

function exceptionKey(sequence: bigint, rule: string): string {
  return `${sequence.toString()}:${rule}`;
}

// Refuses an exception that is not exact: an unknown rule, a sequence that
// is not positive, a hash that is not a digest, a hash exception with no
// content digest or a link exception with one, or two exceptions for one
// event and one rule.
function indexExceptions(exceptions: readonly ChainException[]): ReadonlyMap<string, ChainException> {
  const index = new Map<string, ChainException>();
  for (const exception of exceptions) {
    if (exception.rule !== 'hash' && exception.rule !== 'link') fail('A chain exception names an unknown rule.');
    assertPositiveBigint('The sequence of a chain exception', exception.sequence);
    if (typeof exception.hash !== 'string' || !digestPattern.test(exception.hash)) {
      fail('A chain exception must name the hash of its event.');
    }
    if (exception.previous !== null
      && (typeof exception.previous !== 'string' || !digestPattern.test(exception.previous))) {
      fail('A chain exception must name the hash of the event before it, or null.');
    }
    const content = (exception as { readonly content?: unknown }).content;
    if (exception.rule === 'hash' ? typeof content !== 'string' || !digestPattern.test(content) : content !== undefined) {
      fail('A hash exception must name the digest of the stored content, and a link exception must not.');
    }
    const key = exceptionKey(exception.sequence, exception.rule);
    if (index.has(key)) fail('Two chain exceptions name one event and one rule.');
    index.set(key, exception);
  }
  return index;
}

// The same refusal for a list that a record carries before any walk uses it
// (slice LC3: the exceptions of a witness record).
export function assertChainExceptions(exceptions: readonly ChainException[]): void {
  indexExceptions(exceptions);
}

// The exceptions of one tenant: the genesis ones, then each operator
// release in order (slice LC6). A later list replaces an earlier exception
// for the same event and rule: a release that excuses an event again (its
// content changed after an earlier release) names it again, and only the
// newer one holds. Without this, two exceptions for one event and one rule
// would make every walk of the tenant refuse its list. The order is by
// sequence, then rule.
export function mergeChainExceptions(...lists: readonly (readonly ChainException[])[]): readonly ChainException[] {
  const merged = new Map<string, ChainException>();
  for (const list of lists) {
    for (const exception of list) merged.set(exceptionKey(exception.sequence, exception.rule), exception);
  }
  return [...merged.values()].sort((left, right) => (left.sequence !== right.sequence
    ? (left.sequence < right.sequence ? -1 : 1)
    : left.rule < right.rule ? -1 : left.rule > right.rule ? 1 : 0));
}

// The mark of a stored time that no instant states ('infinity', or past the
// range of a date), as the ledger reads keep it: such an event stays in its
// tenant's chain, seals nothing, and its content digest still binds it, so
// only an owner's hash exception passes it (slice LC6).
export const UNREADABLE_TIME_MARK = 'unreadable-time:';

// The hash that the stored content seals, or null when the content has no
// canonical form, names a form version this build does not know, or holds a
// time that no instant states.
function sealedHash(event: StoredEvent): string | null {
  const version = event.canonicalFormVersion;
  if (version !== 1 && version !== 2) return null;
  if (event.recordedAt.startsWith(UNREADABLE_TIME_MARK) || event.validFrom.startsWith(UNREADABLE_TIME_MARK)) return null;
  try {
    return computeEventHash(event.sequence, event.previousHash, event, version);
  } catch {
    return null;
  }
}

// A value with every JSON-visible distinction kept, for the content digest:
// object keys sorted, a bigint, a non-finite number and negative zero marked.
function digestForm(value: unknown): unknown {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0) ? value : { $number: Object.is(value, -0) ? '-0' : String(value) };
  }
  if (Array.isArray(value)) return value.map(digestForm);
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(source).sort().map((key) => [key, digestForm(source[key])]));
  }
  return value === undefined ? { $undefined: true } : value;
}

// The digest of an event's stored content: every field the hash covers, and
// the form version. Unlike the hash, it exists for content with no canonical
// form, so a release can bind any event that it excuses from the hash rule.
// A value the read already lost (a number past the precision of a double) is
// outside it, as it is outside the hash.
export function storedEventDigest(event: StoredEvent): string {
  const text = JSON.stringify(digestForm([
    'mana-ledger-content/1', event.sequence, event.previousHash, event.type, event.payload,
    event.recordedAt, event.validFrom, event.actorPrincipal, event.actorAgent, event.policyEpoch,
    event.canonicalFormVersion,
  ]));
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// The strict rule over one segment of one tenant's chain. The anchor is the
// event just before the segment, or null at the tenant's genesis, where the
// first event must name no prior hash. Unlike the tolerant walk of the
// stored ledger, a prior hash that names no event of the tenant is a break.
// On success the head is the last event of the segment, or the anchor when
// the segment is empty, so the segments of one walk compose.
export function verifyChainSegment(
  events: readonly StoredEvent[],
  anchor: ChainHead | null,
  exceptions: readonly ChainException[] = [],
): SegmentVerification {
  const index = indexExceptions(exceptions);
  const excepted = (event: StoredEvent, rule: 'hash' | 'link', before: string | null): boolean => {
    const held = index.get(exceptionKey(event.sequence, rule));
    if (held === undefined || held.hash !== event.hash || held.previous !== before) return false;
    return held.rule === 'link' || held.content === storedEventDigest(event);
  };
  let previous: ChainHead | null = anchor;
  for (const event of events) {
    if (previous !== null && event.sequence <= previous.sequence) {
      return { ok: false, brokenAt: event.sequence, rule: 'order' };
    }
    const expected = previous?.hash ?? null;
    if (sealedHash(event) !== event.hash && !excepted(event, 'hash', expected)) {
      return { ok: false, brokenAt: event.sequence, rule: 'hash' };
    }
    if (event.previousHash !== expected && !excepted(event, 'link', expected)) {
      return { ok: false, brokenAt: event.sequence, rule: 'link' };
    }
    previous = { sequence: event.sequence, hash: event.hash };
  }
  return { ok: true, head: previous };
}

const eventCatalog: ReadonlySet<string> = new Set([
  'source_connected', 'source_disconnected', 'resource_discovered', 'artifact_added',
  'native_policy_changed', 'owner_assigned', 'document_parsed', 'claim_proposed',
  'claim_verified', 'claim_disputed', 'policy_changed', 'access_requested',
  'access_granted', 'access_denied', 'partial_view_created', 'evidence_retrieved',
  'exposure_charged', 'memory_demoted', 'object_archived', 'object_deleted',
  // Move 138: the two events that close the deletion cycle.
  'object_restored', 'object_erased',
  'source_revoked', 'index_rebuilt', 'rollback_activated', 'profile_created',
  'resource_quarantined', 'security_checks_recorded', 'resource_restored',
  'artifact_published', 'access_revoked', 'access_narrowed', POLICY_EPOCH_EVENT,
  // Owner, 2026-12-22 (migration 087): a person, or one agent, got a team.
  'access_team_given',
  'resource_missing', 'collection_created', 'collection_membership_added',
  'collection_membership_removed', 'interest_reviewed', 'access_segment_created',
  'artifact_access_segments_changed', 'memory_recorded', 'memory_superseded',
  'memory_dismissed', 'project_record_created', 'project_record_rectified',
  'retrieval_feedback_recorded', 'evidence_feedback_recorded',
  'skill_reference_imported', 'skill_adaptation_recorded',
  'session_started', 'session_message_recorded', 'session_committed',
  'inferred_memory_reviewed', 'quarantine_released',
  'token_issued', 'token_revoked', 'answer_metered',
  'oauth_client_registered', 'oauth_code_issued',
  'oauth_refresh_issued', 'oauth_refresh_rotated', 'oauth_refresh_reuse_revoked', 'oauth_refresh_revoked',
  // Issue #224 (migration 079): a consumed refresh token re-accepted once
  // after a lost response, and the undo of a re-acceptance whose mint failed.
  'oauth_refresh_reaccepted', 'oauth_refresh_reaccept_undone',
  'oauth_subject_binding_created', 'oauth_subject_binding_revoked', 'oauth_subject_binding_rebound',
  'oauth_client_approved', 'oauth_client_approval_revoked',
  // Issue #42 (migration 069): the purge removed unused clients.
  'oauth_client_pruned',
  // Move 147: a person accepted one revision of the terms.
  'terms_accepted',
  // Move 198: the audience of one import changed.
  'source_audience_changed',
  // 2026-09-23: one MCP read that used a model, the unit a plan counts.
  'model_call_metered',
  'artifact_labeled',
  'source_verified',
  'tenant_plan_set',
  // Move 192: one finished vault import, with its counts.
  'vault_synchronized',
  // Graph v1 (migration 053): one person opened the team map on one UTC day.
  'graph_visited',
  // Graph v1 (migration 054): an admin saved or reset the topic list.
  'graph_topics_set',
  // The Mana plugin (migration 055): one grant opened an MCP session.
  'mcp_session_opened',
  // The links of the Library (migration 064): one person saw a link or a
  // backlink, or followed one, on one UTC day.
  'link_shown', 'link_followed',
  // Design LC (migration 065): a hold on a tenant's writes, placed when a
  // check doubts the tenant's chain and released by the owner. The check of
  // each write places a hold (slice LC5, src/storage/ledger-check.ts); the
  // owner's release and re-anchor end it (slice LC6,
  // src/storage/ledger-operator.ts).
  'ledger_hold_placed', 'ledger_hold_released',
  // Issue #60 (migration 068): the provider time of the last role event
  // that had a final answer for one sign-in binding.
  'oauth_subject_binding_role_event',
  // Move 230 (migration 070): a person kept one review queue row.
  'memory_review_kept',
  // Issue #176 (migration 071): one reset of the demo tenant. Its payload
  // has the shape that assertCatalogPayload checks.
  'demo_reset',
  // Issue #585 (migration 072): the organization of a tenant was deleted in
  // the sign-in provider, and the tenant is closed.
  'tenant_closed',
  // Issue #1471 (migration 096): an operator opened a closed tenant again, or
  // the erase of its data started or ended.
  'tenant_reopened', 'tenant_erase_started', 'tenant_erased',
  // Issue #881 (migration 076): an admin changed the answer check mode of
  // the tenant.
  'tenant_judgment_set',
  // Company edition step 2 (migration 084): one send of content to the
  // operator's remote model gateway. Its payload names no content.
  'model_content_sent',
  // Issue #1162 (migration 085): a sign-in recorded the SCIM id of a binding.
  'oauth_subject_binding_scim_id',
  // Migration 097: an organization said that it buys Solo for work.
  'professional_purchase_stated',
  // Migration 100: an admin turned the saving without being asked on or off.
  'unasked_saving_set',
]);

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// The exact payload fields of the catalog types that declare a shape. A type
// that is not named here keeps its payload unchecked by the catalog.
const payloadShapes: ReadonlyMap<string, Readonly<Record<string, (value: unknown) => boolean>>> = new Map([
  ['demo_reset', {
    manifest_hash: (value: unknown) => typeof value === 'string' && digestPattern.test(value),
    tombstoned: isCount,
    corrected: isCount,
    created: isCount,
  }],
  ['model_content_sent', {
    provider: (value: unknown) => value === 'remote',
    model: (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 1024,
    host: (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 512,
    surface: (value: unknown) => value === 'chat' || value === 'embeddings',
    bytes: isCount,
  }],
  ['unasked_saving_set', { on: (value: unknown) => typeof value === 'boolean' }],
  ['professional_purchase_stated', {
    plan_id: (value: unknown) => value === 'solo',
    statement: (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200,
  }],
]);

// Refuses a payload of a shaped type with an unknown, a missing or an
// invalid field.
export function assertCatalogPayload(type: string, payload: unknown): void {
  const shape = payloadShapes.get(type);
  if (shape === undefined) return;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    fail(`The ${type} payload must be an object.`);
  }
  const fields = payload as Readonly<Record<string, unknown>>;
  const names = Object.keys(shape);
  for (const name of Object.keys(fields)) {
    if (!names.includes(name)) fail(`The ${type} payload has the unknown field ${name}.`);
  }
  for (const name of names) {
    const check = shape[name];
    if (!Object.hasOwn(fields, name) || check === undefined || !check(fields[name])) {
      fail(`The ${type} payload field ${name} is missing or not valid.`);
    }
  }
}

export function isCatalogEventType(type: string): boolean {
  return eventCatalog.has(type);
}

// Every catalog type, so a test can walk the catalog (slice W3).
export function catalogEventTypes(): readonly string[] {
  return [...eventCatalog];
}

export function policyEpochFromCount(count: number | bigint): bigint {
  if (typeof count === 'bigint') {
    if (count < 0n) {
      fail('The policy epoch event count cannot be negative.');
    }
    return count + 1n;
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    fail('The policy epoch event count must be a nonnegative integer.');
  }
  return BigInt(count) + 1n;
}

export function policyEpochForAppend(current: bigint, type: string): bigint {
  assertPositiveBigint('current policy epoch', current);
  return type === POLICY_EPOCH_EVENT ? current + 1n : current;
}

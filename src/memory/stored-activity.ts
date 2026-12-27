// Storing fix S2 (2026-09-30): a stall in storing is visible. From
// 2026-09-24 no session stored a memory, and nothing showed it for six days.
// The standing instructions now tell an agent when its person last stored a
// memory, and the Settings agents card shows it for each of that person's
// agents.
//
// The read counts the memories the requester's own principal created, active
// or superseded, and only those the requester may read now: the same
// authorized set the Library and the Graph read (authorizedItemsCte), inside
// the collection envelope when the grant has one. So a grant on a narrow
// access segment does not learn the day or the count of a write that it
// cannot read, a write of the same person through another agent included
// (ACC-01). It names no other person, reads no memory text, and a write of
// another person never changes it.
//
// The Mana plugin, slice C1 (2026-09-30): the capture rate. The read also
// counts sessions opened in the window (the `mcp_session_opened` events of
// src/mcp/session-opened.ts), and those sessions that stored something: a
// memory of the authorized set above, written by that principal and agent at
// or after the session opened and before the next session of that agent
// opened. A session event carries no content, and only the requester's own
// principal is counted.
//
// Which sessions count is an explicit input (SessionScope), because a
// session of another grant can store where this requester cannot read. Then
// the count of sessions would be complete and the count of sessions that
// stored would not, and the requester would learn the sessions of an agent
// in a segment that it does not hold (ACC-01). An agent's process counts the
// sessions of its own grant only. The dashboard's first-party client counts
// the sessions of every grant of the person whose scopes the requester holds
// all of; a grant with another scope, an organization node included, does
// not count (fail closed). The principal scope takes no collection envelope.
import type { AuthorizationFacts } from '../authorization/evaluation.ts';
import { authorizationFacts } from '../authorization/evaluation.ts';
import { buildAuthorizationPredicate } from '../authorization/predicate.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { authorizedItemsCte } from '../knowledge/library-query.ts';
import { activeGenerationId } from '../search/search.ts';
import type { DatabaseClient } from '../storage/database.ts';

export const STORED_ACTIVITY_WINDOW_DAYS = 7;

// A projection generation id that no generation has.
const NO_GENERATION = '';

export type AgentStoredActivity = {
  // The agent the ledger names for the write; null for a write that names none.
  readonly actingAgent: string | null;
  // Null for an agent that opened sessions and never stored a memory.
  readonly lastStoredAt: string | null;
  readonly storedInWindow: number;
  // The sessions this agent opened in the window, and those that stored.
  readonly sessionsOpened: number;
  readonly sessionsStored: number;
};

// Whose sessions the read counts. `grant`: the sessions of the requester's
// own grant, for an agent's process. `principal`: the sessions of every grant
// of the requester's principal inside the requester's scope, only for the
// dashboard's own client (src/account/api.ts decides).
export type SessionScope =
  | { readonly kind: 'grant'; readonly grantId: string }
  | { readonly kind: 'principal' };

export type StoredActivity = {
  readonly principalId: string;
  readonly windowDays: number;
  readonly lastStoredAt: string | null;
  readonly storedInWindow: number;
  readonly sessionsOpened: number;
  readonly sessionsStored: number;
  readonly agents: readonly AgentStoredActivity[];
};

type ActivityRow = {
  agent: string | null;
  last_stored: Date | string | null;
  in_window: number | null;
  sessions_opened: number | null;
  sessions_stored: number | null;
};

function instant(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

// The totals of one principal from the rows of each of its agents. Pure.
export function storedActivityOf(input: {
  readonly principalId: string;
  readonly windowDays: number;
  readonly agents: readonly AgentStoredActivity[];
}): StoredActivity {
  let lastStoredAt: string | null = null;
  let storedInWindow = 0;
  let sessionsOpened = 0;
  let sessionsStored = 0;
  for (const agent of input.agents) {
    if (agent.lastStoredAt !== null && (lastStoredAt === null || Date.parse(agent.lastStoredAt) > Date.parse(lastStoredAt))) {
      lastStoredAt = agent.lastStoredAt;
    }
    storedInWindow += agent.storedInWindow;
    sessionsOpened += agent.sessionsOpened;
    sessionsStored += agent.sessionsStored;
  }
  // The latest write first; an agent that never stored comes after them.
  const at = (value: string | null): number => (value === null ? Number.NEGATIVE_INFINITY : Date.parse(value));
  const agents = [...input.agents].sort((left, right) => (
    (at(right.lastStoredAt) - at(left.lastStoredAt) || 0)
    || (left.actingAgent ?? '').localeCompare(right.actingAgent ?? '')
  ));
  return {
    principalId: input.principalId, windowDays: input.windowDays, lastStoredAt, storedInWindow,
    sessionsOpened, sessionsStored, agents,
  };
}

// One statement. $1 is the instant (the validity window of an active memory,
// the end of the count window), $2 the principal, $3 the window in days, and
// the predicate starts at $4. The memory event names its agent since
// 2026-09-27. Before that, the statement of an interaction memory took its
// audience in the same write, and that event names the writer's agent, as
// the graph reads it. Only the writer's own event counts. The sessions are
// the principal's own `mcp_session_opened` events in the window, inside the
// session scope; each one ends where the next counted session of the same
// agent opens. Pure.
export function storedActivityQuery(input: {
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly windowDays: number;
  readonly generationId: string;
  readonly authorization: AuthorizationFacts;
  readonly sessions: SessionScope;
  // The resolved collection envelope of the grant, when it has one.
  readonly collectionIds?: readonly string[];
}): { readonly sql: string; readonly parameters: readonly (string | number | boolean)[] } | null {
  const sessions = checkedSessionScope(input.sessions, input.requester, input.collectionIds);
  const predicate = buildAuthorizationPredicate(input.requester, {
    action: 'get',
    evaluatedAt: input.evaluatedAt,
    currentPolicyEpoch: input.authorization.currentPolicyEpoch,
    generationId: input.generationId,
    grantRevoked: input.authorization.grantRevoked,
    dedicatedApprovals: [],
    combinationLimits: {},
    parameterOffset: 4,
  });
  if (predicate.admitsNothing) return null;
  const parameters: (string | number | boolean)[] = [
    input.evaluatedAt, input.requester.identity.principalId, input.windowDays, ...predicate.parameters,
  ];
  let envelope = '';
  if (input.collectionIds !== undefined) {
    parameters.push(JSON.stringify([...input.collectionIds]));
    envelope = `
       AND EXISTS (
         SELECT 1 FROM canon.collection_membership membership
          WHERE membership.artifact_id = i.artifact_id AND membership.removed_seq IS NULL
            AND membership.collection_id IN (SELECT jsonb_array_elements_text($${parameters.length}::jsonb)))`;
  }
  // The sessions of the scope: this grant's own, or the grants of the
  // principal that hold no scope outside the requester's own.
  let sessionFilter: string;
  if (sessions.kind === 'grant') {
    parameters.push(sessions.grantId);
    sessionFilter = `
       AND session.payload ->> 'grant' = $${parameters.length}`;
  } else {
    // A grant whose scopes are not a list of names counts no session.
    const scopeCheck = input.requester.authorizedScope.includes('*') ? '' : (() => {
      parameters.push(JSON.stringify([...input.requester.authorizedScope]));
      return `
            AND CASE WHEN jsonb_typeof(held.scopes) = 'array' AND jsonb_array_length(held.scopes) > 0
                THEN NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements(held.scopes) scope(value)
                   WHERE jsonb_typeof(scope.value) <> 'string'
                      OR scope.value #>> '{}' NOT IN (SELECT jsonb_array_elements_text($${parameters.length}::jsonb)))
                ELSE false END`;
    })();
    sessionFilter = `
       AND EXISTS (
         SELECT 1 FROM canon.grant_record held
          WHERE held.grant_id = session.payload ->> 'grant' AND held.principal_id = $2${scopeCheck})`;
  }
  // The principal is narrowed inside the authorized set, so the set holds
  // this principal's memories only and never the whole tenant.
  const own = `(${predicate.sql}) AND s.source_type = 'memory' AND memory.creator_principal = $2`;
  return {
    sql: `
  WITH authorized_items AS MATERIALIZED (
${authorizedItemsCte(own, { history: true })}), written AS (
    SELECT own.recorded_at, COALESCE(own.actor_agent, evidence.actor_agent) AS agent
      FROM authorized_items i
      JOIN canon.event own ON own.seq = i.memory_seq
      LEFT JOIN LATERAL (
        SELECT event.actor_agent FROM canon.artifact statement
          JOIN canon.artifact_access_segment binding ON binding.artifact_id = statement.artifact_id
          JOIN canon.event event ON event.seq = binding.assigned_seq
         WHERE own.actor_agent IS NULL
           AND statement.artifact_id = i.memory_source_artifact_id
           AND statement.native_metadata ->> 'content_kind' = 'interaction_evidence'
           AND event.actor_principal = i.creator_principal
         ORDER BY binding.assigned_seq LIMIT 1
      ) evidence ON true
     WHERE i.memory_state IN ('active', 'superseded')
       AND own.recorded_at <= $1::timestamptz${envelope}
  ), memories AS (
    SELECT agent, max(recorded_at) AS last_stored,
           count(*) FILTER (WHERE recorded_at > $1::timestamptz - make_interval(days => $3::int))::int AS in_window
      FROM written
     GROUP BY agent
  ), opened AS (
    SELECT session.actor_agent AS agent, session.recorded_at AS opened_at,
           lead(session.recorded_at) OVER (PARTITION BY session.actor_agent ORDER BY session.recorded_at, session.seq) AS next_at
      FROM canon.event session
     WHERE session.type = 'mcp_session_opened'
       AND session.tenant_id = current_setting('app.tenant_id', true)
       AND session.actor_principal = $2
       AND session.recorded_at <= $1::timestamptz
       AND session.recorded_at > $1::timestamptz - make_interval(days => $3::int)${sessionFilter}
  ), captured AS (
    SELECT opened.agent, EXISTS (
             SELECT 1 FROM written
              WHERE written.agent = opened.agent AND written.recorded_at >= opened.opened_at
                AND (opened.next_at IS NULL OR written.recorded_at < opened.next_at)
           ) AS stored
      FROM opened
  ), sessions AS (
    SELECT agent, count(*)::int AS sessions_opened, count(*) FILTER (WHERE stored)::int AS sessions_stored
      FROM captured
     GROUP BY agent
  )
  SELECT COALESCE(memories.agent, sessions.agent) AS agent, memories.last_stored, memories.in_window,
         sessions.sessions_opened, sessions.sessions_stored
    FROM memories
    FULL OUTER JOIN sessions ON sessions.agent = memories.agent`,
    parameters,
  };
}

// The session scope, checked: an unknown kind, a blank grant, a grant that
// is not the requester's own, and a principal scope with a collection
// envelope are refused. Pure.
function checkedSessionScope(
  scope: SessionScope, requester: RequesterVector, collectionIds: readonly string[] | undefined,
): SessionScope {
  const kind = (scope as { kind?: unknown } | null)?.kind;
  if (kind === 'grant') {
    const grantId = (scope as { grantId?: unknown }).grantId;
    if (typeof grantId !== 'string' || grantId.trim() === '' || requester.identity.grantId !== grantId) {
      throw new Error('The stored activity counts only the sessions of the requester\'s own grant.');
    }
    return { kind, grantId };
  }
  if (kind === 'principal') {
    if (collectionIds !== undefined) {
      throw new Error('The stored activity of a collection-bound requester counts only the sessions of its own grant.');
    }
    return { kind };
  }
  throw new Error('The stored activity session scope is not known.');
}

export async function readStoredActivity(database: DatabaseClient, input: {
  readonly requester: RequesterVector;
  readonly now: string;
  readonly windowDays?: number;
  readonly sessions: SessionScope;
  readonly collectionIds?: readonly string[];
}): Promise<StoredActivity> {
  const principalId = input.requester.identity.principalId;
  if (typeof principalId !== 'string' || principalId.trim() === '') {
    throw new Error('The stored activity needs a principal.');
  }
  if (Number.isNaN(Date.parse(input.now))) throw new Error('The stored activity needs a valid instant.');
  const windowDays = input.windowDays ?? STORED_ACTIVITY_WINDOW_DAYS;
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 366) {
    throw new Error('The stored activity window must be an integer from 1 through 366 days.');
  }
  // The scope is checked before any read, so a refused scope reads nothing.
  checkedSessionScope(input.sessions, input.requester, input.collectionIds);
  const none = storedActivityOf({ principalId, windowDays, agents: [] });
  // With no active generation no memory is readable, so the authorized set
  // is empty: an id that names no generation admits no row. The sessions of
  // the scope still count, so a store with no memory yet shows its sessions.
  const generationId = await activeGenerationId(database) ?? NO_GENERATION;
  const statement = storedActivityQuery({
    requester: input.requester, evaluatedAt: new Date(input.now).toISOString(), windowDays, generationId,
    authorization: await authorizationFacts(database, input.requester), sessions: input.sessions,
    ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
  });
  // A requester the predicate admits nothing for reads nothing (fail closed).
  if (statement === null) return none;
  const result = await database.query<ActivityRow>(statement.sql, [...statement.parameters]);
  const agents = result.rows.flatMap((row) => {
    const sessionsOpened = row.sessions_opened ?? 0;
    if (row.last_stored === null && sessionsOpened === 0) return [];
    return [{
      actingAgent: row.agent, lastStoredAt: row.last_stored === null ? null : instant(row.last_stored),
      storedInWindow: row.in_window ?? 0, sessionsOpened, sessionsStored: row.sessions_stored ?? 0,
    }];
  });
  return storedActivityOf({ principalId, windowDays, agents });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function dayOf(value: string): string {
  const at = new Date(value);
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()] ?? ''} ${at.getUTCFullYear()}`;
}

function sessionsPart(activity: StoredActivity): string {
  const span = activity.windowDays === 7 ? 'This week' : `In the last ${activity.windowDays} days`;
  if (activity.sessionsOpened === 0) return `${span}: no session.`;
  const sessions = activity.sessionsOpened === 1 ? '1 session' : `${activity.sessionsOpened} sessions`;
  return `${span}: ${sessions}, ${activity.sessionsStored} stored something.`;
}

// The line of the standing instructions, directly after the header: the day
// of the last memory, then the capture rate of the window. Pure.
export function storedActivityLine(activity: StoredActivity): string {
  const last = activity.lastStoredAt === null
    ? 'You have stored no memory yet.'
    : `Last memory you stored: ${dayOf(activity.lastStoredAt)}.`;
  return `${last} ${sessionsPart(activity)}`;
}

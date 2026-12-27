import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { MEMORY_SOURCE_TYPE, vaultSlug } from './personal-vault.ts';
import { isIP } from 'node:net';

// Identity v2 (Move 59) scopes a connection id to its tenant, so two
// tenants can connect the same native source without a key collision.
// The v1 form stays derivable for connections stored before the
// multi-tenant key move; a JSON frame keeps the v2 input unambiguous.
function connectionDigest(kind: string, nativeId: string, tenantId?: string): string {
  return tenantId === undefined
    ? sha256Hex(`akh:${kind}-source:v1:${nativeId}`).slice(0, 24)
    : sha256Hex(JSON.stringify([`akh:${kind}-source:v2`, tenantId, nativeId])).slice(0, 24);
}

export const X_SOURCE_TYPE = 'x';
export const X_APPROVED_ROOT = 'X: bookmarks (own account)';
export const WEB_SOURCE_TYPE = 'web';
export const LOCAL_SOURCE_TYPE = 'local';
export { MEMORY_SOURCE_TYPE };
export const PROJECT_SOURCE_TYPE = 'project';
export const SKILL_SOURCE_TYPE = 'skill';

export type SourceRegistration = {
  readonly connectionId: string;
  readonly sourceType: typeof X_SOURCE_TYPE | typeof WEB_SOURCE_TYPE | typeof LOCAL_SOURCE_TYPE | typeof MEMORY_SOURCE_TYPE | typeof PROJECT_SOURCE_TYPE | typeof SKILL_SOURCE_TYPE;
  readonly nativeUserId: string;
  readonly approvedRoot: string;
  readonly deletionContract: 'metadata_only' | 'archive';
};

export type XSourceRegistration = SourceRegistration & {
  readonly sourceType: typeof X_SOURCE_TYPE;
  readonly approvedRoot: typeof X_APPROVED_ROOT;
  readonly deletionContract: 'metadata_only';
};

export function xConnectionId(nativeUserId: string, tenantId?: string): string {
  if (!/^\d+$/.test(nativeUserId)) {
    throw new Error('The X user identifier must contain decimal digits only.');
  }
  return `src_x_${connectionDigest('x', nativeUserId, tenantId)}`;
}

export function registerXSource(nativeUserId: string, tenantId?: string): XSourceRegistration {
  return {
    connectionId: xConnectionId(nativeUserId, tenantId),
    sourceType: X_SOURCE_TYPE,
    nativeUserId,
    approvedRoot: X_APPROVED_ROOT,
    deletionContract: 'metadata_only',
  };
}

export function normalizeWebHost(value: string): string {
  const host = value.trim().toLocaleLowerCase().replace(/\.$/u, '');
  if (host === '' || host.includes('/') || host.includes('@') || host.includes(':') || isIP(host) !== 0) {
    throw new Error('The web source host must be one DNS host name.');
  }
  const url = new URL(`https://${host}/`);
  if (url.hostname !== host || !host.includes('.')) {
    throw new Error('The web source host must be one DNS host name.');
  }
  return host;
}

export function webConnectionId(host: string, tenantId?: string): string {
  const normalized = normalizeWebHost(host);
  return `src_web_${connectionDigest('web', normalized, tenantId)}`;
}

export function registerWebSource(host: string, tenantId?: string): SourceRegistration {
  const normalized = normalizeWebHost(host);
  return {
    connectionId: webConnectionId(normalized, tenantId),
    sourceType: WEB_SOURCE_TYPE,
    nativeUserId: normalized,
    approvedRoot: `https://${normalized}/`,
    deletionContract: 'archive',
  };
}

export function localConnectionId(root: string, tenantId?: string): string {
  if (root.trim() === '') throw new Error('The local source root must not be empty.');
  return `src_local_${connectionDigest('local', root, tenantId)}`;
}

export function registerLocalSource(root: string, tenantId?: string): SourceRegistration {
  if (root.trim() === '') throw new Error('The local source root must not be empty.');
  return {
    connectionId: localConnectionId(root, tenantId),
    sourceType: LOCAL_SOURCE_TYPE,
    nativeUserId: root,
    approvedRoot: root,
    deletionContract: 'archive',
  };
}

// Move 215: a personal vault, registered by a label root that names the
// person and the vault and never a path on anyone's disk.
export function registerVaultSource(principalId: string, vaultName: string, tenantId?: string): SourceRegistration {
  if (!/^person:[a-z0-9][a-z0-9._-]{0,127}$/u.test(principalId)) throw new Error('The vault owner is not a person.');
  const slug = vaultSlug(vaultName);
  const root = `mana-vault://${principalId}/${slug}/`;
  return {
    connectionId: localConnectionId(root, tenantId),
    sourceType: LOCAL_SOURCE_TYPE,
    nativeUserId: `${principalId}#${slug}`,
    approvedRoot: root,
    deletionContract: 'archive',
  };
}

export function memoryConnectionId(principalId: string, tenantId?: string): string {
  if (principalId.trim() === '') throw new Error('The memory principal identifier must not be empty.');
  return `src_memory_${connectionDigest('memory', principalId, tenantId)}`;
}

export function registerMemorySource(principalId: string, tenantId?: string): SourceRegistration {
  const normalized = principalId.trim().normalize('NFC');
  if (normalized === '') throw new Error('The memory principal identifier must not be empty.');
  return {
    connectionId: memoryConnectionId(normalized, tenantId),
    sourceType: MEMORY_SOURCE_TYPE,
    nativeUserId: normalized,
    approvedRoot: `akh-memory://${encodeURIComponent(normalized)}/`,
    deletionContract: 'archive',
  };
}

export function projectConnectionId(projectKey: string, tenantId?: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(projectKey)) {
    throw new Error('The project key is not valid.');
  }
  return `src_project_${connectionDigest('project', projectKey, tenantId)}`;
}

export function registerProjectSource(projectKey: string, tenantId?: string): SourceRegistration {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(projectKey)) {
    throw new Error('The project key is not valid.');
  }
  return {
    connectionId: projectConnectionId(projectKey, tenantId),
    sourceType: PROJECT_SOURCE_TYPE,
    nativeUserId: projectKey,
    approvedRoot: `akh-project://${projectKey}/`,
    deletionContract: 'archive',
  };
}

export function skillConnectionId(principalId: string, tenantId?: string): string {
  const normalized = principalId.trim().normalize('NFC');
  if (normalized === '') throw new Error('The skill owner identifier must not be empty.');
  return `src_skill_${connectionDigest('skill', normalized, tenantId)}`;
}

export function registerSkillSource(principalId: string, tenantId?: string): SourceRegistration {
  const normalized = principalId.trim().normalize('NFC');
  if (normalized === '') throw new Error('The skill owner identifier must not be empty.');
  return {
    connectionId: skillConnectionId(normalized, tenantId),
    sourceType: SKILL_SOURCE_TYPE,
    nativeUserId: normalized,
    approvedRoot: `akh-skill://${encodeURIComponent(normalized)}/`,
    deletionContract: 'archive',
  };
}

export function assertXBookmarksPath(path: string, nativeUserId: string): void {
  const approved = `/2/users/${nativeUserId}/bookmarks`;
  if (path !== approved) {
    throw new Error(`The X request path is outside the approved source root: ${path}.`);
  }
}

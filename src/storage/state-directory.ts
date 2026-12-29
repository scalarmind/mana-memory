import { chmod, mkdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { LOCAL_TENANT_ID } from './database.ts';
import { isS3BlobTarget } from './blob-store.ts';

export type StatePaths = {
  readonly root: string;
  readonly database: string;
  readonly tenant: string;
  readonly blobs: string;
  readonly secrets: string;
};

const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,127}$/u;

export function assertTenantId(value: string): string {
  if (!TENANT_ID_PATTERN.test(value)) {
    throw new Error('The tenant identifier must match ^[a-z0-9][a-z0-9:._-]{0,127}$.');
  }
  return value;
}

export function statePaths(
  input: string,
  databaseUrl: string | undefined = process.env.MANA_DATABASE_URL,
  tenantId: string | undefined = process.env.MANA_TENANT_ID,
  blobUrl: string | undefined = process.env.MANA_BLOB_URL,
): StatePaths {
  if (input.trim() === '') {
    throw new Error('The state directory path must not be empty.');
  }
  const root = resolve(input);
  if (!isAbsolute(root)) {
    throw new Error('The state directory path must be absolute.');
  }
  // A postgres:// URL routes the database to a server runtime; blobs and
  // secrets stay in the state directory until the S3 move.
  const serverDatabase = databaseUrl !== undefined && databaseUrl.trim() !== '';
  if (serverDatabase && (tenantId === undefined || tenantId.trim() === '')) {
    throw new Error('A server database requires MANA_TENANT_ID. No tenant claim means deny.');
  }
  const tenant = serverDatabase && tenantId !== undefined ? assertTenantId(tenantId) : LOCAL_TENANT_ID;
  return {
    root,
    database: serverDatabase && databaseUrl !== undefined ? databaseUrl : resolve(root, 'pglite'),
    tenant,
    // An s3:// target routes blobs to the S3 store; the tenant becomes the
    // leading key segment there.
    blobs: blobUrl !== undefined && blobUrl.trim() !== '' ? blobUrl : resolve(root, 'blobs'),
    secrets: resolve(root, 'secrets'),
  };
}

export async function initializeStateDirectory(input: string): Promise<StatePaths> {
  const paths = statePaths(input);
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await chmod(paths.root, 0o700);
  if (!isS3BlobTarget(paths.blobs)) await mkdir(paths.blobs, { recursive: true, mode: 0o700 });
  await mkdir(paths.secrets, { recursive: true, mode: 0o700 });
  return paths;
}

export async function assertPrivateStateDirectory(
  input: string,
  ownerUid: number | undefined = process.getuid?.(),
): Promise<StatePaths> {
  const paths = statePaths(input);
  const details = await stat(paths.root);
  if (!details.isDirectory()) {
    throw new Error('The state path is not a directory.');
  }
  if ((details.mode & 0o077) !== 0) {
    throw new Error('The state directory must not grant access to group or other users.');
  }
  if (ownerUid !== undefined && details.uid !== ownerUid) {
    throw new Error('The state directory belongs to another user.');
  }
  return paths;
}

// Where a path leads when each link on the way is followed. What does not
// exist yet is placed in the folder that would hold it.
async function realPlace(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await realPlace(dirname(path)), basename(path));
  }
}

// Whether a path leads to a folder or into it. Both sides are followed: the
// state directory itself can stand behind a link, as each temporary folder of
// a Mac does, and a comparison with the name alone then refuses nothing.
export async function leadsInto(folder: string, path: string): Promise<boolean> {
  const way = relative(await realPlace(resolve(folder)), await realPlace(resolve(path)));
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

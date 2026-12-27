import { access, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { assertBlobAddress, sha256Hex } from '../knowledge/artifact-identity.ts';
import { assertTenantId } from './state-directory.ts';

export type StoredBlob = {
  readonly sha256: string;
  readonly bytes: number;
  // The storage address: a filesystem path or an object key.
  readonly path: string;
  readonly existed: boolean;
};

export type BlobStore = {
  put(bytes: Uint8Array): Promise<StoredBlob>;
  get(sha256: string): Promise<Uint8Array>;
  // Move 138: the only path that removes bytes. It answers whether anything
  // was there, so a purge that runs twice is quiet rather than an error, and
  // it never decides *whether* to erase — a blob is content-addressed and two
  // artifacts with the same bytes share one, so the caller proves no surviving
  // artifact still points at this address before it calls.
  erase(sha256: string): Promise<boolean>;
};

export type ListedBlob = {
  // The address, or the name of an unfinished file.
  readonly name: string;
  readonly modifiedAt: number;
  // Only on a file that a crash left before its rename. No row can name it.
  readonly discard?: () => Promise<boolean>;
};

// One page of the files after a name, in the order of their names. `next`
// is where the next page starts; null at the end.
export type BlobPage = { readonly files: readonly ListedBlob[]; readonly next: string | null };

// What the sweep of files that no row names needs beside the store.
export type SweepableBlobStore = BlobStore & {
  // Whether the store has the file. Only a sure absence is a no.
  holds(sha256: string): Promise<boolean>;
  page(after: string, limit: number): Promise<BlobPage>;
  // A mark that a run left beside the files; null before the first. A restore
  // of the database leaves it as it is. The sweep has its own one.
  readMark(name?: MarkName): Promise<string | null>;
  writeMark(text: string, name?: MarkName): Promise<void>;
};

export const SWEEP_MARK_NAME = 'sweep-mark.json';
// The two marks of the erase of closed organizations (account/tenant-erasure.ts).
export type MarkName = typeof SWEEP_MARK_NAME | 'erase-mark.json' | 'closing-mark.json';

export function isS3BlobTarget(target: string): boolean {
  return /^s3:\/\//iu.test(target);
}

// Routes a blob target to its store. An s3:// target loads the S3 adapter; a
// file:// URL becomes the path it names, because `resolve` would otherwise
// read it as a relative path and write blobs under the working directory;
// every other target is a local directory.
//
// A server database can hold many tenants, and a session of one tenant cannot
// see which files the others name. So each tenant has its own folder there, as
// it has its own prefix on S3: a write, a removal and a sweep reach no file of
// another tenant, and none of them can tell that another one holds the same
// bytes (issue #1467). The company edition holds one tenant, in one folder.
export async function createBlobStore(paths: {
  readonly blobs: string;
  readonly tenant: string;
  readonly database?: string;
}): Promise<SweepableBlobStore> {
  if (isS3BlobTarget(paths.blobs)) {
    const { openS3BlobStore } = await import('./s3-blob-store.ts');
    return openS3BlobStore(paths.blobs, paths.tenant);
  }
  const root = localBlobRoot(paths.blobs);
  if (!tenantFolders(paths.database)) return new FileBlobStore(root);
  return new FileBlobStore(resolve(root, 'tenants', assertTenantId(paths.tenant)), root);
}

function tenantFolders(database: string | undefined): boolean {
  return /^postgres(?:ql)?:\/\//iu.test(database ?? '') && process.env['MANA_EDITION'] !== 'company';
}

// True when each tenant of the store has files of its own to sweep.
export function filesByTenant(paths: { readonly blobs: string; readonly database: string }): boolean {
  return isS3BlobTarget(paths.blobs) || tenantFolders(paths.database);
}

export function localBlobRoot(target: string): string {
  return /^file:\/\//iu.test(target) ? fileURLToPath(target) : target;
}

export class FileBlobStore implements SweepableBlobStore {
  readonly root: string;
  // The folder that held the files of every tenant before each had its own.
  // It is read and never written, and no file there goes: another tenant can
  // still name it.
  readonly #earlier: FileBlobStore | null;

  constructor(root: string, earlierRoot?: string) {
    this.root = root;
    this.#earlier = earlierRoot === undefined ? null : new FileBlobStore(earlierRoot);
  }

  pathFor(sha256: string): string {
    assertBlobAddress(sha256);
    return resolve(this.root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async holds(sha256: string): Promise<boolean> {
    return access(this.pathFor(sha256)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
  }

  async erase(sha256: string): Promise<boolean> {
    const removed = await unlink(this.pathFor(sha256)).then(() => true, (error: NodeJS.ErrnoException) => {
      // Only an absent file is erased already. Any other error means that the
      // bytes are still here, and the caller must not record an erasure.
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    // A tenant can have a file of its own and an older one there: a write of
    // the same bytes makes the second copy. So the answer above says nothing
    // about it. Only a sure absence is silent.
    if (this.#earlier !== null && await access(this.#earlier.pathFor(sha256))
      .then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) {
      process.stderr.write('Mana file kept: it is in the folder that all organizations shared. Read "One folder for each organization" in docs/OPERATIONS.md.\n');
    }
    return removed;
  }

  async put(bytes: Uint8Array): Promise<StoredBlob> {
    const sha256 = sha256Hex(bytes);
    const path = this.pathFor(sha256);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await access(path);
      return { sha256, bytes: bytes.byteLength, path, existed: true };
    } catch {
      // Continue with an exclusive temporary write.
    }

    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      try {
        await access(path);
      } catch {
        throw error;
      }
    }
    return { sha256, bytes: bytes.byteLength, path, existed: false };
  }

  // A read verifies the content address. Corrupt bytes raise and never return.
  async get(sha256: string): Promise<Uint8Array> {
    const bytes = await readFile(this.pathFor(sha256)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || this.#earlier === null) throw error;
      return readFile(this.#earlier.pathFor(sha256));
    });
    if (sha256Hex(bytes) !== sha256) {
      throw new Error('The stored blob failed its content-address verification.');
    }
    return bytes;
  }

  async list(): Promise<readonly string[]> {
    const page = await this.page('', Infinity);
    return page.files.filter((file) => file.discard === undefined).map((file) => file.name);
  }

  async page(after: string, limit: number): Promise<BlobPage> {
    const files: ListedBlob[] = [];
    // The names of one directory that can come after `after`, in order.
    const names = async (directory: string, pattern: RegExp, from: string): Promise<readonly string[]> => (
      (await readdir(directory).catch(() => [])).filter((name) => pattern.test(name) && name >= from).sort());
    for (const first of await names(this.root, /^[0-9a-f]{2}$/u, after.slice(0, 2))) {
      const outer = resolve(this.root, first);
      for (const second of await names(outer, /^[0-9a-f]{2}$/u, after.startsWith(first) ? after.slice(2, 4) : '')) {
        const inner = resolve(outer, second);
        for (const name of await names(inner, /^[0-9a-f]{64}(\.[0-9a-f]{16}\.tmp)?$/u, after)) {
          if (name === after || !name.startsWith(first + second)) continue;
          if (files.length >= limit) return { files, next: files.at(-1)?.name ?? null };
          const path = resolve(inner, name);
          // A file that goes during the listing is not listed.
          const details = await stat(path).catch(() => null);
          if (details === null) continue;
          files.push({
            name, modifiedAt: details.mtimeMs,
            ...(name.length === 64 ? {} : { discard: async () => unlink(path).then(() => true, () => false) }),
          });
        }
      }
    }
    return { files, next: null };
  }
  async readMark(name: MarkName = SWEEP_MARK_NAME): Promise<string | null> {
    return readFile(resolve(this.root, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  }

  async writeMark(text: string, name: MarkName = SWEEP_MARK_NAME): Promise<void> {
    const path = resolve(this.root, name);
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, path);
  }
}

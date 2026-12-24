import { access, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { assertBlobAddress, sha256Hex } from '../knowledge/artifact-identity.ts';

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

export function isS3BlobTarget(target: string): boolean {
  return /^s3:\/\//iu.test(target);
}

// Routes a blob target to its store. An s3:// target loads the S3 adapter; a
// file:// URL becomes the path it names, because `resolve` would otherwise
// read it as a relative path and write blobs under the working directory;
// every other target is a local directory.
export async function createBlobStore(paths: {
  readonly blobs: string;
  readonly tenant: string;
}): Promise<BlobStore> {
  if (isS3BlobTarget(paths.blobs)) {
    const { openS3BlobStore } = await import('./s3-blob-store.ts');
    return openS3BlobStore(paths.blobs, paths.tenant);
  }
  return new FileBlobStore(localBlobRoot(paths.blobs));
}

export function localBlobRoot(target: string): string {
  return /^file:\/\//iu.test(target) ? fileURLToPath(target) : target;
}

export class FileBlobStore implements BlobStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  pathFor(sha256: string): string {
    assertBlobAddress(sha256);
    return resolve(this.root, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async erase(sha256: string): Promise<boolean> {
    try {
      await unlink(this.pathFor(sha256));
      return true;
    } catch (error) {
      // Only an absent file is erased already. Any other error means that the
      // bytes are still here, and the caller must not record an erasure.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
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
    const bytes = await readFile(this.pathFor(sha256));
    if (sha256Hex(bytes) !== sha256) {
      throw new Error('The stored blob failed its content-address verification.');
    }
    return bytes;
  }

  async list(): Promise<readonly string[]> {
    const addresses: string[] = [];
    let outer: readonly string[];
    try {
      outer = await readdir(this.root);
    } catch {
      return [];
    }
    for (const first of outer) {
      if (!/^[0-9a-f]{2}$/u.test(first)) continue;
      for (const second of await readdir(resolve(this.root, first)).catch(() => [])) {
        if (!/^[0-9a-f]{2}$/u.test(second)) continue;
        for (const name of await readdir(resolve(this.root, first, second)).catch(() => [])) {
          if (/^[0-9a-f]{64}$/u.test(name)) addresses.push(name);
        }
      }
    }
    return addresses.sort();
  }
}

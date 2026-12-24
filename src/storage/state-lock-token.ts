// The token of the store lock: `<pid>:boot=<boot id>:<nonce>`. A pid names a
// process only for one boot of the machine; after a restart the same pid can
// belong to an unrelated live process. The boot id in the token makes a lock
// of an earlier boot stale whatever its pid holds now. The boot id is opaque
// and no clock moves it. A token with no boot id, from an earlier build or a
// machine whose boot id cannot be read, keeps the pid check only.
// macOS states its boot id only through sysctl, and no source file may spawn
// a process. A boot time from the wall clock moves when the clock steps, so a
// live lock could look stale. On macOS the holder keeps a kernel lock on the
// file itself instead (lock-liveness.ts), and the token says so:
// `<pid>:flock=mac:<nonce>`.
// With a boot id, the token can also name the socket on which the holder
// listens (lock-liveness.ts): `<pid>:boot=<boot id>:live=<name>:<nonce>`.
import { readFile } from 'node:fs/promises';

// The one form of a boot id; the writer and the reader use it both.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TOKEN_BOOT = new RegExp(`^[1-9]\\d*:boot=(id${UUID}):`, 'u');
const TOKEN_LIVE = new RegExp(`^[1-9]\\d*:boot=id${UUID}:live=([0-9a-f]{16}):`, 'u');
const TOKEN_FLOCK = /^[1-9]\d*:flock=mac:/u;
const BOOT_ID = new RegExp(`^${UUID}$`, 'u');

export type LockToken = { readonly pid: number; readonly boot: string | null; readonly live?: string; readonly flock?: true };

export function lockToken(pid: number, boot: string | null, nonce: string, live: string | null = null): string {
  if (boot === null) return `${pid.toString()}:${nonce}`;
  return `${pid.toString()}:boot=${boot}:${live === null ? '' : `live=${live}:`}${nonce}`;
}

export function flockToken(pid: number, nonce: string): string {
  return `${pid.toString()}:flock=mac:${nonce}`;
}

export function parseLockToken(text: string): LockToken | undefined {
  const pid = /^([1-9]\d*):/u.exec(text)?.[1];
  if (pid === undefined) return undefined;
  if (TOKEN_FLOCK.test(text)) return { pid: Number(pid), boot: null, flock: true };
  const boot = TOKEN_BOOT.exec(text)?.[1] ?? null;
  const live = TOKEN_LIVE.exec(text)?.[1];
  return { pid: Number(pid), boot, ...(live === undefined ? {} : { live }) };
}

// True only when both boot ids are known and differ. An unknown boot is not
// proof, so the lock stays held while its pid is alive.
export function fromAnotherBoot(recorded: string | null, current: string | null): boolean {
  return recorded !== null && current !== null && recorded !== current;
}

// The boot id of this machine as a file states it: the Linux boot id.
export async function readSystemBootId(): Promise<string> {
  if (process.platform === 'linux') return readFile('/proc/sys/kernel/random/boot_id', 'utf8');
  throw new Error('This system states no boot id in a file.');
}

// The boot of this process, or null when the reader gives no valid id.
export async function currentBoot(read: () => Promise<string> = readSystemBootId): Promise<string | null> {
  const id = await read().then((text) => text.trim().toLowerCase(), () => '');
  return BOOT_ID.test(id) ? `id${id}` : null;
}

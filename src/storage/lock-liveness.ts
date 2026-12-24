// Whether the holder of a store lock still runs, when its pid cannot tell.
// Each container has its own pid 1, so on one volume the pid of a lock names
// a live process in every container: a killed container would refuse itself
// for ever, and two containers would look like one. The holder therefore
// listens on a socket beside the lock, and the lock names that socket. The
// kernel closes the socket with the process, also after a kill, so a refused
// connection proves that the holder is gone, and an accepted one that it
// runs, also when it is busy or paused. A path socket belongs to the file and
// not to a network, so another container on the same volume reaches it too.
// The proof holds for one kernel only: the caller compares the boot ids first.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { connect, createServer } from 'node:net';

const PROBE_TIMEOUT_MS = 1_000;
// A longer socket path is cut short on some systems, and then names another file.
const MAXIMUM_PATH_BYTES = 100;

export type Liveness = { readonly name: string; readonly close: () => Promise<void> };

export function livenessPath(lockPath: string, name: string): string {
  return `${lockPath}.${name}.sock`;
}

// 'gone' only when the kernel says that nothing listens. An absent socket or
// any other answer proves nothing.
export async function probeLiveness(lockPath: string, name: string): Promise<'alive' | 'gone' | 'unknown'> {
  return new Promise((done) => {
    const socket = connect(livenessPath(lockPath, name));
    const settle = (state: 'alive' | 'gone' | 'unknown'): void => {
      socket.destroy();
      done(state);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => settle('unknown'));
    socket.once('connect', () => settle('alive'));
    socket.once('error', (error) => settle((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'gone' : 'unknown'));
  });
}

// Null on a volume that supports no socket, or for a path that is too long:
// the lock then keeps the pid check only.
export async function listenForLock(lockPath: string): Promise<Liveness | null> {
  const name = randomBytes(8).toString('hex');
  const path = livenessPath(lockPath, name);
  if (Buffer.byteLength(path) > MAXIMUM_PATH_BYTES) return null;
  const server = createServer((socket) => socket.destroy());
  const close = async (): Promise<void> => {
    await new Promise<void>((done) => { server.close(() => done()); });
    await unlink(path).catch(() => undefined);
  };
  const listening = await new Promise<boolean>((done) => {
    server.on('error', () => done(false));
    server.listen(path, () => done(true));
  }).catch(() => false);
  if (!listening) return null;
  // The socket never keeps the process running.
  server.unref();
  if (await probeLiveness(lockPath, name) === 'alive') return { name, close };
  await close();
  return null;
}

// On macOS open() can take a kernel lock on the file in the same step (open(2):
// O_SHLOCK, O_EXLOCK). The kernel drops it with the process, also after a kill
// or a restart, so it needs no boot id. Only that Mac sees it: a container
// that shares the folder does not.
const O_SHLOCK = 0x10;
const O_EXLOCK = 0x20;

// A new file that this process holds until it closes the handle. Null on
// another system, or on a volume that keeps no such lock.
export async function createHeldFile(path: string): Promise<FileHandle | null> {
  if (process.platform !== 'darwin') return null;
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NONBLOCK | O_EXLOCK;
  const handle = await open(path, flags, 0o600).catch(() => null);
  if (handle === null) await unlink(path).catch(() => undefined);
  return handle;
}

// Whether a process of this Mac holds the file. 'gone' only when the kernel
// grants the lock, or when the file is gone.
export async function probeHeldFile(path: string): Promise<'alive' | 'gone' | 'unknown'> {
  if (process.platform !== 'darwin') return 'unknown';
  try {
    await (await open(path, constants.O_RDONLY | constants.O_NONBLOCK | O_SHLOCK)).close();
    return 'gone';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EAGAIN' ? 'alive' : code === 'ENOENT' ? 'gone' : 'unknown';
  }
}

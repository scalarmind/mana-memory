// Mana Memory: the admin socket of a running server. While `serve` owns the
// store, the command line reaches it here and does not open the store. The
// socket file sits in the private state directory with mode 0600, so only the
// person's own user can connect. One connection carries one command: a JSON
// line in, a JSON line out.
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';

export const ADMIN_SOCKET = 'admin.sock';
const MAXIMUM_REQUEST_BYTES = 1_024 * 1_024;
// A client sends its whole request within this time, or the server drops it.
const REQUEST_TIMEOUT_MS = 5_000;
// The server answers a command within this time, or the client gives up.
const ANSWER_TIMEOUT_MS = 120_000;

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

// The caller holds the store lock, so a socket that is there is left by a
// server that stopped. Any other file at that path is refused and kept.
// Commands run one at a time.
export async function startAdminSocket(input: {
  readonly root: string;
  readonly serve: (request: unknown) => Promise<unknown>;
  readonly requestTimeoutMs?: number;
}): Promise<{ readonly close: () => Promise<void> }> {
  const path = join(input.root, ADMIN_SOCKET);
  const left = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (left !== undefined && !left.isSocket()) throw new Error('The admin socket path holds a file that is not a socket.');
  if (left !== undefined) await unlink(path);
  let queue: Promise<unknown> = Promise.resolve();
  const open = new Set<Socket>();
  // The client ends its side after the request; the answer still goes back.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const reply = (body: object): void => { socket.end(`${JSON.stringify(body)}\n`); };
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    socket.setTimeout(input.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAXIMUM_REQUEST_BYTES) {
        reply({ ok: false, error: 'The admin request is too large.' });
        socket.destroySoon();
        return;
      }
      chunks.push(chunk);
    });
    socket.on('end', () => {
      if (size > MAXIMUM_REQUEST_BYTES) return;
      // The request is whole; the command may take longer than the request did.
      socket.setTimeout(0);
      const next = queue.then(async () => input.serve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown));
      queue = next.catch(() => undefined);
      next.then(
        (result) => reply({ ok: true, result }),
        (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : 'The admin command failed.' }),
      );
    });
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(path, () => done());
  });
  await chmod(path, 0o600);
  // A half-open connection would keep the server from closing.
  return {
    close: async () => new Promise<void>((done) => {
      server.close(() => done());
      for (const socket of open) socket.destroy();
    }),
  };
}

// The answer of the running server, or undefined when no server runs. A
// socket path that is not this user's socket is refused, never skipped.
export async function requestAdminSocket(
  root: string,
  request: object,
  answerTimeoutMs: number = ANSWER_TIMEOUT_MS,
): Promise<{ readonly result: unknown } | undefined> {
  const path = join(root, ADMIN_SOCKET);
  const info = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (info === undefined) return undefined;
  const uid = process.getuid?.();
  if (!info.isSocket() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error('The admin socket of the store is not a private socket of this user.');
  }
  return new Promise((resolveAnswer, rejectAnswer) => {
    const socket = createConnection(path);
    const chunks: Buffer[] = [];
    let connected = false;
    socket.once('connect', () => {
      connected = true;
      socket.end(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    // The server keeps the command after the client stops waiting, so the
    // command can still finish. An agent added then has a token never shown.
    socket.setTimeout(answerTimeoutMs, () => {
      socket.destroy();
      rejectAnswer(new Error('The running Mana Memory server did not answer in time. The command can still finish there: check its result before you run it again. After agent add, remove the agent and add it again.'));
    });
    socket.once('error', (error) => {
      // A socket that no server listens on is left by a server that stopped.
      if (!connected && (errorCode(error) === 'ECONNREFUSED' || errorCode(error) === 'ENOENT')) resolveAnswer(undefined);
      else rejectAnswer(error);
    });
    socket.once('end', () => {
      try {
        const answer = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ok?: unknown; result?: unknown; error?: unknown };
        if (answer.ok === true) resolveAnswer({ result: answer.result });
        else rejectAnswer(new Error(typeof answer.error === 'string' ? answer.error : 'The admin command failed.'));
      } catch {
        rejectAnswer(new Error('The running Mana Memory server gave no valid answer.'));
      }
    });
  });
}

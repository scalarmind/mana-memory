// Mana Memory: a clear refusal for a store of another PostgreSQL version.
// PGlite opens only the data of its own PostgreSQL major version, and it then
// fails with a bare "PGlite failed to initialize properly". A store that an
// older release made (Mana Local 0.1.0 wrote PostgreSQL 18 data) is named as
// such, so the person knows to create a new store.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { shellWord } from '../mcp/connect-prompt.ts';

const OPEN_FAILURE = /PGlite failed to initialize/u;

// The PostgreSQL major version of the installed PGlite, read from an
// in-memory database. It runs only after a store failed to open.
export async function pgliteMajor(): Promise<string> {
  const { PGlite } = await import('@electric-sql/pglite');
  const database = new PGlite();
  try {
    const result = await database.query<{ readonly version: string }>("select current_setting('server_version_num') as version");
    const number = Number(result.rows[0]?.version);
    if (!Number.isInteger(number) || number < 10_000) throw new Error('PGlite returned no PostgreSQL version.');
    return String(Math.floor(number / 10_000));
  } finally {
    await database.close();
  }
}

// The refusal for the PG_VERSION text of a store, or null when the store holds
// the expected version.
export function storeVersionError(found: string, expected: string): string | null {
  const major = found.trim();
  if (major === expected) return null;
  const held = /^[0-9]{1,3}$/u.test(major) ? `PostgreSQL ${major} data` : 'data of an unknown PostgreSQL version';
  return `This store holds ${held}, and this release uses PostgreSQL ${expected}: it cannot open the store. `
    + 'A store from Mana Local 0.1.0 holds PostgreSQL 18 data. '
    + 'Create a new store in another folder: mana init --state <folder>.';
}

// A store that a person put back by hand, with `cp -R` or `docker compose cp`,
// has other rights or another owner. The next step repairs exactly that.
const RIGHTS = /^The state directory (?:must not grant access to group or other users|(belongs to another user))\.$/u;

function rightsStep(stateDirectory: string, message: string, inContainer: boolean): string | null {
  const found = RIGHTS.exec(message);
  if (found === null) return null;
  const folder = shellWord(stateDirectory);
  if (inContainer) {
    // A copy of a running store holds its lock too. A server that started before the
    // rights changed can still hold the store, so it stops first.
    return `docker compose stop && docker compose run --rm --user root --entrypoint sh mana -c "chown -R node:node ${folder} && chmod 700 ${folder} && rm -f ${folder}/pglite.mana.lock" && docker compose up -d --wait`;
  }
  return found[1] === undefined ? `chmod 700 ${folder}` : `sudo chown -R "$(id -un)" ${folder}`;
}

// The error to show for a failure of a command on the store: a clear refusal
// when PGlite could not open a store of another PostgreSQL version, the next
// step when the rights of the folder are wrong, else the failure itself.
export async function explainStoreFailure(
  stateDirectory: string | undefined,
  error: unknown,
  readMajor: () => Promise<string> = pgliteMajor,
  inContainer: boolean = process.env['MANA_IN_CONTAINER'] === '1',
): Promise<unknown> {
  const step = stateDirectory === undefined || !(error instanceof Error) ? null : rightsStep(stateDirectory, error.message, inContainer);
  if (step !== null) return new Error(`${(error as Error).message} Next: ${step}`);
  if (stateDirectory === undefined || !(error instanceof Error) || !OPEN_FAILURE.test(error.message)) return error;
  let found: string;
  try {
    found = await readFile(join(stateDirectory, 'pglite', 'PG_VERSION'), 'utf8');
  } catch {
    return error;
  }
  const refusal = storeVersionError(found, await readMajor());
  return refusal === null ? error : new Error(refusal);
}

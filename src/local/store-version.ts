// Mana Memory: a clear refusal for a store of another PostgreSQL version.
// PGlite opens only the data of its own PostgreSQL major version, and it then
// fails with a bare "PGlite failed to initialize properly". A store that an
// older release made (Mana Local 0.1.0 wrote PostgreSQL 18 data) is named as
// such, so the person knows to create a new store.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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

// The error to show for a failure of a command on the store: a clear refusal
// when PGlite could not open a store of another PostgreSQL version, else the
// failure itself.
export async function explainStoreFailure(
  stateDirectory: string | undefined,
  error: unknown,
  readMajor: () => Promise<string> = pgliteMajor,
): Promise<unknown> {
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

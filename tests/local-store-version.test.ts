import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';
import { explainStoreFailure, pgliteMajor, storeVersionError } from '../src/local/store-version.ts';

async function folder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-version-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  return stateDirectory;
}

test('A store version refusal names the found and the expected PostgreSQL versions.', () => {
  assert.equal(storeVersionError('19\n', '19'), null);
  assert.match(storeVersionError('18\n', '19') ?? '', /PostgreSQL 18 data, and this release uses PostgreSQL 19/u);
  assert.match(storeVersionError('not a version', '19') ?? '', /unknown PostgreSQL version/u);
  assert.match(storeVersionError('', '19') ?? '', /unknown PostgreSQL version/u);
});

test('A failure that is not a PGlite open failure stays as it is.', async (t) => {
  const stateDirectory = await folder(t);
  const failure = new Error('The --key option is required.');
  assert.equal(await explainStoreFailure(stateDirectory, failure, async () => '19'), failure);
  const unknownFolder = new Error('PGlite failed to initialize properly');
  assert.equal(await explainStoreFailure(undefined, unknownFolder, async () => '19'), unknownFolder);
  const open = new Error('PGlite failed to initialize properly');
  assert.equal(await explainStoreFailure(stateDirectory, open, async () => '19'), open, 'no PG_VERSION: the failure stays');
});

test('A store with the wrong rights or owner is refused with the command that repairs it.', async (t) => {
  const stateDirectory = await folder(t);
  const errors: string[] = [];
  const run = async (...args: string[]) => main([...args, '--state', stateDirectory], {}, { log: () => {}, error: (line) => { errors.push(line); } });
  assert.equal(await run('init'), 0);
  // As `cp -R` leaves a copy.
  await chmod(stateDirectory, 0o755);
  assert.equal(await run('memory', 'list'), 1);
  assert.deepEqual(errors, [`The state directory must not grant access to group or other users. Next: chmod 700 ${stateDirectory}`]);
  await chmod(stateDirectory, 0o700);
  assert.equal(await run('memory', 'list'), 0);
  const other = new Error('The state directory belongs to another user.');
  const explained = async (inContainer: boolean) => (await explainStoreFailure('/data/my store', other, async () => '19', inContainer) as Error).message;
  assert.equal(await explained(false), `The state directory belongs to another user. Next: sudo chown -R "$(id -un)" '/data/my store'`);
  assert.match(await explained(true), /Next: docker compose stop && docker compose run --rm --user root --entrypoint sh mana -c "chown -R node:node .+ && rm -f .+\/pglite\.mana\.lock" && docker compose up -d --wait$/u);
});

test('A new store holds the PostgreSQL major version of the installed PGlite.', async (t) => {
  const stateDirectory = await folder(t);
  assert.equal(await main(['init', '--state', stateDirectory], {}, { log: () => {}, error: () => {} }), 0);
  assert.equal((await readFile(join(stateDirectory, 'pglite', 'PG_VERSION'), 'utf8')).trim(), await pgliteMajor());
});

// A failed PGlite open sets the exit code of its process, so the command runs
// in a child process, as a person runs it.
test('A command on a store of an older PostgreSQL version fails with a refusal that names it.', async (t) => {
  const stateDirectory = await folder(t);
  const older = String(Number(await pgliteMajor()) - 1);
  await mkdir(join(stateDirectory, 'pglite'), { recursive: true, mode: 0o700 });
  await writeFile(join(stateDirectory, 'pglite', 'PG_VERSION'), `${older}\n`);
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  for (const command of [['memory', 'list'], ['search', 'anything']]) {
    const run = spawnSync(process.execPath, [cli, ...command, '--state', stateDirectory], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '' } });
    assert.equal(run.status, 1, command.join(' '));
    assert.match(run.stderr, new RegExp(`This store holds PostgreSQL ${older} data`, 'u'), command.join(' '));
  }
  assert.equal((await readFile(join(stateDirectory, 'pglite', 'PG_VERSION'), 'utf8')).trim(), older);
});

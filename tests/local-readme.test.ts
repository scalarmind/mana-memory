// The commands of the README and of the guides in docs/, as a person uses them: a whole block pasted in an
// interactive shell. A Mac zsh does not read "#" as a comment there, and a shell
// goes on with the next line after one that failed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PAGES = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', ...(await readdir(join(ROOT, 'docs'))).map((name) => `docs/${name}`)];
const pages = new Map(await Promise.all(PAGES.map(async (name) => [name, await readFile(join(ROOT, name), 'utf8')] as const)));
const commands = (page: string): string[] => [...page.matchAll(/^( *)```sh\n([\s\S]*?)^ *```$/gmu)].map((found) => (found[2] as string).replaceAll(new RegExp(`^${found[1]}`, 'gmu'), ''));
const blocks = [...pages.values()].flatMap(commands);
const inBackup = commands(pages.get('docs/backup.md') as string);
const SHELLS = ([['zsh', '-f', '-i'], ['bash', '--noprofile', '--norc', '-i']] as const).filter(([shell]) => spawnSync(shell, ['-c', ':']).status === 0);

test('Each block of commands has no comment and is one command, so it stops at the first failure.', () => {
  assert.ok(blocks.length > 15, String(blocks.length));
  for (const block of blocks) {
    assert.doesNotMatch(block, /(?:^|\s)#/mu, block);
    const lines = block.trim().replaceAll('\\\n', ' ').split('\n');
    // The loop over a folder of notes names each note that it could not store.
    if (/^for [\s\S]*^done$/mu.test(block)) continue;
    assert.equal(lines.length, 1, block);
    assert.doesNotMatch(lines[0] as string, /;/u, block);
  }
});

// The name that GitHub gives a heading in an address.
const anchors = (page: string): string[] => [...page.replaceAll(/^ *```[\s\S]*?^ *```$/gmu, '').matchAll(/^#+ (.+)$/gmu)]
  .map((found) => (found[1] as string).toLowerCase().replaceAll(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));

test('Each link and each picture of the README and of the guides leads to a file and a heading that exist.', async () => {
  let seen = 0;
  for (const [name, page] of pages) {
    for (const found of page.matchAll(/\]\(([^)\s]+)\)|(?:src|srcset|href)="([^"]+)"/gu)) {
      const link = (found[1] ?? found[2]) as string;
      if (/^https?:/u.test(link)) continue;
      const [path, heading] = link.split('#') as [string, string | undefined];
      const to = path === '' ? name : join(dirname(name), path);
      assert.ok((await stat(join(ROOT, to))).isFile(), `${name}: ${link}`);
      if (heading !== undefined) assert.ok(anchors(pages.get(to) as string).includes(heading), `${name}: ${link}`);
      seen += 1;
    }
  }
  assert.ok(seen > 40, String(seen));
});

// The words that a command prints, after a prompt or not, and not the command itself.
const COMPLETE = /(?:^|\$ )The backup is complete: .*mana-backup\.tgz$/mu;

// A home with a store of two notes and an earlier backup that holds one. `docker`
// is a script: "compose run ... mana <command>" runs the command here, on the store
// of this home, as the container does on the store of the volume.
async function home(t: TestContext) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-readme-')));
  t.after(async () => rm(folder, { recursive: true, force: true }));
  const bin = join(folder, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'docker'), `#!/bin/sh\ncase "$*" in *"-T mana store "*) while [ "$1" != mana ]; do shift; done; shift; MANA_IN_CONTAINER=1 exec "${process.execPath}" src/cli.ts "$@";; esac\necho "$*" >> "$HOME/docker.log"\n`, { mode: 0o755 });
  const environment = { HOME: folder, PATH: `${bin}:${join(process.execPath, '..')}:${process.env['PATH']}`, TMPDIR: tmpdir(), PS1: '$ ' };
  const run = async (command: string, args: readonly string[], input = '') => {
    const child = spawn(command, args, { cwd: ROOT, env: environment, stdio: 'pipe' });
    let said = '';
    for (const from of [child.stdout, child.stderr]) from.on('data', (chunk: Buffer) => { said += chunk.toString(); });
    child.stdin.end(input);
    const [code] = await once(child, 'close') as [number | null];
    return { code, said };
  };
  const mana = async (...args: string[]) => {
    const { code, said } = await run(process.execPath, ['src/cli.ts', ...args]);
    assert.equal(code, 0, said);
    return said;
  };
  await mana('init');
  await mana('remember', '--key', 'note/old', '--text', 'The old note.');
  await mana('store', 'backup', join(folder, 'mana-backup.tgz'));
  await mana('remember', '--key', 'note/new', '--text', 'The new note.');
  return {
    folder, mana,
    paste: async ([shell, ...args]: readonly [string, ...string[]], block: string) => (await run(shell, args, block)).said,
    keys: async (...state: string[]) => (await mana('memory', 'list', ...state)).trim().split('\n').map((line) => line.split('\t')[0]).sort(),
  };
}

for (const [way, isDocker] of [['with Docker', true], ['without Docker', false]] as const) {
  test(`The commands of the backup and of the restore do what the README says, ${way}.`, async (t) => {
    const mine = inBackup.filter((block) => block.includes('docker') === isDocker);
    assert.equal(mine.length, 2);
    const [backup, restore] = mine as [string, string];
    for (const shell of SHELLS) {
      const { folder, paste, keys, mana } = await home(t);
      const file = join(folder, 'mana-backup.tgz');
      const earlier = await readFile(file);
      // The first step of the backup fails: another program holds the store.
      const holder = spawn(process.execPath, ['src/cli.ts', 'store', 'backup', '--state', join(folder, '.mana-memory')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
      await once(holder.stdout, 'readable');
      const refused = await paste(shell, backup);
      assert.match(refused, /No backup was made/u);
      assert.doesNotMatch(refused, COMPLETE);
      assert.deepEqual(await readFile(file), earlier);
      assert.match(await paste(shell, restore), /Nothing was put back/u);
      holder.stdout.resume();
      await once(holder, 'close');
      assert.deepEqual(await keys(), ['note/new', 'note/old']);

      const made = await paste(shell, backup);
      assert.match(made, COMPLETE);
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.deepEqual((await readdir(folder)).filter((name) => name.startsWith('mana-backup')), ['mana-backup.tgz']);
      await mana('remember', '--key', 'note/later', '--text', 'The later note.');
      const back = await paste(shell, restore);
      assert.deepEqual(await keys(), ['note/new', 'note/old'], back);
      const aside = /The store that you had until now is in (.*)\.$/mu.exec(back)?.[1] as string;
      assert.deepEqual(await keys('--state', aside), ['note/later', 'note/new', 'note/old']);
      if (isDocker) assert.equal((await readFile(join(folder, 'docker.log'), 'utf8')).trim().split('\n').at(-1), 'compose up -d --wait');

      // No file to put back: the store stays.
      await rm(file);
      await paste(shell, restore);
      assert.deepEqual(await keys(), ['note/new', 'note/old']);
    }
  });
}

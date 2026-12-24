import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { foldName } from '../src/knowledge/mirror-place.ts';
import { openMirrorFolder, writeMirrorTree, type MirrorOverwrite } from '../src/knowledge/mirror-tree.ts';
import { MIRROR_MANIFEST } from '../src/knowledge/mirror.ts';

const files = (entries: Readonly<Record<string, string>>) => Object.entries(entries).map(([path, content]) => ({ path, content }));

async function folder(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'mana-tree-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const write = async (entries: Readonly<Record<string, string>>, options: { overwrite?: MirrorOverwrite; store?: string; trustManifest?: boolean; between?: (path: string) => Promise<void> } = {}) => {
    const { overwrite = 'never', store, trustManifest, between } = options;
    const named = store === undefined ? {} : { store };
    const opened = await openMirrorFolder({ directory, create: false, ...named });
    return writeMirrorTree({ ...opened, ...named, files: files(entries), overwrite, ...(trustManifest === undefined ? {} : { trustManifest }), ...(between === undefined ? {} : { between }) });
  };
  const text = (path: string) => readFile(join(directory, path), 'utf8');
  return { directory, write, text };
}

test('A file that the person changed is kept, on an update and on a removal, and an unchanged one follows the store.', async (t) => {
  const { directory, write, text } = await folder(t);
  assert.deepEqual(await write({ 'a/one.md': '1', 'a/two.md': '1', 'three.md': '1' }), { written: 3, unchanged: 0, removed: 0, kept: [] });
  await writeFile(join(directory, 'a/one.md'), 'my words');
  await writeFile(join(directory, 'three.md'), 'my words');
  assert.deepEqual(await write({ 'a/one.md': '2', 'a/two.md': '2' }), {
    written: 1, unchanged: 0, removed: 0, kept: [{ path: 'a/one.md', reason: 'edited' }, { path: 'three.md', reason: 'edited' }],
  });
  assert.deepEqual([await text('a/one.md'), await text('a/two.md'), await text('three.md')], ['my words', '2', 'my words']);
  // The person deletes their copy: the next export writes the current one.
  await rm(join(directory, 'a/one.md'));
  assert.equal((await write({ 'a/one.md': '2', 'a/two.md': '2' })).written, 1);
  assert.equal(await text('a/one.md'), '2');
  // The tenant export writes over its own changed files, as before.
  await writeFile(join(directory, 'a/one.md'), 'edited');
  assert.deepEqual((await write({ 'a/one.md': '2', 'a/two.md': '2' }, { overwrite: 'edited' })).kept, []);
  assert.equal(await text('a/one.md'), '2');
});

test('A file or a link that Mana did not write is never written over, followed, or removed.', async (t) => {
  const { directory, write, text } = await folder(t);
  const outside = await mkdtemp(join(tmpdir(), 'mana-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await write({ 'note/one.md': '1' });
  await writeFile(join(directory, 'note/two.md'), 'mine');
  await symlink(outside, join(directory, 'linked'));
  await writeFile(join(outside, 'x.md'), 'outside');
  await symlink(join(outside, 'x.md'), join(directory, 'file.md'));
  await writeFile(join(directory, 'plain'), 'a file where a folder must be');
  const wrote = await write({ 'note/one.md': '1', 'note/two.md': '2', 'linked/x.md': '2', 'file.md': '2', 'plain/x.md': '2' });
  assert.deepEqual(wrote.kept.map((kept) => [kept.path, kept.reason]), [
    ['note/two.md', 'not_mana'], ['linked/x.md', 'not_mana'], ['file.md', 'not_mana'], ['plain/x.md', 'not_mana'],
  ]);
  assert.equal(await text('note/two.md'), 'mine');
  assert.equal(await readFile(join(outside, 'x.md'), 'utf8'), 'outside');
  // Even the same text stays the person's: a later removal does not reach it.
  await writeFile(join(directory, 'same.md'), 'same');
  await write({ 'note/one.md': '1', 'same.md': 'same' });
  await write({});
  assert.deepEqual((await readdir(directory)).sort(), [MIRROR_MANIFEST, 'file.md', 'linked', 'note', 'plain', 'same.md']);
  assert.deepEqual(await readdir(join(directory, 'note')), ['two.md']);
  // A manifest that names a file behind a link removes nothing there (#716).
  await writeFile(join(directory, MIRROR_MANIFEST), JSON.stringify({ version: 1, files: ['linked/x.md', 'file.md'] }));
  await write({}, { overwrite: 'any' });
  assert.equal(await readFile(join(outside, 'x.md'), 'utf8'), 'outside');
  assert.ok((await lstat(join(directory, 'file.md'))).isSymbolicLink());
});

test('An export that stops in the middle goes on at the next one, and leaves no part behind.', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes into a read-only folder');
  const { directory, write, text } = await folder(t);
  await write({ 'a/one.md': '1', 'b/one.md': '1', 'gone.md': '1' });
  await chmod(join(directory, 'b'), 0o500);
  await assert.rejects(write({ 'a/one.md': '2', 'b/one.md': '2', 'b/two.md': '2' }), /EACCES/u);
  assert.equal(await text('a/one.md'), '2');
  assert.equal(await text('b/one.md'), '1');
  const stopped = JSON.parse(await text(MIRROR_MANIFEST)) as { pending: object };
  assert.deepEqual(Object.keys(stopped.pending), ['a/one.md', 'b/one.md', 'b/two.md']);
  await chmod(join(directory, 'b'), 0o700);
  // The store moved on: the file of the stopped export is still Mana's.
  assert.deepEqual(await write({ 'a/one.md': '3', 'b/one.md': '3' }), { written: 2, unchanged: 0, removed: 1, kept: [] });
  assert.deepEqual((await readdir(directory)).sort(), [MIRROR_MANIFEST, 'a', 'b']);
  assert.equal('pending' in (JSON.parse(await text(MIRROR_MANIFEST)) as object), false);
});

test('A first export that stopped is taken up at the next one, and its record gone means a refusal.', async (t) => {
  const { directory, write, text } = await folder(t);
  // What a first export leaves when it stops after its first file.
  await writeFile(join(directory, 'one.md'), '1');
  await writeFile(join(directory, 'notes.md'), 'mine');
  const hash = createHash('sha256').update('1').digest('hex');
  await writeFile(join(directory, MIRROR_MANIFEST), JSON.stringify({ version: 2, files: {}, pending: { 'one.md': hash, 'two.md': hash } }));
  assert.deepEqual(await write({ 'one.md': '1', 'two.md': '1' }), { written: 1, unchanged: 1, removed: 0, kept: [] });
  assert.equal(await text('notes.md'), 'mine');
  await rm(join(directory, MIRROR_MANIFEST));
  await assert.rejects(write({ 'one.md': '1' }), /is not empty and has no/u);
});

test('A name that needs another file as its folder is kept out, and the rest is written.', async (t) => {
  const { write, text } = await folder(t);
  const wrote = await write({ 'a.md': '1', 'a.md/b.md': '1', 'c.md': '1' });
  assert.deepEqual([wrote.written, wrote.kept], [2, [{ path: 'a.md/b.md', reason: 'not_mana' }]]);
  assert.equal(await text('a.md'), '1');
});

test('Two stores never share one folder.', async (t) => {
  const { write, text } = await folder(t);
  await write({ 'one.md': '1' }, { store: 'store-a' });
  await assert.rejects(write({}, { store: 'store-b' }), /another Mana store/u);
  await assert.rejects(write({}), /another Mana store/u);
  assert.equal(await text('one.md'), '1');
});

test('With a trusted manifest, a file that is there is not read, and a deleted one comes back.', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads every file');
  const { directory, write, text } = await folder(t);
  await write({ 'one.md': '1', 'two.md': '1' });
  await chmod(join(directory, 'one.md'), 0o000);
  await rm(join(directory, 'two.md'));
  assert.deepEqual(await write({ 'one.md': '1', 'two.md': '1' }, { trustManifest: true }), { written: 1, unchanged: 1, removed: 0, kept: [] });
  assert.equal(await text('two.md'), '1');
});

// The text of each file under a folder, links not followed.
async function texts(directory: string): Promise<Record<string, string>> {
  const found = await readdir(directory, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(found.filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map(async (entry) => [join(entry.parentPath, entry.name).slice(directory.length + 1), await readFile(join(entry.parentPath, entry.name), 'utf8')])));
}

// #1297: on a Mac disk, `ideas.md` and `Ideas.md` are one file.
test('A file or a folder whose name differs in case or accents only is in the way, and stays.', async (t) => {
  const { directory, write } = await folder(t);
  await write({ 'first.md': '1' });
  await writeFile(join(directory, 'Ideas.md'), 'my ideas');
  await mkdir(join(directory, 'Projects'));
  await writeFile(join(directory, 'Projects/Plan.md'), 'my plan');
  // The Kelvin sign and the long s are a k and an s for a Mac disk.
  await writeFile(join(directory, '\u212Aeys.md'), 'my keys');
  const wrote = await write({ 'first.md': '1', 'ideas.md': 'agent', 'projects/plan.md': 'agent', 'projects/new.md': 'agent', 'keys.md': 'agent' });
  assert.deepEqual(wrote.kept.map((kept) => [kept.path, kept.reason]), [
    ['ideas.md', 'not_mana'], ['projects/plan.md', 'not_mana'], ['projects/new.md', 'not_mana'], ['keys.md', 'not_mana'],
  ]);
  assert.equal(wrote.written, 0);
  assert.deepEqual(await texts(directory), { 'first.md': '1', 'Ideas.md': 'my ideas', 'Projects/Plan.md': 'my plan', '\u212Aeys.md': 'my keys' });
  // A later export that no longer holds the keys removes none of them.
  await write({ 'first.md': '1' });
  assert.equal(Object.keys(await texts(directory)).length, 4);
});

test('Names are compared without case and without the way an accent is stored.', () => {
  assert.equal(foldName('\u00C9t\u00E9.md'), foldName('e\u0301te\u0301.md'));
  assert.equal(foldName('\u212A'), 'k');
  assert.equal(foldName('\u017F'), 's');
  assert.notEqual(foldName('ideas.md'), foldName('idea.md'));
});

test('What another program puts in place between the check and the write is never written over or followed.', async (t) => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'mana-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'plan.md'), 'outside');
  const cases: [string, (directory: string, path: string) => Promise<void>][] = [
    ['a new file of the person', async (directory, path) => { await rm(join(directory, path), { force: true }); await writeFile(join(directory, path), 'mine'); }],
    ['a save of the person', async (directory, path) => { await writeFile(join(directory, path), 'mine'); }],
    ['a link to a file', async (directory, path) => { await rm(join(directory, path), { force: true }); await symlink(join(outside, 'plan.md'), join(directory, path)); }],
    ['a folder', async (directory, path) => { await rm(join(directory, path), { force: true }); await mkdir(join(directory, path)); await writeFile(join(directory, path, 'x'), 'mine'); }],
    ['a link in the place of the folder', async (directory) => { await rename(join(directory, 'work'), join(directory, 'moved')); await symlink(outside, join(directory, 'work')); }],
  ];
  for (const [name, attack] of cases) {
    // The file is new, is updated, or is removed when the attack comes.
    for (const [before, after] of [[{}, { 'work/plan.md': '2' }], [{ 'work/plan.md': '1' }, { 'work/plan.md': '2' }], [{ 'work/plan.md': '1' }, {}]] as [Record<string, string>, Record<string, string>][]) {
      const { directory, write } = await folder(t);
      await write({ 'work/other.md': '1', ...before });
      let done = false;
      const wrote = await write({ 'work/other.md': '1', ...after }, { between: async (path) => {
        if (path !== 'work/plan.md' || done) return;
        done = true;
        await attack(directory, path);
      } });
      const where = `${name}, ${JSON.stringify([before, after])}`;
      assert.equal(done, true, where);
      assert.deepEqual(await texts(outside), { 'plan.md': 'outside' }, where);
      assert.deepEqual(wrote.kept.map((kept) => kept.path), ['work/plan.md'], where);
      if (name !== 'a link in the place of the folder') {
        const held = await lstat(join(directory, 'work/plan.md'));
        if (name === 'a link to a file') assert.ok(held.isSymbolicLink(), where);
        else if (name === 'a folder') assert.equal(await readFile(join(directory, 'work/plan.md/x'), 'utf8'), 'mine', where);
        else assert.equal(await readFile(join(directory, 'work/plan.md'), 'utf8'), 'mine', where);
      }
      assert.equal((await readdir(directory)).includes('.mana-tmp'), false, where);
    }
  }
});

test('When its folder becomes a link in the middle, no file is made or removed in the other place.', async (t) => {
  // The other folder is empty, or holds a file with the very text of Mana.
  for (const there of [{}, { 'plan.md': '1' }] as Record<string, string>[]) {
    for (const after of [{ 'work/plan.md': '2' }, {}] as Record<string, string>[]) {
      const outside = await realpath(await mkdtemp(join(tmpdir(), 'mana-outside-')));
      t.after(() => rm(outside, { recursive: true, force: true }));
      for (const [name, value] of Object.entries(there)) await writeFile(join(outside, name), value);
      const { directory, write } = await folder(t);
      await write({ 'work/other.md': '1', 'work/plan.md': '1' });
      let done = false;
      const swap = async (path: string) => {
        if (path !== 'work/plan.md' || done) return;
        done = true;
        await rename(join(directory, 'work'), join(directory, 'moved'));
        await symlink(outside, join(directory, 'work'));
      };
      await write({ 'work/other.md': '1', ...after }, { between: swap });
      assert.equal(done, true);
      assert.deepEqual(await texts(outside), there, JSON.stringify([there, after]));
    }
  }
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'mana-outside-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const { directory, write } = await folder(t);
  await write({ 'work/other.md': '1' });
  const wrote = await write({ 'work/other.md': '1', 'work/new.md': '1' }, { between: async (path) => {
    if (path !== 'work/new.md') return;
    await rename(join(directory, 'work'), join(directory, 'moved'));
    await symlink(outside, join(directory, 'work'));
  } });
  assert.deepEqual([wrote.kept.map((kept) => kept.path), await readdir(outside)], [['work/new.md'], []]);
});

test('A long export does not lose what the person saves while it runs.', async (t) => {
  const { directory, write, text } = await folder(t);
  const all = (value: string) => Object.fromEntries(Array.from({ length: 40 }, (_value, index) => [`n/${String(index).padStart(2, '0')}.md`, value]));
  await write(all('1'));
  let first = true;
  const wrote = await write(all('2'), { between: async () => {
    if (!first) return;
    first = false;
    await writeFile(join(directory, 'n/39.md'), 'saved during the export');
  } });
  assert.deepEqual([wrote.written, wrote.kept], [39, [{ path: 'n/39.md', reason: 'edited' }]]);
  assert.equal(await text('n/39.md'), 'saved during the export');
});

test('A file of the person that a stopped export left aside is never deleted.', async (t) => {
  const { directory, write } = await folder(t);
  await write({ 'one.md': '1' });
  await mkdir(join(directory, '.mana-tmp'));
  const hash = createHash('sha256').update('1').digest('hex');
  await writeFile(join(directory, '.mana-tmp', `${hash}.${'a'.repeat(16)}.old`), 'of the person');
  await writeFile(join(directory, '.mana-tmp', `${hash}.${'b'.repeat(16)}.old`), '1');
  await writeFile(join(directory, '.mana-tmp', `${'c'.repeat(16)}.part`), 'half');
  await write({ 'one.md': '2' });
  assert.deepEqual(await readdir(join(directory, '.mana-tmp')), [`${hash}.${'a'.repeat(16)}.old`]);
});

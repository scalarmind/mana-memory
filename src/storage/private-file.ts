// A file only its owner reads, also when the path already exists (review of
// 2026-10-18: `writeFile` with a mode sets the mode only on a file it
// creates, so a second export over a 0644 file left every text readable).
// The text goes to a new file beside the target, opened with the private
// mode, and the rename replaces the target's directory entry: it never
// writes through an existing file or a link, and a target that another
// account owns in a sticky directory refuses the rename.
import { randomBytes } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

export async function writePrivateFile(path: string, text: string): Promise<void> {
  const target = resolve(path);
  const temporary = resolve(dirname(target), `.${basename(target)}.${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    // A partial copy of the texts never stays beside the target.
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

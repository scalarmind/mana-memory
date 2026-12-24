// Mana Memory: what a person types in the terminal, or pipes in.
import { createInterface } from 'node:readline/promises';
import { stdin, stderr } from 'node:process';

async function piped(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

// A secret: no key press is echoed, and it never comes from an argument,
// which other programs of the machine and the shell history could read.
export async function readHidden(question: string): Promise<string> {
  if (!stdin.isTTY) return piped();
  stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  try {
    return await new Promise<string>((done, fail) => {
      let typed = '';
      const read = (chunk: Buffer): void => {
        for (const key of chunk.toString('utf8')) {
          if (key === '\r' || key === '\n' || key === '\u0004') {
            stdin.off('data', read);
            done(typed);
            return;
          }
          if (key === '\u0003') {
            stdin.off('data', read);
            fail(new Error('Stopped. Nothing was stored.'));
            return;
          }
          typed = key === '\u007f' ? typed.slice(0, -1) : typed + key;
        }
      };
      stdin.on('data', read);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    stderr.write('\n');
  }
}

// An answer needs a person: with no terminal it is empty, so a script names
// its choice with a flag instead.
export async function readAnswer(question: string): Promise<string> {
  if (!stdin.isTTY) return '';
  const lines = createInterface({ input: stdin, output: stderr });
  try {
    return (await lines.question(question)).trim().toLowerCase();
  } finally {
    lines.close();
  }
}

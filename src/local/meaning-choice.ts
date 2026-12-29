// Mana Memory: which built-in model a store uses, in one small file beside the
// files of the models. The model that wrote the vectors of a store goes on
// serving it: another one takes its place only when the person asks for it, and
// only after it has read every memory.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseHandle } from '../storage/database.ts';
import { BUILT_IN_MODELS, GOOGLE, GRANITE, lacksMemory, modelFolders, replaceFile, type findModel, type ModelName } from './meaning-model.ts';

export type Choice = {
  // The model that the search asks.
  readonly now: ModelName;
  // The model that reads the memories to take its place.
  readonly next?: ModelName;
  // How often `next`, or else `now`, was started for the first time in this
  // store. It is here until that start ended well: a process that was ended for
  // its memory writes nothing more.
  readonly tries?: number;
  // Why the store has Granite and not the model of Google.
  readonly why?: string;
};

const fileOf = (stateRoot: string): string => join(stateRoot, 'models', 'choice.json');
const isName = (value: unknown): value is ModelName => typeof value === 'string' && Object.hasOwn(BUILT_IN_MODELS, value);

export async function readChoice(stateRoot: string): Promise<Choice | undefined> {
  try {
    const kept = JSON.parse(await readFile(fileOf(stateRoot), 'utf8')) as Record<string, unknown> | null;
    if (!isName(kept?.['now'])) return undefined;
    const { now, next, tries, why } = kept;
    return {
      now, ...(isName(next) && next !== now ? { next } : {}),
      ...(Number.isInteger(tries) ? { tries: Number(tries) } : {}), ...(typeof why === 'string' ? { why } : {}),
    };
  } catch { return undefined; /* Absent or damaged: the vectors say it. */ }
}

export async function writeChoice(stateRoot: string, choice: Choice): Promise<void> {
  await replaceFile(fileOf(stateRoot), JSON.stringify(choice));
}

export async function hasVectors(database: DatabaseHandle, name: ModelName): Promise<boolean> {
  const rows = await database.query('SELECT 1 FROM derived.embedding_document WHERE model = $1 LIMIT 1', [BUILT_IN_MODELS[name].id]);
  return rows.rows.length > 0;
}

// What a store with no choice takes, or undefined when no model is here. `open`
// reads its vectors: a store of an earlier version keeps the model that wrote
// them. Granite goes first, because a change deletes its vectors last.
export async function firstChoice(
  stateRoot: string, memory: number, find: typeof findModel, open?: <T>(action: (database: DatabaseHandle) => Promise<T>) => Promise<T>,
): Promise<Choice | undefined> {
  if (open !== undefined) {
    const wrote = await open(async (database) => await hasVectors(database, 'granite') ? 'granite' : await hasVectors(database, 'google') ? 'google' : undefined);
    if (wrote !== undefined) return { now: wrote };
  }
  const here = async (model: typeof GOOGLE | typeof GRANITE): Promise<boolean> => (await find(stateRoot, false, model.files, modelFolders(stateRoot, model))).folder !== undefined;
  if (!await here(GOOGLE)) return await here(GRANITE) ? { now: 'granite' } : undefined;
  // Nobody can say yet that this store has no vectors.
  if (open === undefined) return undefined;
  const why = lacksMemory(GOOGLE, memory);
  return why === undefined ? { now: 'google', tries: 0 } : { now: 'granite', why };
}

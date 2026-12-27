// Mana Memory: the settings of the store, in one private file of the state
// directory. A file that is not the expected shape is refused, never read as
// the defaults.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateFile } from '../storage/private-file.ts';

export type LocalSettings = {
  // Names this store in the folder it exports to, so no other store writes there.
  readonly storeId?: string;
  readonly exportFolder?: string;
  // Judged search, on only when the person turned it on.
  readonly judge?: 'typesafe';
  // Search by meaning, off only when the person turned it off.
  readonly meaning?: 'off';
};

const SETTINGS_FILE = 'settings.json';

function validSettings(value: unknown): value is LocalSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const held = value as Record<string, unknown>;
  return (held['storeId'] === undefined || (typeof held['storeId'] === 'string' && /^[0-9a-f]{32}$/u.test(held['storeId'])))
    && (held['exportFolder'] === undefined || (typeof held['exportFolder'] === 'string' && held['exportFolder'].startsWith('/')))
    && (held['judge'] === undefined || held['judge'] === 'typesafe')
    && (held['meaning'] === undefined || held['meaning'] === 'off');
}

export async function readSettings(stateRoot: string): Promise<LocalSettings> {
  let text: string;
  try {
    text = await readFile(join(stateRoot, SETTINGS_FILE), 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return {};
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  if (!validSettings(value)) throw new Error(`The settings file of the store is not valid: ${join(stateRoot, SETTINGS_FILE)}`);
  return value;
}

export async function writeSettings(stateRoot: string, settings: LocalSettings): Promise<void> {
  await writePrivateFile(join(stateRoot, SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`);
}

export function newStoreId(): string {
  return randomBytes(16).toString('hex');
}

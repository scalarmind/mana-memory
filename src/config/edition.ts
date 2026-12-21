// Company edition, step 3: MANA_EDITION names the edition of this process.
// Cloud is today's hosted service and the value when the key is unset; it
// never reads a licence. Company is one self-hosted installation: its plan is
// the licence with its seats, the Clerk billing webhook answers 404, there are
// no tenant rate windows, and a missing, bad or lapsed licence makes it
// read-only.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import type { KeyObject } from 'node:crypto';
import { holdRefuses } from '../audit/ledger-check.ts';
import { useWriteRefusal } from '../storage/database.ts';
import { checkLicence, licencePublicKey, licenceWriteMode, type LicenceCheck } from './licence.ts';

export type Edition = 'cloud' | 'company';

// Any value but cloud or company is a configuration error, never a default.
export function editionFrom(value: string | undefined): Edition {
  if (value === undefined || value === '' || value === 'cloud') return 'cloud';
  if (value === 'company') return 'company';
  throw new Error('MANA_EDITION must be cloud or company.');
}

export const LICENCE_READ_ONLY_MESSAGE = 'This Mana installation accepts no writes: its licence is missing, not valid, or expired. Reads continue.';

export class LicenceReadOnly extends Error {
  override readonly name = 'LicenceReadOnly';
  readonly code = 'LICENCE_READ_ONLY';
  constructor() {
    super(LICENCE_READ_ONLY_MESSAGE);
  }
}

// A call that records its refusals, so a route that turns a failed write
// into its own error still answers the licence refusal (the HTTP API).
const refusals = new AsyncLocalStorage<{ refused: boolean }>();

export async function withRefusalRecord<T>(action: () => Promise<T>): Promise<{ readonly value: T; readonly refused: boolean }> {
  const record = { refused: false };
  const value = await refusals.run(record, action).catch((error: unknown) => {
    if (record.refused) return null;
    throw error;
  });
  return { value: value as T, refused: record.refused };
}

// The refusal of one changing transaction. The events that a held tenant
// still records pass here too (holdRefuses: the bookkeeping of reads,
// sign-in, revocations), so reads, sign-in and narrowing access continue.
export function licenceRefusal(input: {
  readonly bytes: Uint8Array | null;
  readonly publicKey: KeyObject;
  readonly now: () => string;
}): (types: ReadonlySet<string>) => void {
  return (types) => {
    if (!holdRefuses(types)) return;
    const check = checkLicence({ bytes: input.bytes, now: input.now(), publicKey: input.publicKey });
    if (licenceWriteMode(check) === 'read_only') {
      const record = refusals.getStore();
      if (record !== undefined) record.refused = true;
      throw new LicenceReadOnly();
    }
  };
}

// The edition and the licence seats of this process. One install sets this
// and the write refusal together, so the plan and the refusal never come
// from two values. A process that installs nothing is cloud, the edition of
// an unset MANA_EDITION.
export type EditionSetting = { readonly edition: Edition; readonly seats: number | null };

const CLOUD: EditionSetting = Object.freeze({ edition: 'cloud', seats: null });
let installed: EditionSetting = CLOUD;

export function editionSetting(): EditionSetting {
  return installed;
}

export function installEdition(input: {
  readonly edition: Edition;
  readonly bytes: Uint8Array | null;
  readonly publicKey: KeyObject;
  readonly now: () => string;
}): LicenceCheck | null {
  if (input.edition === 'cloud') {
    installed = CLOUD;
    useWriteRefusal(null);
    return null;
  }
  const check = checkLicence({ bytes: input.bytes, now: input.now(), publicKey: input.publicKey });
  installed = { edition: 'company', seats: check.status === 'invalid' ? null : check.licence.seats };
  useWriteRefusal(licenceRefusal(input));
  return check;
}

// The process boundary: company mode reads the licence file once at start
// and checks it at each changing commit with the clock; cloud reads nothing.
// An unreadable file is no file.
export async function applyEdition(environment: Readonly<Record<string, string | undefined>>): Promise<LicenceCheck | null> {
  const edition = editionFrom(environment['MANA_EDITION']);
  const path = environment['MANA_LICENCE_FILE'];
  const bytes = edition === 'cloud' || path === undefined || path === '' ? null : await readFile(path).catch(() => null);
  const check = installEdition({ edition, bytes, publicKey: licencePublicKey(), now: () => new Date().toISOString() });
  if (check !== null) {
    process.stderr.write(`Mana company edition: licence ${check.status}${check.status === 'invalid' ? ` (${check.reason}), read-only` : ''}\n`);
  }
  return check;
}

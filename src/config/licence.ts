// Company edition, step 3: the licence of a self-hosted installation. A
// licence file is JSON with two fields: `payload`, the exact text of a JSON
// object { company, expires_at, seats }, and `signature`, the base64
// Ed25519 signature of the UTF-8 bytes of that text. Pure: the file bytes,
// the current time and the public key are inputs. Nothing here reads a file
// or a clock, and nothing here calls a network.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';

// The public key that verifies a production licence (SPKI DER, base64).
// Owner step: replace it with the public half of the production signing key.
// The private half of this key was not kept, so until then no licence
// verifies and a company installation runs read-only (fail closed).
export const LICENCE_PUBLIC_KEY = 'MCowBQYDK2VwAyEA0HyBKyko4azNbwgDejsaLxBLL/l6OfqcoVsfgW9EGFI=';

// After its expiry a licence keeps the installation writable for 14 days.
export const LICENCE_GRACE_MS = 14 * 24 * 60 * 60 * 1_000;

export type Licence = {
  readonly company: string;
  readonly expiresAt: string;
  readonly seats: number;
};

export type LicenceCheck =
  | { readonly status: 'valid'; readonly licence: Licence }
  | { readonly status: 'expired_within_grace'; readonly licence: Licence; readonly graceEndsAt: string }
  | { readonly status: 'invalid'; readonly reason: 'absent' | 'malformed' | 'signature' | 'expired' };

export function licencePublicKey(spkiBase64: string = LICENCE_PUBLIC_KEY): KeyObject {
  return createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PAYLOAD_KEYS = ['company', 'expires_at', 'seats'];
const EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

// An unknown key, a missing key or a value of the wrong shape is malformed.
function licenceFrom(value: unknown): Licence | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== PAYLOAD_KEYS.length || keys.some((key, index) => key !== PAYLOAD_KEYS[index])) return null;
  const { company, expires_at: expiresAt, seats } = value;
  if (typeof company !== 'string' || company.trim() === '' || company.length > 200) return null;
  // An instant with Z or an explicit offset: a bare local time is refused.
  if (typeof expiresAt !== 'string' || !EXPIRY.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) return null;
  if (typeof seats !== 'number' || !Number.isInteger(seats) || seats < 1) return null;
  return { company, expiresAt: new Date(expiresAt).toISOString(), seats };
}

export function checkLicence(input: {
  readonly bytes: Uint8Array | null;
  readonly now: string;
  readonly publicKey: KeyObject;
}): LicenceCheck {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new Error('The licence check instant is not valid.');
  if (input.bytes === null) return { status: 'invalid', reason: 'absent' };
  const file = parseJson(Buffer.from(input.bytes).toString('utf8'));
  if (!isRecord(file) || Object.keys(file).length !== 2
    || typeof file['payload'] !== 'string' || typeof file['signature'] !== 'string') {
    return { status: 'invalid', reason: 'malformed' };
  }
  const signature = Buffer.from(file['signature'], 'base64');
  let signed = false;
  try {
    signed = verify(null, Buffer.from(file['payload'], 'utf8'), input.publicKey, signature);
  } catch { /* a signature of the wrong length is not a signature */ }
  if (!signed) return { status: 'invalid', reason: 'signature' };
  const licence = licenceFrom(parseJson(file['payload']));
  if (licence === null) return { status: 'invalid', reason: 'malformed' };
  const expiresMs = Date.parse(licence.expiresAt);
  if (nowMs < expiresMs) return { status: 'valid', licence };
  if (nowMs < expiresMs + LICENCE_GRACE_MS) {
    return { status: 'expired_within_grace', licence, graceEndsAt: new Date(expiresMs + LICENCE_GRACE_MS).toISOString() };
  }
  return { status: 'invalid', reason: 'expired' };
}

export type WriteMode = 'read_write' | 'read_only';

// A valid licence, or one in its grace, writes; any other check is read-only.
// Read-only never deletes or hides data: it refuses writes, and reads go on.
export function licenceWriteMode(check: LicenceCheck): WriteMode {
  return check.status === 'invalid' ? 'read_only' : 'read_write';
}

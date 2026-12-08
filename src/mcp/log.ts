// One operator log line for the hosted function (Moves 100, 104, 114). The
// subject names what happened and each field is `key=value` with whitespace
// collapsed, so a line stays one line and a filter on `Mana <subject>` finds
// every occurrence. A caller passes identifiers, hosts, and counts; a code, a
// token, a hash, an amount, or personal data is never a field.
import { randomUUID } from 'node:crypto';

export type OperatorLogFields = Readonly<Record<string, string | number | boolean | null>>;

const FIELD_VALUE_MAXIMUM_CHARACTERS = 120;

export function operatorLine(subject: string, fields: OperatorLogFields): string {
  const rendered = Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value).replace(/\s+/gu, '_').slice(0, FIELD_VALUE_MAXIMUM_CHARACTERS)}`)
    .join(' ');
  return `Mana ${subject}${rendered === '' ? '' : ` ${rendered}`}\n`;
}

export function writeOperatorLine(subject: string, fields: OperatorLogFields): void {
  process.stderr.write(operatorLine(subject, fields));
}

// The request id (Move 114): the Lambda stamps the platform's id on the
// incoming request, the gate echoes it on every response and names it in
// the request line, and a person quotes it to support. A value that is not
// one plain token is replaced, never trusted.
export const REQUEST_ID_HEADER = 'x-mana-request-id';
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,120}$/u;

export function acceptableRequestId(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && REQUEST_ID.test(value) ? value : null;
}

export function requestIdFor(headers: Headers): string {
  return acceptableRequestId(headers.get(REQUEST_ID_HEADER)) ?? randomUUID();
}

// The source address of a request (issue #42): the Lambda sets it from the
// platform's field and replaces any value a client sent under the same name,
// so only the platform names it. The registration limit counts by it. A
// value that is not one plain address is dropped.
export const SOURCE_ADDRESS_HEADER = 'x-mana-source-address';
const SOURCE_ADDRESS = /^[0-9A-Fa-f.:]{2,45}$/u;

export function acceptableSourceAddress(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && SOURCE_ADDRESS.test(value) ? value : null;
}

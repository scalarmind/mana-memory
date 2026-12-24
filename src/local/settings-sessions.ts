// Mana Memory: who may use the settings page. Any page or program of this
// machine can reach the port, so the page asks for proof that the person's
// own command line gave: `mana settings` prints a link with a ticket, which
// opens the page one time. The page then holds a session of its own. Both
// live in the memory of the server only, and the page sends its session in a
// header and never in a cookie, so no other page can use it.
import { createHash, randomBytes } from 'node:crypto';

const TICKET_MS = 5 * 60_000;
const SESSION_MS = 12 * 60 * 60_000;
const MAXIMUM_HELD = 50;

export class SettingsSessions {
  // By hash, so a lookup compares no secret text.
  readonly #tickets = new Map<string, number>();
  readonly #sessions = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  issueTicket(): string {
    return this.#issue(this.#tickets, TICKET_MS);
  }

  // The session of a ticket, one time; null for an unknown, used or old one.
  redeem(ticket: string): string | null {
    const key = hash(ticket);
    const valid = this.#valid(this.#tickets, key);
    this.#tickets.delete(key);
    return valid ? this.#issue(this.#sessions, SESSION_MS) : null;
  }

  holds(session: string | undefined): boolean {
    return session !== undefined && this.#valid(this.#sessions, hash(session));
  }

  #issue(held: Map<string, number>, life: number): string {
    for (const [key, end] of held) if (end <= this.#now()) held.delete(key);
    const oldest = held.keys().next().value;
    if (held.size >= MAXIMUM_HELD && oldest !== undefined) held.delete(oldest);
    const secret = randomBytes(32).toString('base64url');
    held.set(hash(secret), this.#now() + life);
    return secret;
  }

  #valid(held: ReadonlyMap<string, number>, key: string): boolean {
    const end = held.get(key);
    return end !== undefined && end > this.#now();
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

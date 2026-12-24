// Company edition (#1127, items 1 and 2): the address the HTTP MCP server
// binds and the Host headers it accepts. Pure functions; the process reads
// the environment and the command line at its boundary.
//
// The local origins always pass. MANA_ALLOWED_HOSTS adds exact host[:port]
// values, compared after lowercase. A bind to an address other than loopback
// needs that list, so a server that other machines can reach never runs
// with a Host check that refuses every name they use, and never with no
// stated name at all.

import { isIP } from 'node:net';

const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const IPV6_LITERAL = /^\[[0-9a-f:.]+\]$/u;

// One entry: a DNS name, an IPv4 address, or a bracketed IPv6 address, with
// an optional port from 1 through 65535. Anything else is refused.
function hostEntryIsValid(entry: string): boolean {
  const match = /^(.+?)(?::(\d{1,5}))?$/u.exec(entry);
  if (match === null) return false;
  const [, host = '', port] = match;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535 || port.startsWith('0'))) return false;
  if (IPV6_LITERAL.test(host)) return isIP(host.slice(1, -1)) === 6;
  return HOST_NAME.test(host) && host.length <= 253;
}

// The listed hosts, or a refusal that names the first bad entry. An empty
// entry, a wildcard, a scheme, or a path is not a host.
export function parseAllowedHosts(value: string): readonly string[] {
  const entries = value.split(',').map((entry) => entry.trim().toLowerCase());
  for (const entry of entries) {
    if (!hostEntryIsValid(entry)) {
      throw new Error(`MANA_ALLOWED_HOSTS must list exact host[:port] values; "${entry}" is not one.`);
    }
  }
  return [...new Set(entries)];
}

// The validator of the environment catalog: null for a valid list.
export function allowedHostsProblem(value: string): string | null {
  try {
    parseAllowedHosts(value);
    return null;
  } catch {
    return 'must list exact host[:port] values, comma-separated';
  }
}

// True for an address that only this machine reaches.
export function isLoopbackAddress(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host);
}

// The refusal of a bind address, or null. The address is an IP literal or
// localhost; a DNS name would bind whatever the resolver answers. An address
// other than loopback needs an allow-list.
export function bindRefusal(host: string, allowedHosts: readonly string[]): string | null {
  if (host !== 'localhost' && isIP(host) === 0) {
    return 'The --host option must be an IP address or localhost.';
  }
  if (!isLoopbackAddress(host) && allowedHosts.length === 0) {
    return `Mana refuses to bind ${host} without MANA_ALLOWED_HOSTS: list the host names that clients use.`;
  }
  return null;
}

// True when the Host header names a local origin on this port or a listed
// host. A missing header is refused.
export function hostHeaderAllowed(header: string | undefined, port: number, allowedHosts: readonly string[]): boolean {
  if (header === undefined) return false;
  const host = header.toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || allowedHosts.includes(host);
}

// Node.js 26.0 to 26.15.0 has a critical fault in JSON.parse (CVE-2026-143945): a
// program that may send JSON to this server could run code in it. 26.15.1 repairs
// it; Node.js 22 and 24 never had it. Test versions of 27 had it too, so no test
// version starts. The container brings its own Node.js.
const REPAIRED = [26, 15, 1] as const;

export function nodeFault(version: string): string | undefined {
  const parts = /^(\d+)\.(\d+)\.(\d+)/u.exec(version)?.slice(1).map(Number);
  if (parts === undefined) return `Node.js ${version} is unknown. Mana Memory needs 26.15.1 or later.`;
  if (version.includes('-')) return `Node.js ${version} is a test version. Mana Memory needs a release: 26.15.1 or later. Nothing was changed.`;
  const [major = 0, minor = 0, patch = 0] = parts;
  if (major !== REPAIRED[0]) return undefined;
  if (minor > REPAIRED[1] || (minor === REPAIRED[1] && patch >= REPAIRED[2])) return undefined;
  return `Node.js ${version} has a critical security fault (CVE-2026-143945). Install 26.15.1 or later, then run this again. Nothing was changed.`;
}

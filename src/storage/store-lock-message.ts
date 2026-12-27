// Mana Memory: this module stands in for a module of the hosted service.
// One session at a time opens the store; the next one reads this sentence.
export function storeOpenElsewhereMessage(pid: number | null): string {
  return `The Mana Memory store is open in another session (pid ${pid ?? 'unknown'}). Close it or use the running session. If it makes a backup, wait until it ends.`;
}

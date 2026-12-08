// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory keeps no external witness of its ledger. The local chain is
// verified after each write (storage/ledger-check.ts).
export type WitnessLockPeriod = never;

export function parseWitnessLockPeriods(_text: string): readonly WitnessLockPeriod[] {
  throw new Error('Mana Memory keeps no ledger witness.');
}

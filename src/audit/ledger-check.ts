// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the one name an open module imports. Mana Memory has no ledger hold,
// so a hold refuses every changing transaction (fail closed).
export function holdRefuses(_types: ReadonlySet<string> | null): boolean {
  return true;
}

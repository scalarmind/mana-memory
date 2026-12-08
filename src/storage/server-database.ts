// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory runs on the embedded database in its state directory.
export function openServerDatabase(_target: unknown, _tenantId: unknown): never {
  throw new Error('Mana Memory runs on its embedded database, not on a Postgres server.');
}

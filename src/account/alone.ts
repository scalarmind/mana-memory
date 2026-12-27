// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Each text of Mana Memory is written for one person already, so nothing here
// swaps the words of a team.
export const aloneSql = (): string => 'false';
export async function tenantIsAlone(_database: unknown): Promise<boolean> {
  return false;
}

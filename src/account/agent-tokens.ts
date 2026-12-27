// Mana Memory: this module stands in for a module of the hosted service.
// No grant here is minted from the grant of a person, so none ends with it.
export async function mintedGrantEnded(_database: unknown, _input: { readonly grantId: string; readonly principalId: string; readonly now: string }): Promise<boolean> {
  return false;
}

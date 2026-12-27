// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
export const MEMORY_SOURCE_TYPE = 'memory';

export function vaultSlug(name: string): string {
  const slug = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[-._]+|[-._]+$/gu, '').slice(0, 64);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(slug)) throw new Error('The vault name is not valid.');
  return slug;
}

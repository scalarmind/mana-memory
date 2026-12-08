// A unique violation (SQLSTATE 23505) on one named index. A caller uses it to
// read "another request wrote this row first" as an outcome, not as a fault.
// node-postgres gives the index name in `constraint`. PGlite gives it only in
// the message, between double quotes. When `constraint` is present, it is the
// authority, so a message that names the index in other text never matches.
// Any other value is not a unique violation on that index.
export function isUniqueViolation(error: unknown, index: string): boolean {
  if (typeof error !== 'object' || error === null || index === '') return false;
  const fields = error as { readonly code?: unknown; readonly constraint?: unknown; readonly message?: unknown };
  if (fields.code !== '23505') return false;
  if (typeof fields.constraint === 'string') return fields.constraint === index;
  return typeof fields.message === 'string' && fields.message.includes(`"${index}"`);
}

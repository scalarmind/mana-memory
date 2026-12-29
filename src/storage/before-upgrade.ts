// Mana Memory: this module stands in for a module of the hosted service.
// An earlier version cannot open a store after an upgrade, so the store is copied
// first. No command and no server opens a store in another way than through here.
import { dirname } from 'node:path';

export async function beforeUpgrade(target: string): Promise<void> {
  // store-copy.ts needs the lock of database.ts, which needs this module.
  const { copyBeforeUpgrade } = await import('../local/store-copy.ts');
  // Standard output can belong to an agent or to the answer of a command.
  process.stderr.write(`${await copyBeforeUpgrade(dirname(target))}\n`);
}

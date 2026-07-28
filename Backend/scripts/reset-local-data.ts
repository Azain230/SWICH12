/**
 * Reset the LOCAL SQLite database for a fresh end-to-end test.
 * Clears ALL merchant/workflow data but PRESERVES authentication (users + roles).
 * Never drops or recreates tables — only deletes rows. Operates on LOCAL_DB_PATH
 * only; it cannot touch production.
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const PRESERVE = new Set(['admin_users', 'user_roles']); // auth: users, roles, credentials, permissions

const dbPath = process.env.LOCAL_DB_PATH
  ? path.resolve(process.env.LOCAL_DB_PATH)
  : path.resolve(__dirname, '..', 'data', 'kyc-local.db');
const db = new DatabaseSync(dbPath);

const tables: string[] = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  .all()
  .map((r: any) => r.name);

const cleared: Array<{ table: string; deleted: number }> = [];
const preserved: Array<{ table: string; kept: number }> = [];

db.exec('PRAGMA foreign_keys = OFF;');
db.exec('BEGIN;');
try {
  for (const t of tables) {
    const before = (db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get() as any).c;
    if (PRESERVE.has(t)) {
      preserved.push({ table: t, kept: before });
    } else {
      db.exec(`DELETE FROM "${t}";`);
      cleared.push({ table: t, deleted: before });
    }
  }
  db.exec('COMMIT;');
} catch (e) {
  db.exec('ROLLBACK;');
  throw e;
}

// No AUTOINCREMENT columns exist (all PKs are GUID text), so there is no
// sqlite_sequence to reset; VACUUM compacts the file and resets internal counters.
db.exec('VACUUM;');

console.log('PRESERVED (auth):');
preserved.forEach((p) => console.log(`  ${p.table.padEnd(24)} kept ${p.kept}`));
console.log('CLEARED:');
cleared.forEach((c) => console.log(`  ${c.table.padEnd(24)} deleted ${c.deleted} → now 0`));

// Sanity: every non-preserved table is now empty.
const remaining = tables
  .filter((t) => !PRESERVE.has(t))
  .map((t) => ({ t, c: (db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get() as any).c }))
  .filter((x) => x.c > 0);
console.log(remaining.length === 0
  ? '✅ All non-auth tables are empty.'
  : `❌ Non-empty after reset: ${JSON.stringify(remaining)}`);
db.close();

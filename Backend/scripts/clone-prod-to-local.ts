/**
 * ONE-TIME production → local clone.
 *
 * Reads the production SQL Server database **read-only** (schema introspection via
 * INFORMATION_SCHEMA / sys catalogs + one `SELECT *` per table) and reconstructs an
 * equivalent local SQLite database that the app then uses for ALL reads and writes.
 *
 * This script is the ONLY code path that connects to production. It issues SELECTs
 * exclusively — no INSERT/UPDATE/DELETE/DDL ever touches production.
 *
 *   Prod connection : DB_SERVER / DB_USER / DB_PASSWORD / DB_NAME  (existing vars)
 *   Local target    : LOCAL_DB_PATH  (default Backend/data/kyc-local.db)
 *
 * Run:  npm run clone-db        (from Backend/, with the env files loaded)
 */
import mssql from 'mssql';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

function req(name: string): string {
  const v = process.env[name];
  if (!v) { console.error(`❌ Missing env var ${name}`); process.exit(1); }
  return v;
}

function parseServer(raw: string): { server: string; port?: number } {
  const [host, portText] = raw.split(',').map((s) => s.trim());
  if (!portText) return { server: host };
  return { server: host, port: Number(portText) };
}

// ── T-SQL type → SQLite storage class ───────────────────────────────────────
function sqliteType(dataType: string): string {
  const t = dataType.toLowerCase();
  if (['int', 'bigint', 'smallint', 'tinyint', 'bit'].includes(t)) return 'INTEGER';
  if (['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney'].includes(t)) return 'REAL';
  if (['binary', 'varbinary', 'image', 'rowversion', 'timestamp'].includes(t)) return 'BLOB';
  return 'TEXT'; // char/nchar/varchar/nvarchar/text/uniqueidentifier/date/datetime*/time/xml
}

// ── T-SQL column default → SQLite default (only the safe, known forms) ────────
function sqliteDefault(raw: string | null): string | null {
  if (!raw) return null;
  let d = raw.trim();
  while (d.startsWith('(') && d.endsWith(')')) d = d.slice(1, -1).trim(); // unwrap ((...))
  const low = d.toLowerCase();
  if (low.includes('newid') || low.includes('newsequentialid')) return '(lower(hex(randomblob(16))))';
  if (/getdate|getutcdate|sysdatetime|sysutcdatetime|current_timestamp/.test(low)) return 'CURRENT_TIMESTAMP';
  if (/^n?'.*'$/is.test(d)) return d.replace(/^N'/i, "'"); // string literal ('x' or N'x')
  if (/^-?\d+(\.\d+)?$/.test(d)) return d;                 // numeric literal
  return null; // anything exotic → let the app/clone supply the value explicitly
}

async function main() {
  const engine = 'mssql';
  const { server, port } = parseServer(req('DB_SERVER'));
  const prodCfg: any = {
    user: req('DB_USER'), password: req('DB_PASSWORD'), server,
    ...(port ? { port } : {}),
    database: process.env.DB_NAME || 'KYC',
    options: { encrypt: process.env.DB_ENCRYPT === 'true', trustServerCertificate: process.env.DB_TRUST_SERVER_CERT !== 'false' },
    requestTimeout: 120000,
  };
  void engine;

  const localPath = process.env.LOCAL_DB_PATH
    ? path.resolve(process.env.LOCAL_DB_PATH)
    : path.resolve(__dirname, '..', 'data', 'kyc-local.db');

  console.log(`→ Connecting to PRODUCTION (read-only): ${server}${port ? ',' + port : ''} / ${prodCfg.database}`);
  const prod = await mssql.connect(prodCfg);

  // Fresh local file each clone (dev DB is disposable; production is never touched).
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  if (fs.existsSync(localPath)) fs.rmSync(localPath);
  for (const ext of ['-wal', '-shm']) if (fs.existsSync(localPath + ext)) fs.rmSync(localPath + ext);
  const local = new DatabaseSync(localPath);
  local.exec('PRAGMA journal_mode = WAL;');
  local.exec('PRAGMA foreign_keys = OFF;');

  // 1) Tables
  const tables: string[] = (await prod.request().query(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE='BASE TABLE' AND TABLE_SCHEMA='dbo' ORDER BY TABLE_NAME`,
  )).recordset.map((r: any) => r.TABLE_NAME);
  console.log(`→ ${tables.length} tables: ${tables.join(', ')}`);

  // 2) Schema per table
  for (const table of tables) {
    const cols = (await prod.request().input('t', mssql.NVarChar, table).query(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT
       FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t ORDER BY ORDINAL_POSITION`,
    )).recordset;
    const pk = (await prod.request().input('t', mssql.NVarChar, table).query(
      `SELECT kcu.COLUMN_NAME
       FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
       JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu ON tc.CONSTRAINT_NAME=kcu.CONSTRAINT_NAME
       WHERE tc.CONSTRAINT_TYPE='PRIMARY KEY' AND tc.TABLE_NAME=@t
       ORDER BY kcu.ORDINAL_POSITION`,
    )).recordset.map((r: any) => r.COLUMN_NAME);

    const defs = cols.map((c: any) => {
      const parts = [`[${c.COLUMN_NAME}]`, sqliteType(c.DATA_TYPE)];
      const def = sqliteDefault(c.COLUMN_DEFAULT);
      // Skip NOT NULL only when there is no usable default and the column isn't PK,
      // to avoid rejecting app inserts that lean on a server default we couldn't map.
      const isPk = pk.includes(c.COLUMN_NAME);
      if (c.IS_NULLABLE === 'NO' && (def || isPk)) parts.push('NOT NULL');
      if (def) parts.push(`DEFAULT ${def}`);
      return parts.join(' ');
    });
    if (pk.length) defs.push(`PRIMARY KEY (${pk.map((c: string) => `[${c}]`).join(', ')})`);
    local.exec(`CREATE TABLE [${table}] (\n  ${defs.join(',\n  ')}\n);`);
  }

  // 3) Secondary indexes (unique ones are REQUIRED for the app's ON CONFLICT upserts)
  const idx = (await prod.request().query(
    `SELECT t.name AS TableName, i.name AS IndexName, i.is_unique AS IsUnique, c.name AS ColumnName, ic.key_ordinal AS Ord
     FROM sys.indexes i
     JOIN sys.tables t ON i.object_id=t.object_id
     JOIN sys.index_columns ic ON i.object_id=ic.object_id AND i.index_id=ic.index_id
     JOIN sys.columns c ON ic.object_id=c.object_id AND ic.column_id=c.column_id
     WHERE i.is_primary_key=0 AND i.type IN (1,2) AND ic.is_included_column=0
     ORDER BY t.name, i.name, ic.key_ordinal`,
  )).recordset;
  const byIndex = new Map<string, { table: string; unique: boolean; cols: string[] }>();
  for (const r of idx) {
    const key = `${r.TableName}.${r.IndexName}`;
    if (!byIndex.has(key)) byIndex.set(key, { table: r.TableName, unique: !!r.IsUnique, cols: [] });
    byIndex.get(key)!.cols.push(r.ColumnName);
  }
  for (const [key, ix] of byIndex) {
    const safeName = key.replace(/[^\w]/g, '_');
    try {
      local.exec(`CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX [${safeName}] ON [${ix.table}] (${ix.cols.map((c) => `[${c}]`).join(', ')});`);
    } catch (e: any) {
      console.warn(`   ⚠ index ${key} skipped: ${e.message}`);
    }
  }

  // Safety net: the document upsert (MERGE→ON CONFLICT) needs this exact unique key.
  if (tables.includes('kyc_documents')) {
    try { local.exec(`CREATE UNIQUE INDEX IF NOT EXISTS [ux_kyc_documents_app_slot_ver] ON [kyc_documents] ([ApplicationId],[Slot],[Version]);`); } catch { /* already present */ }
  }

  // 4) Data copy (faithful: every column incl. Id/CreatedAt written explicitly)
  function toBindable(v: any): any {
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Date) return v.toISOString().replace('T', ' ').replace('Z', '');
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return v;
    if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string') return v;
    return JSON.stringify(v);
  }

  let grand = 0;
  for (const table of tables) {
    const rows = (await prod.request().query(`SELECT * FROM [dbo].[${table}]`)).recordset;
    if (!rows.length) { console.log(`   ${table}: 0 rows`); continue; }
    const colNames = Object.keys(rows[0]);
    const stmt = local.prepare(
      `INSERT INTO [${table}] (${colNames.map((c) => `[${c}]`).join(', ')}) VALUES (${colNames.map((_, i) => '@p' + i).join(', ')})`,
    );
    local.exec('BEGIN');
    try {
      for (const row of rows) {
        const bind: Record<string, any> = {};
        colNames.forEach((c, i) => { bind['@p' + i] = toBindable(row[c]); });
        stmt.run(bind);
      }
      local.exec('COMMIT');
    } catch (e) { local.exec('ROLLBACK'); throw e; }
    console.log(`   ${table}: ${rows.length} rows`);
    grand += rows.length;
  }

  local.close();
  await prod.close();
  console.log(`✅ Clone complete → ${localPath}  (${tables.length} tables, ${grand} rows). Production was read-only throughout.`);
}

main().catch((e) => { console.error('❌ Clone failed:', e); process.exit(1); });

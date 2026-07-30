/**
 * SQLite-backed drop-in replacement for the `mssql` connection module (db.ts).
 *
 * The application talks to the database through exactly one surface:
 *
 *     const pool = await poolPromise;
 *     await pool.request().input(name, sql.<Type>, value).query('<T-SQL>');
 *     await pool.request().bulk(new sql.Table(...));
 *
 * This module reproduces that surface on top of Node's built-in `node:sqlite`
 * (Node >= 22.5; verified on the v26 runtime here), so the whole app runs against a
 * local SQLite file with ZERO query rewrites in the app/adapters. The adapters keep
 * their T-SQL exactly as written (so the same code can still deploy to SQL Server);
 * a small, bounded translator rewrites the handful of T-SQL-isms the codebase uses
 * into their SQLite equivalents at query time.
 *
 * Bounded T-SQL surface handled (measured across the whole backend, kyc-engine excluded):
 *   GETDATE()/GETUTCDATE()/SYSUTCDATETIME()/SYSDATETIME() -> datetime('now')
 *   NEWID()                                               -> lower(hex(randomblob(16)))
 *   SELECT TOP n ...                                      -> SELECT ... LIMIT n
 *   OUTPUT INSERTED.<cols>                                -> RETURNING <cols> (moved to tail)
 *   MERGE <t> ... WHEN MATCHED/NOT MATCHED ... OUTPUT     -> INSERT ... ON CONFLICT DO UPDATE ... RETURNING
 *   DATEDIFF(MILLISECOND, a, b)                           -> CAST((julianday(b)-julianday(a))*86400000 AS INTEGER)
 *   WITH (HOLDLOCK)/(NOLOCK) hints, dbo. schema prefix    -> stripped
 * Native in SQLite already (left untouched): ROW_NUMBER() OVER, CTEs, JOIN,
 * COALESCE, NULLIF, DISTINCT, UNION, CHECK constraints, [bracketed] identifiers.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ESM-safe __dirname (this project runs under tsx as ES modules).
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ── T-SQL → SQLite translation ──────────────────────────────────────────────

const NOW = "datetime('now')";
const NEWID = "(lower(hex(randomblob(16))))";

/**
 * Convert a T-SQL MERGE (the one document-upsert shape this codebase uses) into a
 * SQLite UPSERT. Requires a UNIQUE index on the ON-clause columns (the clone creates
 * one on kyc_documents(ApplicationId, Slot, Version)).
 */
function translateMerge(text: string): string {
  const table = /MERGE\s+(?:dbo\.)?(\w+)/i.exec(text)?.[1];
  const onCols = [...text.matchAll(/target\.(\w+)\s*=\s*src\.\w+/gi)].map((m) => m[1]);
  const setBlock = /WHEN\s+MATCHED\s+THEN\s+UPDATE\s+SET\s+([\s\S]*?)\s+WHEN\s+NOT\s+MATCHED/i.exec(text)?.[1] ?? '';
  const ins = /WHEN\s+NOT\s+MATCHED\s+THEN\s+INSERT\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)/i.exec(text);
  const insCols = ins?.[1]?.trim() ?? '';
  const insVals = ins?.[2]?.trim() ?? '';
  const out = /OUTPUT\s+INSERTED\.(\*|[\w.,\s]+?)\s*;?\s*$/i.exec(text)?.[1]?.trim() ?? '*';
  const returning = out.replace(/INSERTED\./gi, '');
  // Strip inline SQL comments from the captured SET block so they don't swallow the tail.
  const setClean = setBlock.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim().replace(/,\s*$/, '');
  return (
    `INSERT INTO ${table} (${insCols}) VALUES (${insVals}) ` +
    `ON CONFLICT (${onCols.join(', ')}) DO UPDATE SET ${setClean} ` +
    `RETURNING ${returning}`
  );
}

/** Move a T-SQL `OUTPUT INSERTED.<cols>` clause to a trailing SQLite `RETURNING`. */
function translateOutput(text: string): string {
  const m = /\bOUTPUT\s+INSERTED\.(\*|[A-Za-z_]\w*(?:\s*,\s*INSERTED\.[A-Za-z_]\w*)*)/i.exec(text);
  if (!m) return text;
  const cols = m[0].replace(/\bOUTPUT\s+/i, '').replace(/INSERTED\./gi, '');
  const without = text.replace(m[0], ' ');
  const trimmed = without.replace(/;\s*$/, '').trimEnd();
  return `${trimmed} RETURNING ${cols}`;
}

/** Rewrite `SELECT TOP n ...` as `SELECT ... LIMIT n` (no TOP nesting exists here). */
function translateTop(text: string): string {
  const m = /\bSELECT\s+TOP\s*\(?\s*(\d+)\s*\)?\s+/i.exec(text);
  if (!m) return text;
  const n = m[1];
  const stripped = text.replace(m[0], 'SELECT ');
  const trimmed = stripped.replace(/;\s*$/, '').trimEnd();
  return `${trimmed} LIMIT ${n}`;
}

export function translate(sqlText: string): string {
  // Strip `-- line comments`. node:sqlite's prepare() compiles a leading comment line as
  // an empty statement and stops, silently returning 0 rows (an embedded ';' can also
  // mis-split the text). This is why comment-bearing queries like latestDocuments() came
  // back empty in local dev. Parameter values are bound separately, so translated query
  // text never legitimately contains '--'.
  let t = sqlText.replace(/--[^\n\r]*/g, '');
  if (/\bMERGE\b/i.test(t)) t = translateMerge(t);
  // Date/identity functions first (so DATEDIFF sees the substituted 'now').
  t = t.replace(/\b(GETUTCDATE|GETDATE|SYSUTCDATETIME|SYSDATETIME)\s*\(\s*\)/gi, NOW);
  t = t.replace(/\bNEWID\s*\(\s*\)/gi, NEWID);
  // Args may themselves be function calls, e.g. datetime('now') — allow one paren group.
  const ddArg = "([\\w']+(?:\\([^)]*\\))?)";
  t = t.replace(
    new RegExp(`\\bDATEDIFF\\s*\\(\\s*MILLISECOND\\s*,\\s*${ddArg}\\s*,\\s*${ddArg}\\s*\\)`, 'gi'),
    "CAST((julianday($2) - julianday($1)) * 86400000 AS INTEGER)",
  );
  t = t.replace(/\bWITH\s*\(\s*(?:HOLDLOCK|NOLOCK|ROWLOCK|UPDLOCK|READPAST)\s*\)/gi, ' ');
  t = t.replace(/\bdbo\./gi, '');
  if (!/\bMERGE\b/i.test(sqlText)) t = translateOutput(t); // MERGE already emitted RETURNING
  if (/\bSELECT\s+TOP\b/i.test(t)) t = translateTop(t);
  return t;
}

// ── mssql `sql.<Type>` surface ──────────────────────────────────────────────
// The app uses these only as opaque type markers passed to request.input(); SQLite
// binds by JS value, so a type is just a callable marker (supports sql.NVarChar,
// sql.NVarChar(16), sql.NVarChar(sql.MAX), sql.Decimal(5,2), sql.Char(64), ...).

const TYPE = Symbol('sqlType');
function mkType(name: string) {
  const fn: any = (..._args: any[]) => fn; // sql.Decimal(5,2) etc. -> same marker
  fn[TYPE] = name;
  return fn;
}
function isType(v: any): boolean {
  return typeof v === 'function' && v[TYPE] !== undefined;
}

/** Table-valued parameter used by bulkInsertOcrResults(). */
class SqlTable {
  name: string;
  create = false;
  columns: { list: string[]; add: (n: string, _t?: any, _o?: any) => void };
  rows: { list: any[][]; add: (...vals: any[]) => void };
  constructor(name: string) {
    this.name = name.replace(/^dbo\./i, '');
    const cols: string[] = [];
    const rws: any[][] = [];
    this.columns = { list: cols, add: (n: string) => { cols.push(n); } };
    this.rows = { list: rws, add: (...vals: any[]) => { rws.push(vals); } };
  }
}

const sql: any = {
  NVarChar: mkType('NVarChar'), VarChar: mkType('VarChar'), NChar: mkType('NChar'),
  Char: mkType('Char'), Text: mkType('Text'), NText: mkType('NText'), Xml: mkType('Xml'),
  UniqueIdentifier: mkType('UniqueIdentifier'),
  Int: mkType('Int'), BigInt: mkType('BigInt'), SmallInt: mkType('SmallInt'), TinyInt: mkType('TinyInt'),
  Bit: mkType('Bit'), Decimal: mkType('Decimal'), Numeric: mkType('Numeric'),
  Float: mkType('Float'), Real: mkType('Real'), Money: mkType('Money'),
  Date: mkType('Date'), DateTime: mkType('DateTime'), DateTime2: mkType('DateTime2'),
  SmallDateTime: mkType('SmallDateTime'), Time: mkType('Time'),
  VarBinary: mkType('VarBinary'), Binary: mkType('Binary'),
  MAX: -1,
  Table: SqlTable,
};

// ── value coercion (JS -> node:sqlite bindable) ─────────────────────────────
// node:sqlite accepts only null | number | bigint | string | Uint8Array.
function coerce(v: any): any {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString().replace('T', ' ').replace('Z', '');
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) return v;
  if (typeof v === 'object') return JSON.stringify(v); // safety net; app usually stringifies first
  return v;
}

// ── pool / request ──────────────────────────────────────────────────────────

let db: DatabaseSync | null = null;
function getDb(): DatabaseSync {
  if (!db) db = openDatabase();
  return db;
}

class Request {
  private params: Record<string, any> = {};
  input(name: string, typeOrValue: any, maybeValue?: any) {
    const value = arguments.length >= 3 || isType(typeOrValue) ? maybeValue : typeOrValue;
    this.params['@' + name] = coerce(value);
    return this;
  }
  output() { return this; } // no OUTPUT params are read by the app

  async query(text: string) {
    const translated = translate(text);
    // node:sqlite prepares a single statement; pass only params the SQL references.
    const stmt = getDb().prepare(translated);
    const bind: Record<string, any> = {};
    for (const [k, v] of Object.entries(this.params)) {
      if (translated.includes(k)) bind[k] = v;
    }
    const isRead = /^\s*(SELECT|WITH)\b/i.test(translated) || /\bRETURNING\b/i.test(translated);
    if (isRead) {
      const rows = stmt.all(bind) as any[];
      return { recordset: rows, recordsets: [rows], rowsAffected: [rows.length], output: {} };
    }
    const info = stmt.run(bind);
    return { recordset: [], recordsets: [[]], rowsAffected: [Number(info.changes)], output: {} };
  }

  async batch(text: string) { return this.query(text); }

  /** Bulk load a table-valued parameter (mssql request.bulk()). */
  async bulk(table: SqlTable) {
    const cols = table.columns.list;
    if (!cols.length || !table.rows.list.length) return { rowsAffected: 0 };
    const d = getDb();
    const placeholders = cols.map((_, i) => '@p' + i).join(', ');
    const stmt = d.prepare(`INSERT INTO ${table.name} (${cols.join(', ')}) VALUES (${placeholders})`);
    let n = 0;
    d.exec('BEGIN');
    try {
      for (const row of table.rows.list) {
        const bind: Record<string, any> = {};
        row.forEach((v, i) => { bind['@p' + i] = coerce(v); });
        stmt.run(bind);
        n++;
      }
      d.exec('COMMIT');
    } catch (e) {
      d.exec('ROLLBACK');
      throw e;
    }
    return { rowsAffected: n };
  }
}

class ConnectionPool {
  connected = true;
  request() { return new Request(); }
  /** mssql convenience: pool.query(text) === pool.request().query(text). */
  query(text: string) { return new Request().query(text); }
  async connect() { return this; }
  async close() { /* file-backed; nothing to tear down */ }
}

function openDatabase(): DatabaseSync {
  const dbPath = process.env.LOCAL_DB_PATH
    ? path.resolve(process.env.LOCAL_DB_PATH)
    : path.resolve(HERE, 'data', 'kyc-local.db');
  if (!fs.existsSync(dbPath)) {
    console.error(`❌ Local SQLite database not found at: ${dbPath}`);
    console.error('   Create it once from production with:  npm run clone-db');
    process.exit(1);
  }
  const handle = new DatabaseSync(dbPath);
  handle.exec('PRAGMA journal_mode = WAL;');
  handle.exec('PRAGMA foreign_keys = OFF;'); // production has few/no FKs; mirror lenient dev loads
  console.log(`✅ Using LOCAL SQLite database (read/write): ${dbPath}`);
  return handle;
}

// Resolve immediately to a pool; the SQLite file is opened lazily on first query
// (keeps importing this module for its translator side-effect-free).
const poolPromise: Promise<ConnectionPool> = Promise.resolve(new ConnectionPool());

export { sql, poolPromise, ConnectionPool };

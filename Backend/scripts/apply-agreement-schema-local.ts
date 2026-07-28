/**
 * Apply the Agreement-Automation schema (migration 006) to the LOCAL SQLite DB only.
 * Idempotent. Never connects to production — operates on LOCAL_DB_PATH exclusively.
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const dbPath = process.env.LOCAL_DB_PATH
  ? path.resolve(process.env.LOCAL_DB_PATH)
  : path.resolve(__dirname, '..', 'data', 'kyc-local.db');
const db = new DatabaseSync(dbPath);

const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('kyc_applications')").all().map((r: any) => r.name));
const add: [string, string][] = [
  ['AgreementGeneratedAt', 'TEXT'],
  ['AgreementGeneratedBy', 'TEXT'],
  ['AgreementVersion', 'INTEGER'],
  ['AgreementDispatchedAt', 'TEXT'],
  ['SignedAgreementUploadedAt', 'TEXT'],
];
for (const [name, type] of add) {
  if (!cols.has(name)) { db.exec(`ALTER TABLE kyc_applications ADD COLUMN ${name} ${type};`); console.log('  + column', name); }
  else console.log('  = column exists', name);
}

db.exec(`
CREATE TABLE IF NOT EXISTS agreement_versions (
  Id               TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  ApplicationId    TEXT NOT NULL,
  Version          INTEGER NOT NULL,
  TemplateVersion  TEXT,
  FilePath         TEXT,
  FileName         TEXT,
  GeneratedBy      TEXT,
  GeneratedAt      TEXT DEFAULT CURRENT_TIMESTAMP,
  TrackingCourier  TEXT,
  TrackingLink     TEXT,
  DispatchedAt     TEXT,
  SignedFilePath   TEXT,
  SignedFileName   TEXT,
  SignedUploadedBy TEXT,
  SignedUploadedAt TEXT,
  CreatedAt        TEXT DEFAULT CURRENT_TIMESTAMP
);`);
db.exec(`CREATE INDEX IF NOT EXISTS IX_agreement_versions_App ON agreement_versions (ApplicationId, Version);`);
console.log('  = table agreement_versions ready');
console.log('✅ Agreement schema applied to LOCAL SQLite:', dbPath);

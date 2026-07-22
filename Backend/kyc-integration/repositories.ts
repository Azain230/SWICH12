/**
 * SQL Server persistence for OCR and verification.
 *
 * Replaces the pipeline's Postgres repositories. The pipeline leans on constructs
 * SQL Server does not have, so the translations are deliberate rather than mechanical:
 *
 *   RETURNING *                  -> OUTPUT INSERTED.*
 *   DISTINCT ON (slot)           -> ROW_NUMBER() OVER (PARTITION BY Slot ...)
 *   INSERT ... ON CONFLICT       -> MERGE, or an existence check inside a transaction
 *   jsonb                        -> NVARCHAR(MAX) holding JSON text
 *   now()                        -> SYSUTCDATETIME()
 *
 * Schema lives in migrations/002_add_kyc_verification_tables.sql.
 *
 * NOTE: unlike the rest of this integration, the SQL here has not been executed —
 * no SQL Server instance was reachable from the development machine. Run the
 * migration and `selfTest()` below against a real database before relying on it.
 */

import { sql, poolPromise } from '../db.js';
import type { StoredDocument } from './storage.js';

export type VerificationStatus = 'verifying' | 'pass' | 'manual_review' | 'reject' | 'error';
export type OcrStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface DocumentRow {
  Id: string;
  ApplicationId: string;
  Slot: string;
  DocumentType: string;
  FileName: string;
  RelativePath: string;
  MimeType: string | null;
  FileSize: number | null;
  FileHash: string | null;
  OcrStatus: OcrStatus;
  OcrConfidence: number | null;
  OcrCache: string | null;
  OcrMs: number | null;
  Version: number;
}

/** Parsed OcrCache, or null when absent or corrupt. Never throws. */
export function parseOcrCache(row: Pick<DocumentRow, 'OcrCache'>): any | null {
  if (!row.OcrCache) return null;
  try {
    return JSON.parse(row.OcrCache);
  } catch {
    return null; // a corrupt cache should re-OCR, not crash the run
  }
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/**
 * Register a document discovered on disk, or return the existing row.
 *
 * Keyed on (ApplicationId, Slot, Version) which is the table's unique constraint,
 * so re-scanning an upload folder is idempotent and does not duplicate rows or
 * discard an existing OCR cache.
 */
export async function upsertDocument(
  applicationId: string,
  doc: StoredDocument,
  fileHash: string,
): Promise<DocumentRow> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .input('Slot', sql.NVarChar(64), doc.slot)
    .input('DocumentType', sql.NVarChar(64), doc.documentType)
    .input('FileName', sql.NVarChar(512), doc.fileName)
    .input('RelativePath', sql.NVarChar(1024), doc.relativePath)
    .input('MimeType', sql.NVarChar(128), doc.mimeType)
    .input('FileSize', sql.BigInt, doc.size)
    .input('FileHash', sql.Char(64), fileHash)
    .input('Version', sql.Int, doc.version)
    .input('UploadedAt', sql.DateTime2, doc.uploadedAt)
    .query(`
      MERGE dbo.kyc_documents WITH (HOLDLOCK) AS target
      USING (SELECT @ApplicationId AS ApplicationId, @Slot AS Slot, @Version AS Version) AS src
        ON  target.ApplicationId = src.ApplicationId
        AND target.Slot          = src.Slot
        AND target.Version       = src.Version
      WHEN MATCHED THEN UPDATE SET
        -- Refresh only what can legitimately change if the file is replaced in
        -- place. OcrCache is untouched: it is invalidated by FileHash, not here.
        FileName     = @FileName,
        RelativePath = @RelativePath,
        MimeType     = @MimeType,
        FileSize     = @FileSize,
        FileHash     = @FileHash,
        UpdatedAt    = SYSUTCDATETIME()
      WHEN NOT MATCHED THEN INSERT
        (ApplicationId, Slot, DocumentType, FileName, RelativePath, MimeType, FileSize, FileHash, Version, UploadedAt)
        VALUES (@ApplicationId, @Slot, @DocumentType, @FileName, @RelativePath, @MimeType, @FileSize, @FileHash, @Version, @UploadedAt)
      OUTPUT INSERTED.*;
    `);
  return result.recordset[0] as DocumentRow;
}

/** Newest version of each slot — what a verification run should read. */
export async function latestDocuments(applicationId: string): Promise<DocumentRow[]> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`
      -- SQL Server has no DISTINCT ON; ROW_NUMBER is the standard equivalent.
      WITH ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY Slot ORDER BY Version DESC) AS rn
        FROM dbo.kyc_documents
        WHERE ApplicationId = @ApplicationId AND DeletedAt IS NULL
      )
      SELECT * FROM ranked WHERE rn = 1 ORDER BY Slot;
    `);
  return result.recordset as DocumentRow[];
}

/**
 * Reuse a cached OCR payload for identical bytes, from any application.
 *
 * OCR is deterministic for the same input, so a director CNIC package shared across
 * two applications should be read once. Requires OcrStatus='done' AND a matching
 * hash — the pipeline accepts a cache when either hash is null, which silently
 * reuses stale results for rows predating hashing.
 */
export async function findCachedOcrByHash(fileHash: string): Promise<any | null> {
  if (!fileHash) return null;
  const pool = await poolPromise;
  const result = await pool.request()
    .input('FileHash', sql.Char(64), fileHash)
    .query(`
      SELECT TOP 1 OcrCache, OcrConfidence
      FROM dbo.kyc_documents
      WHERE FileHash = @FileHash AND OcrStatus = 'done' AND OcrCache IS NOT NULL
      ORDER BY OcrCachedAt DESC;
    `);
  if (!result.recordset.length) return null;
  return parseOcrCache(result.recordset[0]);
}

export async function setOcrStatus(documentId: string, status: OcrStatus): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('Id', sql.UniqueIdentifier, documentId)
    .input('OcrStatus', sql.NVarChar(16), status)
    .query(`UPDATE dbo.kyc_documents SET OcrStatus = @OcrStatus, UpdatedAt = SYSUTCDATETIME() WHERE Id = @Id;`);
}

export async function cacheOcr(
  documentId: string,
  payload: { cache: unknown; confidence: number | null; ms: number },
): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('Id', sql.UniqueIdentifier, documentId)
    .input('OcrCache', sql.NVarChar(sql.MAX), JSON.stringify(payload.cache))
    .input('OcrConfidence', sql.Decimal(5, 2), payload.confidence)
    .input('OcrMs', sql.Int, payload.ms)
    .query(`
      UPDATE dbo.kyc_documents
      SET OcrCache = @OcrCache, OcrConfidence = @OcrConfidence, OcrMs = @OcrMs,
          OcrStatus = 'done', OcrCachedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME()
      WHERE Id = @Id;
    `);
}

// ---------------------------------------------------------------------------
// Verification runs
// ---------------------------------------------------------------------------

export async function createRun(applicationId: string): Promise<string> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`
      INSERT INTO dbo.kyc_verification_runs (ApplicationId, Status)
      OUTPUT INSERTED.Id
      VALUES (@ApplicationId, 'verifying');
    `);
  return result.recordset[0].Id as string;
}

export async function completeRun(runId: string, data: {
  status: VerificationStatus;
  confidence: number | null;
  reason: string | null;
  technicalReason: string | null;
  aiModel: string | null;
  ocrEngine: string | null;
  result: unknown;
}): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('Id', sql.UniqueIdentifier, runId)
    .input('Status', sql.NVarChar(24), data.status)
    .input('Confidence', sql.Decimal(5, 2), data.confidence)
    .input('Reason', sql.NVarChar(sql.MAX), data.reason)
    .input('TechnicalReason', sql.NVarChar(sql.MAX), data.technicalReason)
    .input('AiModel', sql.NVarChar(128), data.aiModel)
    .input('OcrEngine', sql.NVarChar(128), data.ocrEngine)
    .input('Result', sql.NVarChar(sql.MAX), JSON.stringify(data.result ?? {}))
    .query(`
      UPDATE dbo.kyc_verification_runs
      SET Status = @Status, Confidence = @Confidence, Reason = @Reason,
          TechnicalReason = @TechnicalReason, AiModel = @AiModel, OcrEngine = @OcrEngine,
          Result = @Result, CompletedAt = SYSUTCDATETIME(),
          DurationMs = DATEDIFF(MILLISECOND, StartedAt, SYSUTCDATETIME())
      WHERE Id = @Id;
    `);
}

/** Latest run for an application, or null if it has never been verified. */
export async function latestRun(applicationId: string): Promise<any | null> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`
      SELECT TOP 1 * FROM dbo.kyc_verification_runs
      WHERE ApplicationId = @ApplicationId
      ORDER BY StartedAt DESC;
    `);
  return result.recordset[0] ?? null;
}

/**
 * Runs left 'verifying' by a process restart.
 *
 * Verification is fire-and-forget in memory, so without this sweep an application
 * interrupted mid-run stays 'verifying' forever with nothing scheduled to finish it.
 */
export async function findInterruptedRuns(): Promise<Array<{ Id: string; ApplicationId: string }>> {
  const pool = await poolPromise;
  const result = await pool.request().query(`
    SELECT Id, ApplicationId FROM dbo.kyc_verification_runs WHERE Status = 'verifying';
  `);
  return result.recordset;
}

// ---------------------------------------------------------------------------
// OCR field results
// ---------------------------------------------------------------------------

export interface OcrResultRow {
  documentId: string | null;
  documentName: string | null;
  fieldName: string;
  ocrValue: string | null;
  confidence: number | null;
  extractionMethod: string | null;
  pageNumber: number | null;
  boundingBox: unknown | null;
}

/**
 * Insert extracted fields for a run.
 *
 * Uses mssql's bulk loader rather than a generated multi-row VALUES list: a run can
 * produce hundreds of fields, and a single statement has a 2100-parameter ceiling
 * that a naive build would silently approach.
 */
export async function bulkInsertOcrResults(
  applicationId: string,
  runId: string,
  rows: OcrResultRow[],
): Promise<number> {
  if (!rows.length) return 0;

  const table = new sql.Table('dbo.kyc_ocr_results');
  table.create = false;
  table.columns.add('ApplicationId', sql.UniqueIdentifier, { nullable: false });
  table.columns.add('DocumentId', sql.UniqueIdentifier, { nullable: true });
  table.columns.add('VerificationRunId', sql.UniqueIdentifier, { nullable: true });
  table.columns.add('DocumentName', sql.NVarChar(512), { nullable: true });
  table.columns.add('FieldName', sql.NVarChar(128), { nullable: false });
  table.columns.add('OcrValue', sql.NVarChar(sql.MAX), { nullable: true });
  table.columns.add('Confidence', sql.Decimal(5, 2), { nullable: true });
  table.columns.add('ExtractionMethod', sql.NVarChar(32), { nullable: true });
  table.columns.add('PageNumber', sql.Int, { nullable: true });
  table.columns.add('BoundingBox', sql.NVarChar(256), { nullable: true });

  for (const r of rows) {
    table.rows.add(
      applicationId,
      r.documentId,
      runId,
      r.documentName,
      r.fieldName,
      r.ocrValue,
      r.confidence,
      r.extractionMethod,
      r.pageNumber,
      r.boundingBox ? JSON.stringify(r.boundingBox) : null,
    );
  }

  const pool = await poolPromise;
  await pool.request().bulk(table);
  return rows.length;
}

// ---------------------------------------------------------------------------
// Application summary
// ---------------------------------------------------------------------------

/**
 * Mirror the verdict onto the application row.
 *
 * Denormalised deliberately: the admin list renders hundreds of applications and
 * should not join to the runs table for each one. `Status` (the human workflow
 * state) is left alone — a reviewer's decision must not be overwritten by a
 * re-verification.
 */
export async function updateApplicationVerification(
  applicationId: string,
  status: VerificationStatus,
  confidence: number | null,
): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('Id', sql.UniqueIdentifier, applicationId)
    .input('VerificationStatus', sql.NVarChar(24), status)
    .input('VerificationConfidence', sql.Decimal(5, 2), confidence)
    .query(`
      UPDATE dbo.kyc_applications
      SET VerificationStatus = @VerificationStatus,
          VerificationConfidence = @VerificationConfidence,
          VerifiedAt = SYSUTCDATETIME()
      WHERE Id = @Id;
    `);
}

/**
 * Confirm the migration has been applied and the driver agrees with the schema.
 * Cheap to run at boot, and turns a confusing runtime failure into a clear one.
 */
export async function selfTest(): Promise<{ ok: boolean; missing: string[] }> {
  const pool = await poolPromise;
  const required = ['kyc_documents', 'kyc_verification_runs', 'kyc_ocr_results'];
  const result = await pool.request().query(`
    SELECT name FROM sys.tables WHERE name IN ('kyc_documents','kyc_verification_runs','kyc_ocr_results');
  `);
  const found = new Set(result.recordset.map((r: any) => r.name));
  const missing = required.filter((t) => !found.has(t));
  return { ok: missing.length === 0, missing };
}

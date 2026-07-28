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
 * Schema lives in migrations/002_ocr_verification_schema.sql.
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
  UploadedAt: Date | string | null;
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
// Application (read-only — for the Google Apps Script payload)
// ---------------------------------------------------------------------------

/**
 * Full application row (all SQL columns), or null. The row object's keys are every
 * kyc_applications column in table order, which is exactly what the Apps Script
 * payload mirrors.
 */
export async function getApplicationRow(applicationId: string): Promise<Record<string, any> | null> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('Id', sql.UniqueIdentifier, applicationId)
    .query('SELECT * FROM dbo.kyc_applications WHERE Id = @Id;');
  return result.recordset[0] ?? null;
}

/** Latest sales submission for an application (for the Google Sheet sales columns). */
export async function latestSalesSubmission(applicationId: string): Promise<Record<string, any> | null> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('id', sql.UniqueIdentifier, applicationId)
    .query("SELECT TOP 1 * FROM dbo.sales_submissions WHERE ApplicationId = @id ORDER BY COALESCE(ReviewedAt, SubmittedAt, CreatedAt) DESC;");
  return result.recordset[0] ?? null;
}

/** All UBOs for an application (for the Google Sheet UBO roster column). */
export async function allUbos(applicationId: string): Promise<any[]> {
  const pool = await poolPromise;
  try {
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, applicationId)
      .query('SELECT * FROM dbo.kyc_ubo WHERE ApplicationId = @id;');
    return result.recordset || [];
  } catch { return []; }
}

/** Persist the Google Drive folder id + link the sync created/reused for a merchant. */
export async function saveDriveFolder(applicationId: string, folderId: string | null, folderUrl: string | null): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('Id', sql.UniqueIdentifier, applicationId)
    .input('fid', sql.NVarChar, folderId)
    .input('furl', sql.NVarChar, folderUrl)
    .query('UPDATE dbo.kyc_applications SET DriveFolderId = @fid, DriveFolderUrl = @furl WHERE Id = @Id;');
}

/**
 * OCR write-back for company fields (Phase 5.x). FILL-BLANKS-ONLY: a column is set
 * from OCR only when it is currently NULL/empty, so a merchant-entered value is NEVER
 * overwritten (COALESCE + NULLIF ''). BusinessName / ShortName are deliberately not
 * touched here — those are always merchant-controlled. Compare-only fields (the engine
 * still reports mismatches) are unaffected; this only populates blanks.
 */
export async function fillApplicationBlanksFromOcr(
  applicationId: string,
  ocr: {
    registrationNumber?: string | null;
    placeOfIncorporation?: string | null;
    registrationAuthority?: string | null;
    dateOfIncorporation?: Date | null;
    ntn?: string | null;
    headOfficeAddress?: string | null;
    outletAddress?: string | null;
  },
): Promise<void> {
  const nd = (v: any) => (v === undefined || v === null || v === '' ? null : v);
  const pool = await poolPromise;
  await pool.request()
    .input('id', sql.UniqueIdentifier, applicationId)
    .input('RegistrationNumber', sql.NVarChar, nd(ocr.registrationNumber))
    .input('PlaceOfIncorporation', sql.NVarChar, nd(ocr.placeOfIncorporation))
    .input('RegistrationAuthority', sql.NVarChar, nd(ocr.registrationAuthority))
    .input('DateOfIncorporation', sql.Date, ocr.dateOfIncorporation ?? null)
    .input('NTN', sql.NVarChar, nd(ocr.ntn))
    .input('HeadOfficeAddress', sql.NVarChar, nd(ocr.headOfficeAddress))
    .input('OutletAddress', sql.NVarChar, nd(ocr.outletAddress))
    .query(`
      UPDATE dbo.kyc_applications SET
        RegistrationNumber    = COALESCE(NULLIF(RegistrationNumber, ''), @RegistrationNumber),
        PlaceOfIncorporation  = COALESCE(NULLIF(PlaceOfIncorporation, ''), @PlaceOfIncorporation),
        RegistrationAuthority = COALESCE(NULLIF(RegistrationAuthority, ''), @RegistrationAuthority),
        DateOfIncorporation   = COALESCE(DateOfIncorporation, @DateOfIncorporation),
        NTN                   = COALESCE(NULLIF(NTN, ''), @NTN),
        HeadOfficeAddress     = COALESCE(NULLIF(HeadOfficeAddress, ''), @HeadOfficeAddress),
        OutletAddress         = COALESCE(NULLIF(OutletAddress, ''), @OutletAddress)
      WHERE Id = @id;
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
export interface WorkflowUpdate {
  /** New value for the existing merchant-facing Status column, e.g. 'declined'. */
  status: string;
  /** Existing DeclinedFields shape: [{ label, reason }], JSON-encoded on write. */
  declinedFields: Array<{ label: string; reason: string }>;
}

/**
 * Mirror the verdict onto the application row.
 *
 * VerificationStatus / VerificationConfidence / VerifiedAt (the automated-verdict
 * columns) are ALWAYS updated — a reviewer wants to see the latest run even on an
 * already-decided application.
 *
 * The existing merchant-facing Status and DeclinedFields are only touched when
 * `workflow` is supplied AND the current Status is still 'pending'/'verifying'. This
 * guard is the whole reason the two are separate: a re-verification must never
 * revert an admin's 'approved'/'declined' decision. The guard reads the pre-update
 * Status (SQL Server evaluates every SET expression against the row's old values).
 */
export async function updateApplicationVerification(
  applicationId: string,
  status: VerificationStatus,
  confidence: number | null,
  workflow: WorkflowUpdate | null = null,
): Promise<void> {
  const pool = await poolPromise;
  const req = pool.request()
    .input('Id', sql.UniqueIdentifier, applicationId)
    .input('VerificationStatus', sql.NVarChar(24), status)
    .input('VerificationConfidence', sql.Decimal(5, 2), confidence)
    .input('SetWorkflow', sql.Bit, workflow ? 1 : 0)
    .input('NewStatus', sql.NVarChar(40), workflow?.status ?? null)
    .input('DeclinedFields', sql.NVarChar(sql.MAX), workflow ? JSON.stringify(workflow.declinedFields) : null);

  await req.query(`
    UPDATE dbo.kyc_applications
    SET VerificationStatus = @VerificationStatus,
        VerificationConfidence = @VerificationConfidence,
        VerifiedAt = SYSUTCDATETIME(),
        Status = CASE WHEN @SetWorkflow = 1 AND Status IN ('pending', 'verifying')
                      THEN @NewStatus ELSE Status END,
        DeclinedFields = CASE WHEN @SetWorkflow = 1 AND Status IN ('pending', 'verifying')
                              THEN @DeclinedFields ELSE DeclinedFields END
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

/**
 * Append one milestone event to audit_log. Used by verify() to record the
 * high-level pipeline milestones the admin audit timeline surfaces
 * (ocr_started/ocr_completed/ocr_failed, website_started/website_completed/
 * website_failed). Callers wrap this so a logging failure can never fail a run.
 */
export async function insertAuditEvent(
  applicationId: string,
  eventType: string,
  opts: { actor?: string; actorRole?: string; details?: any } = {},
): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .input('EventType', sql.NVarChar(128), eventType)
    .input('Actor', sql.NVarChar(256), opts.actor ?? 'System')
    .input('ActorRole', sql.NVarChar(64), opts.actorRole ?? 'system')
    .input('Details', sql.NVarChar, opts.details ? JSON.stringify(opts.details) : '{}')
    .query(`INSERT INTO audit_log (ApplicationId, EventType, Actor, ActorRole, Details, CreatedAt)
            VALUES (@ApplicationId, @EventType, @Actor, @ActorRole, @Details, GETDATE())`);
}

/** How many verification runs exist for this application, excluding the given run.
 *  >0 means the current run is a re-verification (a new OCR cycle after a correction). */
export async function priorRunCount(applicationId: string, excludeRunId: string): Promise<number> {
  const pool = await poolPromise;
  const r = await pool.request()
    .input('id', sql.UniqueIdentifier, applicationId)
    .input('runId', sql.UniqueIdentifier, excludeRunId)
    .query('SELECT COUNT(*) AS n FROM kyc_verification_runs WHERE ApplicationId = @id AND Id <> @runId');
  return Number(r.recordset[0]?.n ?? 0);
}

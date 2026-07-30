/**
 * Repository for the optimized onboarding tables (Phase 5.1): kyc_ubo and kyc_poc.
 *
 * One application has many UBOs and many POCs. These are the source of truth going
 * forward; the legacy UboList JSON blob and the single ContactName/... columns on
 * kyc_applications are retained for backward compatibility, and callers should
 * DUAL-READ (prefer these tables, fall back to the legacy columns) until the old
 * columns are retired in a later phase.
 *
 * Kept separate from repositories.ts (OCR/verification persistence) so the two
 * concerns do not entangle.
 */

import { sql, poolPromise } from '../db.js';

// ---------------------------------------------------------------------------
// UBO
// ---------------------------------------------------------------------------

export interface UboInput {
  // Merchant-entered
  name?: string | null;
  cnic?: string | null;
  email?: string | null;
  phone?: string | null;
  // OCR-populated (compare-only; never overwrites a merchant value)
  fatherName?: string | null;
  gender?: string | null;
  dateOfBirth?: string | Date | null;
  issueDate?: string | Date | null;
  expiryDate?: string | Date | null;
  nationality?: string | null;
  residentialAddress?: string | null;
  placeOfStay?: string | null;
  /** Per-field provenance { field: { source, confidence } }. */
  fieldMetadata?: Record<string, any> | null;
}

export interface UboRow extends UboInput {
  Id: string;
  ApplicationId: string;
  Position: number;
}

const nullableDate = (v: any) => (v === undefined || v === null || v === '' ? null : v);

/** Insert one UBO row for an application. Returns the new row id. */
export async function insertUbo(applicationId: string, ubo: UboInput, position: number): Promise<string> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .input('Name', sql.NVarChar(200), ubo.name ?? null)
    .input('Cnic', sql.NVarChar(20), ubo.cnic ?? null)
    .input('Email', sql.NVarChar(254), ubo.email ?? null)
    .input('Phone', sql.NVarChar(32), ubo.phone ?? null)
    .input('FatherName', sql.NVarChar(200), ubo.fatherName ?? null)
    .input('Gender', sql.NVarChar(16), ubo.gender ?? null)
    .input('DateOfBirth', sql.Date, nullableDate(ubo.dateOfBirth))
    .input('IssueDate', sql.Date, nullableDate(ubo.issueDate))
    .input('ExpiryDate', sql.Date, nullableDate(ubo.expiryDate))
    .input('Nationality', sql.NVarChar(64), ubo.nationality ?? null)
    .input('ResidentialAddress', sql.NVarChar(1024), ubo.residentialAddress ?? null)
    .input('PlaceOfStay', sql.NVarChar(128), ubo.placeOfStay ?? null)
    .input('FieldMetadata', sql.NVarChar(sql.MAX), ubo.fieldMetadata ? JSON.stringify(ubo.fieldMetadata) : null)
    .input('Position', sql.Int, position)
    .query(`
      INSERT INTO dbo.kyc_ubo
        (ApplicationId, Name, Cnic, Email, Phone, FatherName, Gender, DateOfBirth, IssueDate,
         ExpiryDate, Nationality, ResidentialAddress, PlaceOfStay, FieldMetadata, Position)
      OUTPUT INSERTED.Id
      VALUES
        (@ApplicationId, @Name, @Cnic, @Email, @Phone, @FatherName, @Gender, @DateOfBirth, @IssueDate,
         @ExpiryDate, @Nationality, @ResidentialAddress, @PlaceOfStay, @FieldMetadata, @Position);
    `);
  return result.recordset[0].Id as string;
}

/** All live UBOs for an application, in merchant order (Position, then created). */
export async function listUbos(applicationId: string): Promise<UboRow[]> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`
      SELECT * FROM dbo.kyc_ubo
      WHERE ApplicationId = @ApplicationId AND DeletedAt IS NULL
      ORDER BY Position, CreatedAt;
    `);
  return result.recordset as UboRow[];
}

/** The first UBO (lowest Position) — the one mirrored to the Google Sheet later. */
export async function firstUbo(applicationId: string): Promise<UboRow | null> {
  const rows = await listUbos(applicationId);
  return rows[0] ?? null;
}

/**
 * Write OCR-derived fields onto a UBO, WITHOUT overwriting merchant input.
 *
 * Only columns that are currently NULL in the row are filled (COALESCE keeps the
 * existing value). This enforces "merchant is the source of truth; OCR fills blanks
 * only" at the SQL level. FieldMetadata is merged by the caller and passed whole.
 */
export async function fillUboFromOcr(
  uboId: string,
  ocr: Pick<UboInput, 'fatherName' | 'gender' | 'dateOfBirth' | 'issueDate' | 'expiryDate' | 'nationality' | 'residentialAddress' | 'placeOfStay'>,
  fieldMetadata?: Record<string, any> | null,
): Promise<void> {
  const pool = await poolPromise;
  await pool.request()
    .input('Id', sql.UniqueIdentifier, uboId)
    .input('FatherName', sql.NVarChar(200), ocr.fatherName ?? null)
    .input('Gender', sql.NVarChar(16), ocr.gender ?? null)
    .input('DateOfBirth', sql.Date, nullableDate(ocr.dateOfBirth))
    .input('IssueDate', sql.Date, nullableDate(ocr.issueDate))
    .input('ExpiryDate', sql.Date, nullableDate(ocr.expiryDate))
    .input('Nationality', sql.NVarChar(64), ocr.nationality ?? null)
    .input('ResidentialAddress', sql.NVarChar(1024), ocr.residentialAddress ?? null)
    .input('PlaceOfStay', sql.NVarChar(128), ocr.placeOfStay ?? null)
    .input('FieldMetadata', sql.NVarChar(sql.MAX), fieldMetadata ? JSON.stringify(fieldMetadata) : null)
    .query(`
      UPDATE dbo.kyc_ubo
      SET FatherName         = COALESCE(FatherName, @FatherName),
          Gender             = COALESCE(Gender, @Gender),
          DateOfBirth        = COALESCE(DateOfBirth, @DateOfBirth),
          -- Issue/expiry are OCR-derived (never merchant-entered) and may be corrected on
          -- a re-run (e.g. the 10-year derivation / future-date relabel), so prefer the
          -- fresh value and fall back to the existing one only when the new read is null.
          IssueDate          = COALESCE(@IssueDate, IssueDate),
          ExpiryDate         = COALESCE(@ExpiryDate, ExpiryDate),
          Nationality        = COALESCE(Nationality, @Nationality),
          ResidentialAddress = COALESCE(ResidentialAddress, @ResidentialAddress),
          PlaceOfStay        = COALESCE(PlaceOfStay, @PlaceOfStay),
          FieldMetadata      = COALESCE(@FieldMetadata, FieldMetadata),
          UpdatedAt          = SYSUTCDATETIME()
      WHERE Id = @Id;
    `);
}

/**
 * Replace all UBOs for an application (soft-delete existing, insert the new set).
 * Used on resubmission. Idempotent per submission.
 */
export async function replaceUbos(applicationId: string, ubos: UboInput[]): Promise<string[]> {
  const pool = await poolPromise;
  await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`UPDATE dbo.kyc_ubo SET DeletedAt = SYSUTCDATETIME() WHERE ApplicationId = @ApplicationId AND DeletedAt IS NULL;`);
  const ids: string[] = [];
  for (let i = 0; i < ubos.length; i++) ids.push(await insertUbo(applicationId, ubos[i], i));
  return ids;
}

// ---------------------------------------------------------------------------
// POC
// ---------------------------------------------------------------------------

export interface PocInput {
  name?: string | null;
  designation?: string | null;
  email?: string | null;
  phone?: string | null;
}

export interface PocRow extends PocInput {
  Id: string;
  ApplicationId: string;
  Position: number;
}

export async function insertPoc(applicationId: string, poc: PocInput, position: number): Promise<string> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .input('Name', sql.NVarChar(200), poc.name ?? null)
    .input('Designation', sql.NVarChar(200), poc.designation ?? null)
    .input('Email', sql.NVarChar(254), poc.email ?? null)
    .input('Phone', sql.NVarChar(32), poc.phone ?? null)
    .input('Position', sql.Int, position)
    .query(`
      INSERT INTO dbo.kyc_poc (ApplicationId, Name, Designation, Email, Phone, Position)
      OUTPUT INSERTED.Id
      VALUES (@ApplicationId, @Name, @Designation, @Email, @Phone, @Position);
    `);
  return result.recordset[0].Id as string;
}

export async function listPocs(applicationId: string): Promise<PocRow[]> {
  const pool = await poolPromise;
  const result = await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`
      SELECT * FROM dbo.kyc_poc
      WHERE ApplicationId = @ApplicationId AND DeletedAt IS NULL
      ORDER BY Position, CreatedAt;
    `);
  return result.recordset as PocRow[];
}

export async function replacePocs(applicationId: string, pocs: PocInput[]): Promise<string[]> {
  const pool = await poolPromise;
  await pool.request()
    .input('ApplicationId', sql.UniqueIdentifier, applicationId)
    .query(`UPDATE dbo.kyc_poc SET DeletedAt = SYSUTCDATETIME() WHERE ApplicationId = @ApplicationId AND DeletedAt IS NULL;`);
  const ids: string[] = [];
  for (let i = 0; i < pocs.length; i++) ids.push(await insertPoc(applicationId, pocs[i], i));
  return ids;
}

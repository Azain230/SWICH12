/**
 * Google sync via Apps Script (fire-and-forget).
 *
 * The backend does ONE thing: after OCR + SQL are committed, it collects the
 * application row and its latest documents, base64-encodes the files, and POSTs a
 * single JSON payload to a Google Apps Script web app. Apps Script owns everything
 * downstream — creating the BusinessName folder, uploading files, and upserting the
 * Google Sheet row. The backend never talks to the Drive or Sheets APIs directly:
 * no credentials, no OAuth, no SDK.
 *
 * SQL Server is the source of truth. This is strictly downstream and can never
 * affect the merchant workflow:
 *   - It only runs after verify() has committed the verdict and OCR results.
 *   - It is fire-and-forget and never throws into the caller.
 *   - Any Apps Script failure is logged and dropped — no rollback, no re-OCR.
 *   - A no-op unless GOOGLE_SYNC_ENABLED is true and GOOGLE_SCRIPT_URL is set.
 */

import fs from 'fs';
import path from 'path';
import { config } from './config.js';
import * as repo from './repositories.js';
import { firstUbo } from './onboardingRepository.js';
import { resolveUploadsBaseDir } from './storage.js';

/** Contract version — bump when the payload shape changes. v2.1 = merged sheet
 *  (old-sheet column set/order, re-added BusinessType + VerificationStatus). */
const PAYLOAD_VERSION = '2.1';

/**
 * Canonical Google-Sheet column order (v2.1 — the old sheet's columns/order merged
 * with the new schema's data). The payload's `application` object is built with
 * EXACTLY these keys in this order, and the Apps Script derives the sheet header
 * from them — so payload and header always match. The Drive metadata columns
 * (DriveFolderName, DriveFolderUrl) are appended by the Apps Script, not here.
 *
 * Follows the OLD sheet's order (business fields → UBO phone/email → NTN → UBO
 * identity → financials → bank → verification → contact email). `ownership_percentage`
 * is intentionally omitted (no column in the new schema). Headers use the new
 * PascalCase style; UBO fields carry the `Ubo` prefix.
 */
export const SHEET_COLUMNS = [
  // Stable per-merchant key — the sheet upserts on this so one merchant is always ONE
  // row, even if the short name changes later. Must stay first.
  'ApplicationId',
  // Company / business
  'CompanyName', 'ShortName', 'BusinessType', 'NatureOfBusiness', 'NatureOfBusinessOther',
  'RegistrationNumber', 'PlaceOfIncorporation', 'DateOfIncorporation', 'CompanyAgeBracket',
  'RegistrationAuthority', 'GeographiesInvolved',
  'HeadOfficeAddress', 'OutletAddress', 'Website',
  // UBO contact (kept here, before NTN, to match the old sheet order)
  'UboPhone', 'UboEmail', 'NTN',
  // First UBO identity — merchant-entered name/cnic + OCR-populated fields
  'UboName', 'UboCnic', 'UboFatherName', 'UboGender', 'UboIssueDate', 'UboExpiryDate',
  'UboDateOfBirth', 'UboNationality', 'UboResidentialAddress', 'UboPlaceOfStay',
  // Financials + bank (MonthlySales is derived = AnnualSales / 12)
  'AnnualSales', 'MonthlySales', 'AverageTransaction',
  'IBAN', 'AccountTitle', 'BankName', 'BranchName', 'BranchCode',
  // Contact
  'DocumentContactEmail',
  // Sales + Sales Head
  'SalesPOC', 'SettlementTime', 'ServicesMDR', 'SalesNotes', 'SalesHeadComment',
  // Integration
  'IntegrationType', 'CallbackUrl', 'AllowedIPs', 'LiveWebsiteUrl',
  // Account creation
  'LiveStatus', 'ActivatedBy', 'ActivatedDate',
] as const;

/** Integration type key → readable label for the sheet. */
const INTEGRATION_TYPE_LABELS: Record<string, string> = {
  api: 'Direct API', pwa: 'PWA', woocommerce: 'WooCommerce', wordpress: 'WordPress',
  shopify_custom: 'Shopify - Custom', shopify_unumpay: 'Shopify - UnumPay', shopify: 'Shopify',
};
function integrationTypeLabel(v: any): string {
  const k = String(v ?? '').trim();
  return k ? (INTEGRATION_TYPE_LABELS[k] ?? k) : '';
}

/** Raw business_type key → the label shown on the form / in the merged sheet. */
const BUSINESS_TYPE_LABELS: Record<string, string> = {
  sole_proprietor: 'Sole Proprietor',
  partnership: 'Partnership',
  pvt_public_ltd: 'Pvt / Public Ltd Company',
  ngo_trust: 'NGO / Trust / Foundation',
};
function businessTypeLabel(v: any): string {
  const key = String(v ?? '').trim();
  return BUSINESS_TYPE_LABELS[key] ?? key;
}

/** Company-age bracket code → user-friendly text for the sheet (e.g. gte18 → "Greater
 *  than 18 months"). Falls back to the raw value for anything unmapped. */
const COMPANY_AGE_LABELS: Record<string, string> = {
  young: 'Less than 18 months',
  old: 'Greater than 18 months',
  lt18: 'Less than 18 months', lt_18: 'Less than 18 months', lte18: 'Less than 18 months',
  gt18: 'Greater than 18 months', gte18: 'Greater than 18 months', gte_18: 'Greater than 18 months',
};
// Company Age Bracket is a Private-Limited-only concept (SECP incorporation age drives
// which SECP forms apply). Blank for every other business type.
function companyAgeBracketLabel(v: any, businessType?: any): string {
  if (String(businessType ?? '').toLowerCase() !== 'pvt_public_ltd') return '';
  const key = String(v ?? '').trim();
  if (!key) return '';
  return COMPANY_AGE_LABELS[key.toLowerCase()] ?? key;
}

/** MonthlySales is derived, not collected: annual sales ÷ 12 (rounded to the nearest
 *  whole PKR). Blank when annual sales isn't a usable positive number. */
function monthlySalesFromAnnual(annual: any): string {
  const n = Number(String(annual ?? '').replace(/[^0-9.]/g, ''));
  if (!isFinite(n) || n <= 0) return '';
  return String(Math.round(n / 12));
}

/** GeographiesInvolved: every merchant onboarded here is a Pakistan-registered
 *  business (provinces are Pakistani), so default the geography to "Pakistan" when
 *  it isn't explicitly stored — never blank, never manual. */
function geographiesInvolved(app: any): string {
  const existing = String(app.GeographiesInvolved ?? '').trim();
  return existing || 'Pakistan';
}

export interface SyncDocument {
  /** OCR document type, e.g. 'cnic_package', 'utility_bill'. */
  documentType: string;
  /** Original upload field name, e.g. 'cnic_owner', 'utility_company', 'moa'. */
  uploadField: string;
  originalFileName: string;
  mimeType: string;
  /** Lowercase extension including the dot, e.g. '.pdf'. Empty string if none. */
  extension: string;
  /** File size in bytes. */
  size: number;
  /** Upload timestamp (ISO), or null if unknown. */
  uploadedAt: string | null;
  contentBase64: string;
}

export interface SyncPayload {
  application: Record<string, any>;
  merchant: {
    applicationId: string;
    businessName: string | null;
    shortName: string | null;
    businessType: string | null;
    status: string | null;
    createdAt: string | null;
  };
  documents: SyncDocument[];
  sync: { source: string; version: string; syncedAt: string };
}

export interface SyncResult {
  enabled: boolean;
  posted: boolean;
  documents: number;
  status: 'sent' | 'failed' | 'skipped';
  error: string | null;
}

function toIso(value: any): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/** Date-only (YYYY-MM-DD) for the sheet — DateOfIncorporation is a DATE, not a timestamp. */
function toDateOnly(value: any): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/**
 * Build the Apps Script payload for one application.
 *
 * The document base64 is the ONLY heavy field. Nothing internal is included: no
 * local paths, no OCR cache, no DB connection info — the fields are selected
 * explicitly rather than spread, so nothing leaks by accident.
 */
async function buildPayload(applicationId: string): Promise<SyncPayload | null> {
  const application = await repo.getApplicationRow(applicationId);
  if (!application) {
    console.error(`[gsync] application ${applicationId} not found — skipping`);
    return null;
  }

  const baseDir = resolveUploadsBaseDir();
  const documents: SyncDocument[] = [];

  // Merchant KYC documents are copied to Drive ONLY once KYC is approved — never at
  // submit or during the correction loop. Earlier syncs still push the sheet row
  // (details) but carry no document bytes. Status stays 'approved' through the
  // downstream sales/agreement/integration/live phases, so the files stay mirrored.
  const isKycApproved = String(application.Status || '').toLowerCase() === 'approved';
  const rows = isKycApproved ? await repo.latestDocuments(applicationId) : [];

  for (const doc of rows) {
    // Apps Script cannot read local disk, so files travel as base64 in the payload.
    const absPath = path.resolve(baseDir, doc.RelativePath);
    if (!fs.existsSync(absPath)) {
      console.warn(`[gsync] local file missing, skipping: ${doc.RelativePath}`);
      continue;
    }
    try {
      const bytes = await fs.promises.readFile(absPath);
      documents.push({
        documentType: doc.DocumentType,               // OCR document type
        uploadField: doc.Slot,                         // original upload field name
        originalFileName: doc.FileName,
        mimeType: doc.MimeType || 'application/octet-stream',
        extension: path.extname(doc.FileName).toLowerCase(),
        size: bytes.length,
        uploadedAt: toIso(doc.UploadedAt),
        contentBase64: bytes.toString('base64'),
      });
    } catch (err: any) {
      console.warn(`[gsync] could not read ${doc.RelativePath}: ${err?.message || err}`);
    }
  }

  // Phase 5.2 #3: also mirror the generated + signed agreements into Drive so they land
  // in the "Generated Agreement" / "Signed Agreement" subfolders (versioned by the script).
  const pushFile = async (relPath: any, documentType: string, uploadField: string, uploadedAt: any) => {
    const rel = String(relPath || '').trim();
    if (!rel) return;
    const abs = path.resolve(baseDir, rel);
    if (!fs.existsSync(abs)) return;
    try {
      const bytes = await fs.promises.readFile(abs);
      documents.push({
        documentType, uploadField, originalFileName: path.basename(abs),
        mimeType: 'application/octet-stream', extension: path.extname(abs).toLowerCase(),
        size: bytes.length, uploadedAt: toIso(uploadedAt), contentBase64: bytes.toString('base64'),
      });
    } catch (err: any) { console.warn(`[gsync] could not read ${rel}: ${err?.message || err}`); }
  };
  await pushFile(application.LegalDraftPath, 'generated_agreement', 'generated_agreement', application.AgreementGeneratedAt);
  await pushFile(application.SignedAgreementPath, 'signed_agreement', 'signed_agreement', application.SignedAgreementUploadedAt);

  // First UBO only is mirrored to the sheet (kyc_ubo, Phase 5.1). Never OCR/verify here.
  const ubo = await firstUbo(applicationId);

  // Latest sales submission for the sales columns.
  const sales = await repo.latestSalesSubmission(applicationId).catch(() => null);
  // Readable services + MDR summary from the sales Channels JSON.
  const servicesMdr = (() => {
    let ch: any[] = [];
    try { ch = JSON.parse(sales?.Channels || '[]'); } catch { ch = []; }
    return ch.map((c: any) => {
      if (c?.channel === 'Cards') return `Cards(L:${c.mdr_local ?? ''}/I:${c.mdr_international ?? ''})`;
      if (c?.channel === '1Bill') return `1Bill(${Object.values(c.mdr_slabs || {}).join('/')})`;
      return `${c?.channel || ''}${c?.mdr != null ? '(' + c.mdr + ')' : ''}`;
    }).filter(Boolean).join('; ');
  })();
  const agStatus = String(application.AgreementStatus || 'not_started');

  // Explicit v2.0 onboarding schema. Only these columns leave the backend — the old
  // BusinessCategory/MonthlyVolume/ContactName/Address/Settlement*/UboList/... columns
  // are deliberately NOT included. Keys and order match SHEET_COLUMNS exactly.
  const sheetApplication: Record<string, any> = {
    // Stable upsert key (one merchant = one row, survives short-name changes).
    ApplicationId: String(application.Id),
    // Company / business
    CompanyName: application.BusinessName ?? '',
    ShortName: application.ShortName ?? '',
    BusinessType: businessTypeLabel(application.BusinessType),
    NatureOfBusiness: application.NatureOfBusiness ?? '',
    NatureOfBusinessOther: application.NatureOfBusinessOther ?? '',
    RegistrationNumber: application.RegistrationNumber ?? '',
    PlaceOfIncorporation: application.PlaceOfIncorporation ?? '',
    DateOfIncorporation: toDateOnly(application.DateOfIncorporation),
    CompanyAgeBracket: companyAgeBracketLabel(application.CompanyAgeBracket, application.BusinessType),
    RegistrationAuthority: application.RegistrationAuthority ?? '',
    GeographiesInvolved: geographiesInvolved(application),
    HeadOfficeAddress: application.HeadOfficeAddress ?? '',
    OutletAddress: application.OutletAddress ?? '',
    Website: application.WebsiteUrl ?? '',
    // UBO contact (before NTN, matching the old sheet order)
    UboPhone: ubo?.Phone ?? '',
    UboEmail: ubo?.Email ?? '',
    NTN: application.NTN ?? '',
    // First UBO identity — merchant-entered + OCR-populated
    UboName: ubo?.Name ?? '',
    UboCnic: ubo?.Cnic ?? '',
    UboFatherName: ubo?.FatherName ?? '',
    UboGender: ubo?.Gender ?? '',
    UboIssueDate: toDateOnly(ubo?.IssueDate),
    UboExpiryDate: toDateOnly(ubo?.ExpiryDate),
    UboDateOfBirth: toDateOnly(ubo?.DateOfBirth),
    UboNationality: ubo?.Nationality ?? '',
    UboResidentialAddress: ubo?.ResidentialAddress ?? '',
    UboPlaceOfStay: ubo?.PlaceOfStay ?? '',
    // Financials + bank
    AnnualSales: application.AnnualSales ?? '',
    MonthlySales: monthlySalesFromAnnual(application.AnnualSales),
    AverageTransaction: application.AverageTransaction ?? '',
    IBAN: application.Iban ?? '',
    AccountTitle: application.AccountTitle ?? '',
    BankName: application.BankName ?? '',
    BranchName: application.BranchName ?? '',
    BranchCode: application.BranchCode ?? '',
    // Contact
    DocumentContactEmail: application.DocumentContactEmail ?? '',
    // Sales + Sales Head
    SalesPOC: sales?.SalesPOC ?? sales?.SalesPoc ?? '',
    SettlementTime: sales?.SettlementTime ?? '',
    ServicesMDR: servicesMdr,
    SalesNotes: sales?.Notes ?? '',
    SalesHeadComment: sales?.RejectionComment ?? '',
    // Integration
    IntegrationType: integrationTypeLabel(application.IntegrationType),
    CallbackUrl: application.CallbackUrl ?? '',
    AllowedIPs: application.WhitelistIp ?? '',
    LiveWebsiteUrl: application.SuccessRedirectUrl ?? '',
    // Account creation
    LiveStatus: agStatus === 'live' ? 'Live' : (agStatus === 'live_requested' ? 'Go-live requested' : ''),
    ActivatedBy: application.ActivatedBy ?? '',
    ActivatedDate: toIso(application.ActivatedAt) ?? '',
  };

  return {
    application: sheetApplication,                      // v2.0 onboarding schema, keys = SHEET_COLUMNS
    merchant: {
      applicationId: String(application.Id),
      businessName: application.BusinessName ?? null,
      shortName: application.ShortName ?? null,          // Drive folder name = short name (lowercased by the script)
      businessType: application.BusinessType ?? null,
      // 'declined' = a correction request → "Discrepancy"; 'rejected' = permanent → "Declined".
      status: application.Status === 'declined' ? 'Discrepancy'
        : application.Status === 'rejected' ? 'Declined'
        : (application.Status ?? null),
      createdAt: toIso(application.CreatedAt),
    },
    documents,
    sync: { source: 'Swich KYC Backend', version: PAYLOAD_VERSION, syncedAt: new Date().toISOString() },
  };
}

/**
 * Build the payload and POST it to the Apps Script web app. Never throws.
 * Returns a small result for logging/monitoring.
 */
export async function syncApplication(applicationId: string): Promise<SyncResult> {
  const result: SyncResult = { enabled: config.sync.enabled, posted: false, documents: 0, status: 'skipped', error: null };
  if (!config.sync.enabled) return result;
  if (!config.sync.scriptUrl) {
    console.error('[gsync] enabled but GOOGLE_SCRIPT_URL is not set — skipping');
    result.error = 'GOOGLE_SCRIPT_URL not set';
    return result;
  }

  let payload;
  try {
    payload = await buildPayload(applicationId);
  } catch (err: any) {
    result.status = 'failed';
    result.error = `build payload: ${err?.message || err}`;
    console.error(`[gsync] ${applicationId}: ${result.error}`);
    return result;
  }
  if (!payload) return result;
  result.documents = payload.documents.length;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.sync.timeoutMs);
  try {
    const res = await fetch(config.sync.scriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
      // Apps Script /exec 302-redirects to a googleusercontent.com host; follow it.
      redirect: 'follow',
    });
    result.posted = true;
    const text = await res.text();
    if (!res.ok) {
      result.status = 'failed';
      result.error = `HTTP ${res.status}: ${text.slice(0, 300)}`;
      console.error(`[gsync] ${applicationId}: Apps Script returned HTTP ${res.status}`);
    } else {
      // Apps Script ALWAYS returns HTTP 200 — even on a logical failure — so the
      // outcome is in the JSON body's `ok` field, not the status code.
      let bodyOk = true;
      let bodyErr: string | null = null;
      try {
        const body = JSON.parse(text);
        bodyOk = body.ok !== false;
        bodyErr = body.error ?? null;
        // Persist the Drive folder id + link the script created/reused, so the DB and any
        // later lookups know where a merchant's documents live.
        if (bodyOk && (body.folderId || body.folderUrl)) {
          await repo.saveDriveFolder(applicationId, body.folderId ?? null, body.folderUrl ?? null).catch(() => {});
        }
      } catch {
        // Non-JSON 200 (e.g. an Apps Script auth/HTML page) — treat as failure.
        bodyOk = false;
        bodyErr = `unexpected non-JSON response: ${text.slice(0, 200)}`;
      }
      if (bodyOk) {
        result.status = 'sent';
        console.log(`[gsync] ${applicationId}: synced ${result.documents} document(s) via Apps Script`);
      } else {
        result.status = 'failed';
        result.error = bodyErr || 'Apps Script reported failure';
        console.error(`[gsync] ${applicationId}: Apps Script reported failure — ${result.error}`);
      }
    }
  } catch (err: any) {
    result.status = 'failed';
    result.error = err?.name === 'AbortError' ? `timeout after ${config.sync.timeoutMs}ms` : String(err?.message || err);
    console.error(`[gsync] ${applicationId}: POST failed — ${result.error}`);
  } finally {
    clearTimeout(timer);
  }
  return result;
}

/**
 * Fire-and-forget entry point for the verification hook and routes. Never rejects,
 * so an Apps Script outage can never surface in the KYC request path. The `app`
 * parameter is accepted for call-site compatibility but not needed — the fresh row
 * is read from SQL inside.
 */
export function syncApplicationInBackground(applicationId: string, _app?: any): void {
  if (!config.sync.enabled) return;
  syncApplication(applicationId).catch((err) => {
    console.error(`[gsync] background sync failed for ${applicationId}: ${err?.message || err}`);
  });
}

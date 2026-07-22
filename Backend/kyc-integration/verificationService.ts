/**
 * Verification orchestrator.
 *
 * Mirrors the pipeline's VerificationService.verify() step for step, but sourced
 * from Swich's own storage and database. This is the only genuinely new logic in
 * the integration — everything it calls is either the pipeline's engine, unchanged,
 * or one of the adapters in this folder.
 *
 * Order matters and is deliberate:
 *   documents -> OCR -> document-type check -> field extraction -> merge
 *             -> validation -> decision -> persist
 *
 * A document whose type check says `mistyped` is skipped BEFORE extraction, on the
 * pipeline's reasoning that reading an address off the wrong file invents evidence
 * that does not exist.
 *
 * Not yet wired in (see OCR-INTEGRATION-PLAN.md):
 *   - website compliance checks: WebsiteService is not ported, so a neutral result
 *     is passed. It cannot trigger a reject, which is the safe direction.
 *   - director/partner roster reconciliation: Swich stores UBOs as a JSON blob
 *     rather than rows, so the roster is empty and cannot contribute a reject.
 */

import { config } from './config.js';
import * as storage from './storage.js';
import * as ocrService from './ocrService.js';
import * as repo from './repositories.js';
import { isSupportedBusinessType, toMerchant } from './documentTypeMap.js';

export { toMerchant };

// The pipeline engine, copied verbatim under kyc-engine/.
// @ts-expect-error - plain JS, no type declarations shipped upstream
import { ValidationService } from '../kyc-engine/services/ValidationService.js';
// @ts-expect-error - plain JS
import { DecisionService } from '../kyc-engine/services/DecisionService.js';
// @ts-expect-error - plain JS
import { extractFields, analyzeCnicPackage, collectCnics } from '../kyc-engine/services/FieldExtractionService.js';
// @ts-expect-error - plain JS
import { verifyDocumentType, isAcceptableAlternative } from '../kyc-engine/utils/documentType.js';
// @ts-expect-error - plain JS
import { DocumentType } from '../kyc-engine/config/constants.js';

/** Document types whose text may legitimately mention the company name. */
const COMPANY_NAME_DOC_TYPES = new Set([
  'ntn', 'certificate_of_incorporation', 'moa', 'aoa', 'form_a', 'form_29', 'form_c', 'form_1', 'partnership_deed',
]);

/** Website result that cannot influence the verdict, used until WebsiteService is ported. */
const NEUTRAL_WEBSITE = Object.freeze({
  overall_result: 'skipped',
  business_address: null,
  business_name: null,
  confidence: null,
  missing: [] as string[],
  note: 'Website checks are not enabled in this deployment.',
});

export interface VerificationOutcome {
  runId: string;
  status: repo.VerificationStatus;
  confidence: number | null;
  reason: string | null;
  technicalReason: string | null;
  documentsRead: number;
  fieldsExtracted: number;
  ocrMsTotal: number;
  cacheHits: number;
}

/**
 * OCR a single document, using the persisted cache when the bytes are unchanged.
 *
 * The cache is keyed on the SHA-256 of the file, so the same document uploaded into
 * two slots — common for director CNIC packages — is read once.
 */
async function getOcr(
  applicationId: string,
  doc: storage.StoredDocument,
  runCache: Map<string, any>,
): Promise<{ ocr: any; ms: number; cached: boolean; documentId: string }> {
  const buffer = storage.readDocument(doc.relativePath);
  const fileHash = storage.sha256(buffer);
  const row = await repo.upsertDocument(applicationId, doc, fileHash);

  const inRun = runCache.get(fileHash);
  if (inRun) return { ocr: inRun, ms: 0, cached: true, documentId: row.Id };

  const persisted = repo.parseOcrCache(row) ?? await repo.findCachedOcrByHash(fileHash);
  if (persisted?.full_text != null) {
    runCache.set(fileHash, persisted);
    return { ocr: persisted, ms: 0, cached: true, documentId: row.Id };
  }

  await repo.setOcrStatus(row.Id, 'running');
  const started = Date.now();
  const result = await ocrService.extract(buffer, { fileName: doc.fileName });
  const ms = Date.now() - started;

  const confidence = ocrService.meanLineConfidence(result);
  const cache = { ...ocrService.leanOcr(result), confidence, file_hash: fileHash };
  await repo.cacheOcr(row.Id, { cache, confidence, ms });
  runCache.set(fileHash, cache);

  return { ocr: cache, ms, cached: false, documentId: row.Id };
}

/**
 * Run verification for one application.
 *
 * Throws only on a genuinely unexpected failure. Anything attributable to the
 * merchant's documents resolves to a verdict instead.
 */
export async function verify(applicationId: string, app: any): Promise<VerificationOutcome> {
  const runId = await repo.createRun(applicationId);
  const merchant = toMerchant(app);

  try {
    if (!isSupportedBusinessType(app.BusinessType)) {
      // NGO/Trust has no document set in the pipeline. Route to a human rather than
      // evaluating it against rules that were never written for it.
      const reason = 'This business type is reviewed manually.';
      await repo.completeRun(runId, {
        status: 'manual_review', confidence: 0, reason,
        technicalReason: `unsupported_business_type: ${app.BusinessType}`,
        aiModel: null, ocrEngine: null,
        result: { decision: { status: 'manual_review', reason } },
      });
      await repo.updateApplicationVerification(applicationId, 'manual_review', 0);
      return { runId, status: 'manual_review', confidence: 0, reason,
        technicalReason: `unsupported_business_type: ${app.BusinessType}`,
        documentsRead: 0, fieldsExtracted: 0, ocrMsTotal: 0, cacheHits: 0 };
    }

    const documents = storage.listLatestDocuments(applicationId);
    const runCache = new Map<string, any>();
    const ocrRows: any[] = [];
    const presentDocTypes: string[] = [];
    const mistypedDocs: any[] = [];
    const alternativeDocs: any[] = [];
    const allCnics: string[] = [];
    let companyNameCorpus = '';
    let extractorUnavailable = false;
    let ocrMsTotal = 0;
    let cacheHits = 0;
    let ocrEngine: string | null = null;

    for (const doc of documents) {
      if (!storage.isOcrReadable(doc.fileName)) {
        // Stored but unreadable (e.g. a .docx). Recorded as skipped so the missing
        // document rule can still see the slot was filled.
        presentDocTypes.push(doc.documentType);
        continue;
      }

      let ocr: any;
      let documentId: string;
      try {
        const r = await getOcr(applicationId, doc, runCache);
        ocr = r.ocr; documentId = r.documentId;
        ocrMsTotal += r.ms;
        if (r.cached) cacheHits += 1;
        ocrEngine = ocr.engine || ocrEngine;
      } catch (err: any) {
        // A document that cannot be read is evidence we do not have, not a crash.
        console.error(`[kyc] OCR failed for ${doc.fileName}: ${err.message}`);
        continue;
      }

      presentDocTypes.push(doc.documentType);

      const text = ocr.full_text || '';
      if (COMPANY_NAME_DOC_TYPES.has(doc.documentType)) companyNameCorpus += `\n${text}`;

      const verdict = verifyDocumentType(text, doc.documentType);
      if (verdict.verdict === 'mistyped') {
        const entry = { document_type: doc.documentType, file_name: doc.fileName, looks_like: verdict.looksLike, detail: verdict.reason };
        if (isAcceptableAlternative(doc.documentType, verdict.looksLike)) alternativeDocs.push(entry);
        else mistypedDocs.push(entry);
        // Deliberately no extraction: fields read off the wrong document would be
        // presented as evidence about this one.
        continue;
      }

      try {
        const fields = doc.documentType === DocumentType.CNIC_PACKAGE
          ? (await analyzeCnicPackage(ocr, { ubo: null, directors: [], partners: [] })).rows
          : await extractFields(ocr, doc.fileName, doc.documentType);
        for (const f of fields) ocrRows.push({ ...f, document_name: doc.fileName, document_id: documentId });
        allCnics.push(...collectCnics(ocr));
      } catch (err: any) {
        if (err?.extractorUnavailable) {
          // Ollama is down. The engine forces manual_review rather than passing
          // documents it never actually read.
          extractorUnavailable = true;
          console.error('[kyc] field extractor unavailable — routing to manual review');
        } else {
          console.error(`[kyc] extraction failed for ${doc.fileName}: ${err.message}`);
        }
      }
    }

    const merge = ValidationService.mergeByPriority(ocrRows);
    const validation = ValidationService.run({
      merchant,
      ocrFields: merge.fields,
      presentDocTypes,
      ocrCnics: [...new Set(allCnics)],
      documentText: companyNameCorpus,
      websiteAddress: null,
      websiteBusinessName: null,
      mistypedDocs,
      alternativeDocs,
    });

    const cross = ValidationService.crossDocument(ocrRows);
    validation.findings.push(...(cross.findings || []));
    validation.reviewReasons.push(...(cross.reviewReasons || []));

    const decision = await DecisionService.decide({
      validation,
      roster: [],
      website: NEUTRAL_WEBSITE,
      extractorUnavailable,
    });

    const audit = ValidationService.buildAudit({ merge, findings: validation.findings, merchant });

    await repo.bulkInsertOcrResults(applicationId, runId, ocrRows.map((r) => ({
      documentId: r.document_id ?? null,
      documentName: r.document_name ?? null,
      fieldName: r.field_name,
      ocrValue: r.ocr_value ?? null,
      confidence: r.confidence ?? null,
      extractionMethod: r.extraction_method ?? null,
      pageNumber: r.page_number ?? null,
      boundingBox: r.bounding_box ?? null,
    })));

    await repo.completeRun(runId, {
      status: decision.status,
      confidence: decision.confidence ?? null,
      reason: decision.reason ?? null,
      technicalReason: decision.technical_reason ?? null,
      aiModel: decision.source ?? null,
      ocrEngine,
      result: { validation, decision, audit, website: NEUTRAL_WEBSITE, roster: [] },
    });
    await repo.updateApplicationVerification(applicationId, decision.status, decision.confidence ?? null);

    return {
      runId,
      status: decision.status,
      confidence: decision.confidence ?? null,
      reason: decision.reason ?? null,
      technicalReason: decision.technical_reason ?? null,
      documentsRead: presentDocTypes.length,
      fieldsExtracted: ocrRows.length,
      ocrMsTotal,
      cacheHits,
    };
  } catch (err: any) {
    // An unexpected failure must not leave the run stuck in 'verifying' — that
    // state is the only marker of interrupted work, and a permanently stuck row
    // would be re-queued forever by the startup sweep.
    console.error(`[kyc] verification crashed for ${applicationId}:`, err);
    await repo.completeRun(runId, {
      status: 'error', confidence: 0,
      reason: 'Verification could not be completed. Our team will review manually.',
      technicalReason: `${err?.name || 'Error'}: ${err?.message || String(err)}`,
      aiModel: null, ocrEngine: null, result: {},
    }).catch(() => {});
    await repo.updateApplicationVerification(applicationId, 'error', 0).catch(() => {});
    throw err;
  }
}

/**
 * Fire-and-forget entry point for the upload routes.
 *
 * Verification takes minutes on a multi-document application, far longer than an
 * HTTP request should wait, so the route returns immediately. Errors are logged
 * rather than rethrown: an unhandled rejection here would take down the process.
 */
export function verifyInBackground(applicationId: string, app: any): void {
  verify(applicationId, app).catch((err) => {
    console.error(`[kyc] background verification failed for ${applicationId}:`, err?.message || err);
  });
}

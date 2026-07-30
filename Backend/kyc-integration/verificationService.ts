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
 * Website compliance is a real crawl (websiteService.ts, ported from the old
 * backend) for merchants that provide a URL; a neutral result is used otherwise.
 *
 * Not yet wired in (see OCR-INTEGRATION-PLAN.md):
 *   - director/partner roster reconciliation: Swich stores UBOs as a JSON blob
 *     rather than rows, so the roster is empty and cannot contribute a reject.
 */

import { config } from './config.js';
import * as storage from './storage.js';
import * as ocrService from './ocrService.js';
import * as repo from './repositories.js';
import * as onboarding from './onboardingRepository.js';
import { isSupportedBusinessType, toMerchant } from './documentTypeMap.js';
import { syncApplicationInBackground } from './googleSync.js';
import { checkWebsite } from './websiteService.js';

export { toMerchant };

// The pipeline engine, copied verbatim under kyc-engine/.
// @ts-expect-error - plain JS, no type declarations shipped upstream
import { ValidationService } from '../kyc-engine/services/ValidationService.js';
// @ts-expect-error - plain JS
import { DecisionService } from '../kyc-engine/services/DecisionService.js';
// @ts-expect-error - plain JS
import { extractFields, analyzeCnicPackage, collectCnics, extractCnicFields } from '../kyc-engine/services/FieldExtractionService.js';
// Wrapper-layer extraction for documents the engine does not read (MOA/AOA/incorporation).
import { extractCompanyDoc, detectCombinedMoaAoa, COMPANY_DOC_TYPES } from './docExtraction.js';
// @ts-expect-error - plain JS
import { verifyDocumentType, label as docLabel } from '../kyc-engine/utils/documentType.js';
// @ts-expect-error - plain JS
import { DocumentType, REJECT_REASONS } from '../kyc-engine/config/constants.js';

/** Document types whose text may legitimately mention the company name. */
const COMPANY_NAME_DOC_TYPES = new Set([
  'ntn', 'certificate_of_incorporation', 'moa', 'aoa', 'form_a', 'form_29', 'form_c', 'form_1', 'partnership_deed',
]);

/** Neutral website result for merchants that provided no URL — cannot influence the verdict. */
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

  // Milestone audit events for the admin timeline. Fire-and-forget: a logging
  // failure must never fail the run or change the verdict.
  const logMilestone = (eventType: string, details?: any) =>
    repo.insertAuditEvent(applicationId, eventType, { details })
      .catch((e: any) => console.error(`[kyc] audit ${eventType} failed: ${e?.message || e}`));

  try {
    // Merchant-declared UBOs drive CNIC↔person matching in the package analysis. The
    // engine fully extracts the identity of the person in the `ubo` role; the rest are
    // matched by CNIC/name (name + number only). An unmatched CNIC is never guessed —
    // the engine reports it and the decision routes to manual review.
    const merchantUbos = await onboarding.listUbos(applicationId);
    // Declared directors/partners (Pvt/Public Ltd) — JSON [{name, cnic, position}].
    const declaredDP: any[] = (() => { try { return JSON.parse(app.DirectorsList || '[]'); } catch { return []; } })();
    const isPartner = (d: any) => String(d.position || '').toLowerCase().startsWith('part');
    const uboRoster = {
      ubo: merchantUbos[0] ? { name: merchantUbos[0].Name, cnic: merchantUbos[0].Cnic } : null,
      directors: [
        ...merchantUbos.slice(1).map((u) => ({ director_name: u.Name, director_cnic: u.Cnic })),
        ...declaredDP.filter((d) => !isPartner(d)).map((d) => ({ director_name: d.name, director_cnic: d.cnic })),
      ],
      partners: declaredDP.filter(isPartner).map((d) => ({ partner_name: d.name, partner_cnic: d.cnic })),
    };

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
    const companyDocSeen = new Set<string>();   // de-dup MOA/AOA/incorporation extraction (esp. combined MOA+AOA files)
    // STRICT slot matching: any document whose content does not match the slot it
    // was uploaded into is a "wrong document" — flagged for review, never silently
    // accepted as an alternative. (Chosen over the engine's ACCEPTABLE_ALTERNATIVES
    // leniency so a mis-upload — e.g. a Certificate of Incorporation in the Form C
    // slot — is always surfaced to a reviewer.)
    const wrongDocs: Array<{ slot: string; fileName: string; looksLike: string | null }> = [];
    const allCnics: string[] = [];
    let companyNameCorpus = '';
    let allDocsText = '';   // full OCR text of EVERY document, for the whole-document name scan
    let extractorUnavailable = false;
    let ocrMsTotal = 0;
    let cacheHits = 0;
    let ocrEngine: string | null = null;
    let cnicPkgOcr: any = null;   // the CNIC-package OCR, for per-UBO identity extraction
    let cnicPkg: any = null;      // FULL analyzeCnicPackage result (missing/unreadable/nameChecks/roster) — not just .rows
    let ocrOkCount = 0;

    // If earlier runs exist, this verify() is a re-verification triggered by a merchant
    // correction — mark the new OCR cycle so the audit timeline shows the fresh cycle.
    if (await repo.priorRunCount(applicationId, runId) > 0) {
      await logMilestone('new_ocr_cycle');
    }
    await logMilestone('ocr_started', { documents: documents.length });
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
        ocrOkCount += 1;
      } catch (err: any) {
        // The document WAS uploaded — an OCR failure (timeout, faint scan, worker crash)
        // means we couldn't READ it, not that the merchant never provided it. Record the
        // slot as present so it routes through the normal low-confidence / manual-review
        // path instead of being falsely reported as a MISSING document and hard-rejected
        // (which spuriously asked merchants to re-upload readable MOA/AOA/CNIC files).
        console.error(`[kyc] OCR failed for ${doc.fileName}: ${err.message}`);
        presentDocTypes.push(doc.documentType);
        continue;
      }

      presentDocTypes.push(doc.documentType);

      const text = ocr.full_text || '';
      allDocsText += `\n${text}`;
      if (COMPANY_NAME_DOC_TYPES.has(doc.documentType)) companyNameCorpus += `\n${text}`;

      const verdict = verifyDocumentType(text, doc.documentType);
      if (verdict.verdict === 'mistyped') {
        // Strict: whatever it "looks like", it is not what this slot expects → wrong.
        wrongDocs.push({ slot: doc.documentType, fileName: doc.fileName, looksLike: verdict.looksLike });
        // Deliberately no extraction: fields read off the wrong document would be
        // presented as evidence about this one.
        continue;
      }

      try {
        let fields: any[];
        if (doc.documentType === DocumentType.CNIC_PACKAGE) {
          cnicPkgOcr = ocr;
          // Keep the WHOLE analysis (missing people, unreadable-page count, name checks,
          // duplicates, roster) — not just the field rows. Dropping it removed the
          // "blurry CNIC → review, not reject" fail-safe and left the decision roster empty.
          cnicPkg = await analyzeCnicPackage(ocr, uboRoster);
          fields = cnicPkg.rows;
        } else {
          fields = await extractFields(ocr, doc.fileName, doc.documentType);
          // Wrapper (Phases 3–5): the engine reads no fields from MOA / AOA / incorporation.
          // Extract them here with document-specific prompts + date normalisation. A single
          // combined MOA+AOA file (or the same file in two slots) is extracted only once.
          const dt = String(doc.documentType);
          // De-dup on CONTENT, not filename: a combined MOA+AOA PDF uploaded to both the
          // moa and aoa slots has slot-prefixed names but identical text, so we extract it
          // exactly once (Phase 4). The single extraction uses the MOA+AOA union field set.
          const contentSig = `${text.length}|${text.slice(0, 200)}`;
          if (COMPANY_DOC_TYPES.has(dt) && !companyDocSeen.has(contentSig)) {
            companyDocSeen.add(contentSig);
            const combined = detectCombinedMoaAoa(text).combined;
            const companyRows = await extractCompanyDoc(text, dt, combined);
            fields = [...fields, ...companyRows];
          }
        }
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

    // OCR phase milestone — "failed" only if documents were present but none could be read.
    const ocrDidFail = documents.length > 0 && ocrOkCount === 0;
    await logMilestone(
      ocrDidFail ? 'ocr_failed' : 'ocr_completed',
      {
        documents: documents.length, read: ocrOkCount, ms: ocrMsTotal,
        // Human-readable reason on the audit timeline when OCR fails, so a reviewer sees
        // WHY (rather than a bare "OCR failed").
        ...(ocrDidFail
          ? { message: `${documents.length} uploaded document(s) could not be read (e.g. blurry scan, wrong file, or unsupported format). Please re-upload clear copies.` }
          : {}),
      },
    );

    // ── Website compliance ─────────────────────────────────────────────────────
    // Real crawl (WebsiteService, ported from the old backend). Runs before the
    // engine so its address / business-name cross-checks can use the result. Only
    // for merchants that provided a URL; otherwise the neutral (skipped) result
    // preserves the prior "no website" behaviour and no milestone is logged.
    let website: any = NEUTRAL_WEBSITE;
    if (merchant.website) {
      await logMilestone('website_started', { url: merchant.website });
      try {
        website = await checkWebsite(merchant.website, merchant.outlet_address ?? null, {
          shortName: merchant.short_name ?? null,
          companyName: merchant.company_name ?? null,
        });
      } catch (e: any) {
        console.error(`[kyc] website check failed: ${e?.message || e}`);
        website = NEUTRAL_WEBSITE;
      }
      // "failed" reflects whether the CRAWL could run (reachable), not the compliance
      // verdict — a reachable site that's merely missing policies still crawled fine.
      await logMilestone(
        website.reachable === false ? 'website_failed' : 'website_completed',
        { result: website.overall_result, reachable: website.reachable, missing: website.missing },
      );
    }

    // UBO ↔ director/partner cross-check (MOA/AOA). A UBO is often one of the directors/
    // partners, so a match is the EXPECTED, valid case — recorded as evidence, never a
    // missing-UBO discrepancy. (MOA/AOA carry no incorporation date/place, so none is checked.)
    try {
      const { directorsFromRows, uboAmongDirectors } = await import('./docExtraction.js');
      const roster = directorsFromRows(ocrRows as any);
      if (roster.names.length || roster.cnics.length) {
        for (const u of merchantUbos) {
          const m = uboAmongDirectors({ name: u.Name, cnic: u.Cnic }, roster);
          ocrRows.push({
            field_name: 'ubo_director_check',
            ocr_value: m.matched
              ? `UBO "${u.Name}" is a director/partner in MOA/AOA (${m.how} match) — valid`
              : `UBO "${u.Name}" not found among MOA/AOA directors/partners — review`,
            confidence: 1, extraction_method: 'wrapper:ubo-director-xcheck',
            document_name: 'MOA/AOA', document_id: null,
          } as any);
        }
      }
    } catch (e: any) { console.error('[kyc] ubo-director cross-check skipped:', e?.message || e); }

    const merge = ValidationService.mergeByPriority(ocrRows);
    const validation = ValidationService.run({
      merchant,
      ocrFields: merge.fields,
      presentDocTypes,
      ocrCnics: [...new Set(allCnics)],
      documentText: companyNameCorpus,
      websiteAddress: website.business_address ?? null,
      websiteBusinessName: website.business_name ?? null,
      // Strict wrong-document handling is done below, so the engine's own
      // mistyped/alternative logic is bypassed here.
      mistypedDocs: [],
      alternativeDocs: [],
    });

    const cross = ValidationService.crossDocument(ocrRows);
    validation.findings.push(...(cross.findings || []));
    validation.reviewReasons.push(...(cross.reviewReasons || []));

    // Flag every wrong document prominently and route the application to manual
    // review. Not a hard reject (a reviewer decides) — but never silently accepted.
    for (const w of wrongDocs) {
      const expected = docLabel(w.slot);
      const looksLike = w.looksLike ? docLabel(w.looksLike) : 'a different document';
      validation.findings.push({
        check: `wrong_document:${w.slot}`,
        ok: false,
        severity: 'critical',
        slot: w.slot,
        file_name: w.fileName,
        expected,
        looks_like: looksLike,
        detail: `The "${expected}" slot contains "${w.fileName}", which looks like ${looksLike}. `
          + `The expected ${expected} does not appear to have been provided.`,
      });
      validation.reviewReasons.push(`wrong_document:${w.slot}`);
    }

    // ── Whole-document company-name safety net ─────────────────────────────────
    // A single NTN can cover several businesses, and the declared name may appear
    // only as loose/spaced text (e.g. "REDNBED" printed "RED N BED" in an address
    // line). The engine's whole-word matcher misses that. So, as a fallback, scan
    // the FULL OCR text of every document with a bare-alphanumeric substring check;
    // if the declared name is present anywhere, clear the name mismatch so it does
    // not hard-reject. (Only clears company-name; every other check is untouched.)
    try {
      const declared = (merchant as any).company_name;
      const nameMiss = validation.findings.find(
        (f: any) => f.check === 'compare:company_name' && f.ok === false,
      );
      if (declared && nameMiss) {
        const fold = (s: any) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const needle = fold(declared);
        if (needle.length >= 4 && fold(allDocsText).includes(needle)) {
          nameMiss.ok = true;
          nameMiss.severity = 'low';
          nameMiss.verified_in = 'document_body_lenient';
          validation.rejectReasons = (validation.rejectReasons || [])
            .filter((r: any) => r !== REJECT_REASONS.COMPANY_MISMATCH);
          console.log(`[kyc] company_name "${declared}" found in full document text (lenient scan) — cleared name mismatch`);
        }
      }
    } catch (e: any) {
      console.error('[kyc] lenient company-name scan failed:', e?.message || e);
    }

    // ── CNIC-package completeness + roster reconciliation (restored) ──────────────
    // analyzeCnicPackage reports who is MISSING, how many pages were UNREADABLE, per-
    // person name checks and duplicate CNICs. Previously only its field rows were kept,
    // which silently dropped these — so a merely-BLURRY CNIC could be hard-rejected and
    // the decision saw an empty roster. Restore both: a missing person whose page was
    // unreadable routes to REVIEW (fixable by a clearer re-upload); a genuinely absent
    // person is a reject; and the declared directors/partners roster is fed to the
    // decision so it reasons over identity completeness as the old backend did.
    const roster: any[] = [];
    if (cnicPkg) {
      if (!Array.isArray(validation.reviewReasons)) validation.reviewReasons = [];
      if (!Array.isArray(validation.rejectReasons)) validation.rejectReasons = [];
      const missing: any[] = cnicPkg.missing || [];
      validation.findings.push({
        check: 'cnic_package', ok: missing.length === 0,
        severity: missing.length ? (cnicPkg.unreadableCount > 0 ? 'medium' : 'critical') : 'low',
        detected: cnicPkg.people?.length ?? 0,
        missing: missing.map((p: any) => ({ name: p.name, cnic: p.cnic, roles: p.roles })),
        unreadable_pages: cnicPkg.unreadableCount ?? 0,
      });
      if (missing.length) {
        if ((cnicPkg.unreadableCount ?? 0) > 0) {
          missing.forEach((p: any) =>
            validation.reviewReasons.push(`Blurry or unreadable CNIC for ${p.name || 'a declared person'}.`));
        } else {
          validation.rejectReasons.push(REJECT_REASONS.CNIC_PACKAGE_INCOMPLETE);
        }
      }
      if (cnicPkg.duplicates?.length) validation.reviewReasons.push('duplicate_cnics_detected');
      for (const nc of (cnicPkg.nameChecks || [])) {
        if (nc && nc.ok === false) validation.reviewReasons.push('cnic_name_mismatch');
      }
      const rosterFor = (declared: any[], role: string, kind: string) => {
        if (!declared.length) return;
        const miss = missing.filter((p: any) => Array.isArray(p.roles) && p.roles.includes(role));
        roster.push({
          check: `roster:${kind}`, ok: miss.length === 0, source: 'cnic_package',
          declared_count: declared.length, missing_count: miss.length,
          reject: (miss.length && (cnicPkg.unreadableCount ?? 0) === 0)
            ? REJECT_REASONS.CNIC_PACKAGE_INCOMPLETE : null,
        });
      };
      rosterFor(declaredDP.filter((d) => !isPartner(d)), 'director', 'directors');
      rosterFor(declaredDP.filter(isPartner), 'partner', 'partners');
    }

    const decision = await DecisionService.decide({
      validation,
      roster,
      website,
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
      result: { validation, decision, audit, website, roster },
    });
    await repo.updateApplicationVerification(
      applicationId, decision.status, decision.confidence ?? null, toWorkflowUpdate(decision),
    );

    // Correction request on the audit timeline (with the human-readable REASON) for any
    // non-passing verdict. This is what keeps the correction workflow from dead-ending:
    // the merchant-facing Status is now 'declined' (see toWorkflowUpdate) AND a
    // "Correction requested" milestone records WHY, so the merchant re-uploads and the
    // upload → OCR → crawl → verify loop continues until the docs pass.
    if (decision.status === 'reject' || decision.status === 'manual_review') {
      await logMilestone('kyc_declined', {
        message: decision.reason || 'Your documents need correction before we can proceed.',
        verdict: decision.status,
      });
    }

    // ── OCR write-back (Phase 5.x) ────────────────────────────────────────────
    // Populate BLANK onboarding fields from what OCR read; NEVER overwrite a merchant
    // value (the DB uses COALESCE for that). Compare is done by the engine above; this
    // is the "fill the blanks" half. Runs before the Google sync reads the row, so the
    // sheet mirrors the OCR-filled values. Wrapped so a write-back failure can never
    // fail the run or the verdict.
    try {
      const best = (name: string): string | null => {
        const hits = ocrRows.filter((r) => r.field_name === name && r.ocr_value);
        if (!hits.length) return null;
        hits.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
        return String(hits[0].ocr_value);
      };
      await repo.fillApplicationBlanksFromOcr(applicationId, {
        registrationNumber: best('registration_number'),
        placeOfIncorporation: best('place_of_incorporation'),
        registrationAuthority: best('registration_authority'),
        dateOfIncorporation: parseOcrDate(best('date_of_incorporation')),
        ntn: best('ntn'),
        headOfficeAddress: best('ntn_address'),
        outletAddress: best('utility_address'),
      });
      // UBO #1: the engine fully extracts the CNIC identity of the person in the `ubo`
      // role. fillUboFromOcr is COALESCE-only, so merchant Name/CNIC/Email/Phone stay.
      // (Full per-card identity for additional UBOs is a documented follow-up.)
      if (merchantUbos[0]) {
        const uboCnicRaw = String(merchantUbos[0].Cnic || '');
        const digitsOnly = (v: any) => String(v || '').replace(/\D/g, '');
        // A 13-digit CNIC in the standard xxxxx-xxxxxxx-x shape is a Pakistani CNIC →
        // nationality is Pakistani (never read from OCR — it isn't printed on the card).
        const isPakistaniCnic = /^\d{5}-?\d{7}-?\d$/.test(uboCnicRaw.replace(/\s/g, ''));

        // DOB and residential address are not emitted as package rows, so read the UBO's
        // own card identity directly — but only trust it when the extracted CNIC matches
        // the declared UBO, so a multi-card package can't attribute another person's DOB.
        let dob = parseOcrDate(best('date_of_birth'));
        let residential = best('residential_address');
        // OCR emits dd.mm.yyyy strings; parse to Date before the sql.Date bind
        // (an unparsed string makes mssql throw "Invalid date" and drops the whole write).
        let issue = parseOcrDate(best('issue_date'));
        let expiry = parseOcrDate(best('expiry_date'));
        if (cnicPkgOcr) {
          try {
            const ident: any = await extractCnicFields(cnicPkgOcr);
            if (ident && digitsOnly(ident.cnic) === digitsOnly(uboCnicRaw)) {
              dob = dob || parseOcrDate(ident.date_of_birth);
              residential = residential || ident.residential_address || null;
              // Same per-card fallback for issue/expiry: the aggregated best('expiry_date')
              // is often null on a multi-card package even when the card itself shows it,
              // so recover it from the direct per-card CNIC extraction.
              issue = issue || parseOcrDate(ident.issue_date);
              expiry = expiry || parseOcrDate(ident.expiry_date);
            }
          } catch { /* best-effort */ }
        }

        // Pakistani CNIC validity is 10 years, so issue and expiry are exactly 10 years
        // apart. When OCR reads only ONE of them, derive the other. A lone date in the
        // FUTURE can only be the EXPIRY (a card is never issued in the future) that the
        // model mislabelled as the issue date — fix the roles before deriving.
        const addYears = (d: Date, n: number) => { const x = new Date(d.getTime()); x.setFullYear(x.getFullYear() + n); return x; };
        const today = new Date();
        if (issue && !expiry) {
          if (issue.getTime() > today.getTime()) { expiry = issue; issue = addYears(expiry, -10); }
          else { expiry = addYears(issue, 10); }
        } else if (expiry && !issue) {
          issue = addYears(expiry, -10);
        }

        await onboarding.fillUboFromOcr(merchantUbos[0].Id, {
          fatherName: best('father_name'),
          gender: best('gender'),
          dateOfBirth: dob,
          issueDate: issue,
          expiryDate: expiry,
          nationality: isPakistaniCnic ? 'Pakistani' : null,
          residentialAddress: residential,
          placeOfStay: best('place_of_stay'),
        });
      }
    } catch (wbErr: any) {
      console.error(`[kyc] OCR write-back failed for ${applicationId}: ${wbErr?.message || wbErr}`);
    }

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
 * Map a decision onto the existing merchant-facing workflow columns.
 *
 * Policy (chosen deliberately, see integration notes):
 *   reject         -> Status 'declined' + reasons in DeclinedFields, so the merchant
 *                     dashboard and the existing re-upload flow show what to fix.
 *   manual_review  -> no workflow change; a human decides. Verdict lives in
 *                     VerificationStatus for the admin.
 *   pass           -> no workflow change; KYC is never auto-approved.
 *   error          -> handled at the call site, no workflow change.
 *
 * DeclinedFields reuses the engine's own merchant-facing wording verbatim
 * (decision.reason, one entry per line) rather than re-deriving reasons — the
 * verification logic stays the single source of truth. Returns null when no
 * workflow change should be made.
 */
/**
 * Parse an OCR date (dd.mm.yyyy, dd-mm-yyyy, dd/mm/yyyy, or ISO) to a Date, or null.
 * Uses UTC midnight so the stored/serialized date is the SAME calendar day the OCR read
 * — a local-time Date shifts back a day when SQL stores it as UTC (PKT is UTC+5), which
 * is what turned "28-10-2025" into "2025-10-27".
 */
function parseOcrDate(s: string | null): Date | null {
  if (!s) return null;
  const m = /^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})$/.exec(s.trim());
  const d = m
    ? new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])))
    : new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function toWorkflowUpdate(decision: any): repo.WorkflowUpdate | null {
  // Correction workflow must never dead-end. ANY non-passing automated verdict a merchant
  // could resolve by re-uploading — 'reject' OR 'manual_review' — generates a correction
  // request (Status 'declined' + reasons in DeclinedFields), so the merchant dashboard
  // shows what to fix and the re-upload → OCR → website → verify loop repeats until the
  // documents pass. 'pass' is never auto-approved (a human approves) and 'error' is
  // handled at the call site, so neither changes the merchant-facing workflow here.
  if (decision?.status !== 'reject' && decision?.status !== 'manual_review') return null;

  const lines = String(decision.reason || '')
    .split('\n').map((s) => s.trim()).filter(Boolean);

  const declinedFields = lines.length
    ? lines.map((reason) => ({ label: 'Document verification', reason }))
    : [{ label: 'Document verification', reason: 'Your documents need correction before we can proceed.' }];

  return { status: 'declined', declinedFields };
}

/**
 * Fire-and-forget entry point for the upload routes.
 *
 * Verification takes minutes on a multi-document application, far longer than an
 * HTTP request should wait, so the route returns immediately. Errors are logged
 * rather than rethrown: an unhandled rejection here would take down the process.
 */
export function verifyInBackground(applicationId: string, app: any): void {
  verify(applicationId, app)
    .then(() => {
      // Google mirror (Drive + Sheet) runs ONLY after verify() resolves — i.e. after
      // the verdict and OCR results are committed to SQL. No-op unless a Google flag
      // is on; reads local files / SQL only; can never fail the workflow.
      syncApplicationInBackground(applicationId, app);
    })
    .catch((err) => {
      // verify() threw before writing a result — skip Drive, per "upload only after
      // the verification result is written to SQL".
      console.error(`[kyc] background verification failed for ${applicationId}:`, err?.message || err);
    });
}

// Validation Engine (spec STEP 9–10). Compares USER-entered values, OCR-extracted
// values, and registration documents, applying the KYC rules. Produces a
// structured findings object plus the field auto-fills (OCR ≥ threshold) — the
// deterministic ground truth the Ollama decision is built on.
import { config } from '../config/index.js';
import {
  namesMatch, digits, isBlankish, companyNamesMatch,
  companyNameSeverity, normalizeCompanyName, companyNamePresentInText, ntnPresentInText,
} from '../utils/fuzzy.js';
import { normalizeDate, datesMatch } from '../utils/dates.js';
import { compareValues, isCoarseLocality } from '../utils/normalize.js';
import { logger } from '../utils/logger.js';
import {
  REQUIRED_DOCS, REJECT_REASONS, MANUAL_REVIEW_REASONS, FieldSource, DocumentType,
  COMPLETABLE_MERCHANT_FIELDS, Severity, docPriority, INCORPORATION_FIELDS, hasNoIncorporation,
  SECP_ONLY_FIELDS, requiresIncorporationDetails,
  COMPANY_TYPES, formsForCompanyAge,
} from '../config/constants.js';

const MERCHANT_FIELD_SET = new Set(COMPLETABLE_MERCHANT_FIELDS);

export const ValidationService = {
  /**
   * @param {object} p
   * @param {object} p.merchant       user-entered form values
   * @param {object} p.ocrFields      { field_name: {value, confidence} } merged across docs
   * @param {string[]} p.presentDocTypes  document_type values actually uploaded
   * @param {object[]} p.ocrCnics     [{cnic, confidence}] seen across identity docs
   * @param {string} p.documentText   concatenated full OCR text of the registration
   *                                  / NTN documents (for whole-document name checks)
   * @param {string} p.websiteAddress      business address found on the merchant's site
   * @param {string} p.websiteBusinessName business/brand name found on the merchant's site
   */
  run({
    merchant, ocrFields, presentDocTypes, ocrCnics = [], documentText = '',
    websiteAddress = null, websiteBusinessName = null, mistypedDocs = [], alternativeDocs = [],
  }) {
    const findings = [];
    const autofills = {};              // field -> {value, source, confidence}
    const rejectReasons = [];
    const reviewReasons = [];
    // Phase 1: partnerships / sole proprietors have no incorporation details.
    const skipIncorporation = hasNoIncorporation(merchant.business_type);
    // Only an SECP-registered company has a registration number / place / date of
    // incorporation. For FBR- or ROF-registered merchants those fields were never
    // asked for and MerchantService stripped them, so they are blank here — without
    // this guard the blank would fall into the AUTOFILL branch below and OCR would
    // quietly repopulate the very fields we just decided do not apply.
    const skipSecpOnly = !requiresIncorporationDetails(merchant);

    // 1. Required documents present for this business type.
    //    Company types (Private / Public / SMC) additionally file statutory forms
    //    chosen by the company's AGE, derived from date_of_incorporation:
    //      • incorporated < 18 months → Form 1 only
    //      • incorporated ≥ 18 months → Form A + Form 29
    //    Partnerships never require a Letter of Incorporation.
    let required = REQUIRED_DOCS[merchant.business_type] || [];
    if (COMPANY_TYPES.includes(merchant.business_type)) {
      required = [...required, ...formsForCompanyAge(merchant)];
    }
    // Legacy grandfathering: merchants onboarded before the single CNIC-package
    // upload satisfied the identity requirement with cnic_front + cnic_back
    // (+ the combined 'cnic' doc where a roster applies).
    const hasLegacyCnics = [DocumentType.CNIC_FRONT, DocumentType.CNIC_BACK]
      .every((t) => presentDocTypes.includes(t));
    // A document whose CONTENT is a different document does not satisfy the
    // requirement it was filed against. Presence of a ROW was previously enough, so
    // uploading one file into two slots satisfied both — see documentType.js.
    const mistypedTypes = new Set(mistypedDocs.map((d) => d.document_type));
    const effectivePresent = presentDocTypes.filter((t) => !mistypedTypes.has(t));
    // An accepted alternative SATISFIES presence (so it can never trigger a rejection)
    // but always raises a review flag, so a human confirms the substitution.
    for (const d of alternativeDocs) {
      reviewReasons.push(`document_alternative_accepted:${d.document_type}`);
      findings.push({
        check: `document_alternative:${d.document_type}`, ok: true, severity: Severity.MEDIUM,
        file_name: d.file_name, looks_like: d.looks_like,
        detail: `The ${d.document_type.replace(/_/g, ' ')} slot holds "${d.file_name}", which is a `
          + `${String(d.looks_like).replace(/_/g, ' ')}. This entity type cannot obtain the document the rule `
          + 'names, so it is accepted here pending a reviewer\'s confirmation — not treated as missing.',
      });
    }
    const missingDocs = required.filter((d) =>
      !effectivePresent.includes(d) && !(d === DocumentType.CNIC_PACKAGE && hasLegacyCnics));
    if (missingDocs.length) {
      rejectReasons.push(REJECT_REASONS.MISSING_DOCUMENT);
      findings.push({
        check: 'required_documents', ok: false, missing: missingDocs,
        // Carry WHY a document that was physically uploaded still counts as missing,
        // so neither the reviewer nor the merchant is told "missing utility bill"
        // about a file they can plainly see they attached.
        mistyped: mistypedDocs.filter((d) => missingDocs.includes(d.document_type)),
      });
      for (const d of mistypedDocs) {
        if (missingDocs.includes(d.document_type)) findings.push({
          check: `document_type_mismatch:${d.document_type}`, ok: false,
          severity: Severity.CRITICAL, file_name: d.file_name,
          looks_like: d.looks_like, detail: d.reason,
        });
      }
    } else {
      findings.push({ check: 'required_documents', ok: true });
    }

    // 2. Field-by-field: auto-fill blanks from high-confidence OCR; flag low conf.
    //    A "not provided" placeholder (N/A, -, none…) is treated as BLANK, so it
    //    routes to the auto-fill path instead of being compared as a real value
    //    (which produced false "N/A vs 5317098" mismatch rejections).
    for (const [field, ocr] of Object.entries(ocrFields)) {
      const conf01 = (ocr.confidence ?? 0) / 100;
      const rawUser = merchant[field];
      const userBlank = isBlankish(rawUser);
      const userVal = userBlank ? null : rawUser;

      // Phase 1: a partnership / sole proprietor has no incorporation details, so
      // those fields are never compared against documents nor auto-filled from them.
      if (skipIncorporation && INCORPORATION_FIELDS.includes(field)) continue;
      if (skipSecpOnly && SECP_ONLY_FIELDS.includes(field)) continue;

      // Per-person identity fields (ubo_name, father_name, gender, issue/expiry,
      // partner_*/director_*) are owned by the CNIC-package analyzer, which writes
      // them with identity confirmation. Here we ONLY keep their legacy
      // high-confidence blank autofill (for old no-package merchants) and never
      // raise data-completion review flags for them.
      if (!MERCHANT_FIELD_SET.has(field)) {
        if (userBlank && ocr.value && conf01 >= config.ocr.autofillThreshold) {
          autofills[field] = { value: ocr.value, source: FieldSource.OCR, confidence: ocr.confidence, needsReview: false };
        }
        continue;
      }

      if (userBlank && ocr.value) {
        // DATA COMPLETION with a confidence safety-net (never overwrites a value the
        // merchant actually entered — this branch is blank-only):
        //   • high confidence (≥ autofill)      → fill, trusted.
        //   • medium (min ≤ conf < autofill)     → fill as a SUGGESTION + flag for a
        //       human to confirm (needs_review). We complete the record but don't
        //       treat the value as verified.
        //   • low (< min)                        → do NOT store (avoid wrong data);
        //       flag manual review.
        if (conf01 >= config.ocr.autofillThreshold) {
          autofills[field] = { value: ocr.value, source: FieldSource.OCR, confidence: ocr.confidence, needsReview: false };
          findings.push({ check: `autofill:${field}`, ok: true, value: ocr.value, confidence: ocr.confidence });
          logger.info({ field, value: ocr.value, confidence: ocr.confidence, formValue: rawUser ?? null },
            `[validation] autofill ${field} from OCR (high confidence)`);
        } else if (conf01 >= config.ocr.minConfidence) {
          autofills[field] = { value: ocr.value, source: FieldSource.OCR, confidence: ocr.confidence, needsReview: true };
          reviewReasons.push(MANUAL_REVIEW_REASONS.LOW_OCR_CONFIDENCE);
          findings.push({ check: `autofill:${field}`, ok: true, value: ocr.value, confidence: ocr.confidence, needs_review: true });
          logger.info({ field, value: ocr.value, confidence: ocr.confidence },
            `[validation] complete ${field} from OCR (medium confidence) → filled + flagged for review`);
        } else {
          reviewReasons.push(MANUAL_REVIEW_REASONS.LOW_OCR_CONFIDENCE);
          findings.push({ check: `autofill:${field}`, ok: false, reason: 'low_confidence', confidence: ocr.confidence });
          logger.info({ field, confidence: ocr.confidence },
            `[validation] ${field} OCR too low to store → manual review (value withheld)`);
        }
      } else if (!userBlank && ocr.value) {
        // SEVERITY-GRADED comparison (Phase 3). Values are normalized first
        // (M/S prefix, case, spacing, punctuation, date format, reg-number
        // separators) — a difference that survives normalization is graded:
        //   company name: exact→match(auto-fix), close variant→MEDIUM(review),
        //     far→CRITICAL(reject).
        //   NTN: an identifier — any real mismatch is CRITICAL(reject).
        //   everything else (reg number, dates, place): MEDIUM(review), never a
        //     silent reject — humans confirm.
        // CONFIDENCE GATE (applies before any severity grading). A value the OCR could
        // not read reliably is not evidence that the merchant's data is wrong — it is
        // evidence that WE could not check it. Escalating that to a rejection punishes a
        // merchant for our scan quality, so a low-confidence read can only ever raise
        // MANUAL REVIEW, naming the field that could not be read.
        const lowConfidence = conf01 > 0 && conf01 < config.ocr.minConfidence;
        if (lowConfidence) {
          const cmp = compareField(field, userVal, ocr.value);
          if (!cmp.ok) {
            findings.push({
              check: `compare:${field}`, ok: false, user: userVal, ocr: ocr.value,
              confidence: cmp.confidence, method: cmp.method, severity: Severity.MEDIUM,
              low_ocr_confidence: true, ocr_confidence: ocr.confidence,
              match_reason: `The ${field.replace(/_/g, ' ')} could not be read reliably from the document `
                + `(OCR confidence ${Math.round(ocr.confidence)}%). Flagged for manual review rather than treated as a mismatch.`,
            });
            reviewReasons.push(MANUAL_REVIEW_REASONS.LOW_OCR_CONFIDENCE);
            reviewReasons.push(`${field}_unreadable`);
            logger.info({ field, form: userVal, document: ocr.value, ocr_confidence: ocr.confidence },
              `[validation] compare ${field}: OCR confidence ${Math.round(ocr.confidence)}% is below the `
              + `${Math.round(config.ocr.minConfidence * 100)}% floor → MANUAL REVIEW (not a mismatch)`);
            continue;
          }
        }

        if (field === 'company_name') {
          // Verify against the extracted field OR anywhere in the registration /
          // NTN document body — an NTN certificate can list several business names
          // under one taxpayer, so the declared brand may be present even if it
          // isn't the first name OCR extracted.
          const matchesField = companyNamesMatch(userVal, ocr.value, config.thresholds.nameMatch);
          const inDocBody = !matchesField && companyNamePresentInText(userVal, documentText);
          if (matchesField || inDocBody) {
            findings.push({ check: `compare:${field}`, ok: true, user: userVal, ocr: ocr.value,
              severity: Severity.LOW, verified_in: inDocBody ? 'document_body' : 'extracted_field' });
            logger.info({ field, form: userVal, document: ocr.value, verified_in: inDocBody ? 'document_body' : 'extracted_field' },
              `[validation] compare company_name: "${userVal}" → VERIFIED (${inDocBody ? 'found in the registration/NTN document text' : 'matches extracted name'})`);
          } else {
            const grade = companyNameSeverity(userVal, ocr.value, config.thresholds.nameMatch);
            const severity = grade === 'minor' ? Severity.MEDIUM : Severity.CRITICAL;
            findings.push({ check: `compare:${field}`, ok: false, user: userVal, ocr: ocr.value, severity });
            if (grade === 'minor') reviewReasons.push('company_name_variation');
            else rejectReasons.push(REJECT_REASONS.COMPANY_MISMATCH);
            logger.info({ field, form: userVal, document: ocr.value, grade },
              `[validation] compare company_name: form="${userVal}" vs document="${ocr.value}" → ${grade.toUpperCase()}`);
          }
        } else if (field === 'ntn') {
          // NTN: verify against the extracted field OR anywhere in the registration /
          // NTN document body. An NTN can be alphanumeric (e.g. "A596791") which the
          // digit-only field extractor can't capture, and a certificate often lists
          // several reference numbers — so only reject when the declared NTN appears
          // NOWHERE in the document, not merely because it differs from the one number
          // OCR happened to pull.
          const cmp = compareField(field, userVal, ocr.value);
          const matchesField = cmp.ok;
          const inDocBody = !matchesField && ntnPresentInText(userVal, documentText);
          if (matchesField || inDocBody) {
            findings.push({ check: `compare:${field}`, ok: true, user: userVal, ocr: ocr.value,
              confidence: cmp.confidence, match_reason: cmp.reason, method: cmp.method,
              severity: Severity.LOW, verified_in: inDocBody ? 'document_body' : 'extracted_field' });
            logger.info({ field, form: userVal, document: ocr.value, verified_in: inDocBody ? 'document_body' : 'extracted_field' },
              `[validation] compare ntn: "${userVal}" → VERIFIED (${inDocBody ? 'found in the registration/NTN document text' : 'matches extracted number'})`);
          } else {
            findings.push({ check: `compare:${field}`, ok: false, user: userVal, ocr: ocr.value,
              confidence: cmp.confidence, match_reason: cmp.reason, method: cmp.method, severity: Severity.CRITICAL });
            rejectReasons.push(REJECT_REASONS.NTN_MISMATCH);
            logger.info({ field, form: userVal, document: ocr.value },
              `[validation] compare ntn: form="${userVal}" vs document="${ocr.value}" → MISMATCH (critical)`);
          }
        } else {
          const cmp = compareField(field, userVal, ocr.value);
          const same = cmp.ok;
          const severity = same ? Severity.LOW : Severity.MEDIUM;
          findings.push({ check: `compare:${field}`, ok: same, user: userVal, ocr: ocr.value,
            confidence: cmp.confidence, match_reason: cmp.reason, method: cmp.method, severity });
          logger.info({ field, form: userVal, document: ocr.value, match: same, confidence: cmp.confidence, method: cmp.method },
            `[validation] compare ${field}: form="${userVal}" vs document="${ocr.value}" → ${same ? 'MATCH' : `MISMATCH (${severity})`} [${Math.round(cmp.confidence * 100)}% — ${cmp.reason}]`);
          if (!same) reviewReasons.push(`${field}_mismatch`);   // medium → manual review
        }
      }
    }

    // 3. ADDRESS CROSS-VERIFICATION — each address against the document that states
    //    it. Every mismatch is a manual-review flag, never a rejection: an address can
    //    differ for honest reasons (a bill in the landlord's name, a head office that
    //    moved since the NTN was issued), and OCR of a scanned address is noisy. Each
    //    finding carries BOTH values and a sentence saying what did not line up, so a
    //    reviewer never has to guess what "address mismatch" meant.
    const addressCheck = ({ key, declared, evidence, source, label, evidenceLabel, reason }) => {
      if (isBlankish(declared) || isBlankish(evidence)) return;
      // Same global layer as every other comparison: abbreviations expanded (FLR→floor,
      // APP→apartment), OCR glyphs folded, boilerplate like the utility company's own
      // name dropped — then a CONFIDENCE score rather than exact-string equality. A
      // reviewer sees how close the two addresses actually were, not just "mismatch".
      // INSUFFICIENT EVIDENCE, not a mismatch. When the document states only a
      // locality ("East Jamshed Town") it can neither confirm nor refute a full street
      // address, so reporting a 9% "does not match" was an accusation the document
      // never supported. Recorded as a neutral note; raises no review flag.
      if (isCoarseLocality(evidence) && !isCoarseLocality(declared)) {
        findings.push({
          check: key, ok: true, source, user: declared, ocr: evidence,
          severity: Severity.LOW, method: 'address:insufficient-evidence',
          match_reason: `${evidenceLabel} states only a general locality ("${evidence}"), which is too coarse `
            + 'to verify a full street address against. Not treated as a mismatch.',
        });
        logger.info({ declared, evidence },
          `[validation] ${label} vs ${evidenceLabel} → INSUFFICIENT EVIDENCE (document gives locality only); not a mismatch`);
        return;
      }
      const cmp = compareValues(key.includes('address') ? 'address' : key, declared, evidence);
      const ok = cmp.ok;
      const pct = Math.round(cmp.confidence * 100);
      findings.push({
        check: key, ok, source,
        user: declared, ocr: evidence,
        confidence: cmp.confidence, match_reason: cmp.reason, method: cmp.method,
        severity: ok ? Severity.LOW : Severity.MEDIUM,
        detail: ok ? null
          : `${reason} ${label}: "${declared}". ${evidenceLabel}: "${evidence}". (Similarity after normalization: ${pct}%.)`,
      });
      if (!ok) reviewReasons.push(key);
      logger.info({ declared, evidence, ok, confidence: cmp.confidence },
        `[validation] ${label} vs ${evidenceLabel} → ${ok ? 'MATCH' : 'MISMATCH (review)'} [${pct}%]`);
    };

    // Rule 1 — Head Office Address vs the NTN certificate.
    addressCheck({
      key: 'headoffice_address_vs_ntn_mismatch',
      declared: merchant.headoffice_address,
      evidence: ocrFields.ntn_address?.value,
      source: 'ntn',
      label: 'Head Office Address',
      evidenceLabel: 'NTN certificate address',
      reason: 'Head Office Address does not match the address on the NTN Certificate.',
    });

    // Rule 2 — Outlet Address vs the utility bill.
    addressCheck({
      key: 'outlet_address_vs_utility_bill_mismatch',
      declared: merchant.outlet_address,
      evidence: ocrFields.utility_address?.value,
      source: 'utility_bill',
      label: 'Outlet Address',
      evidenceLabel: 'Utility Bill address',
      reason: 'Outlet Address does not match the Utility Bill.',
    });

    // Rule 3 — Outlet Address vs the address published on the merchant's own website.
    addressCheck({
      key: 'outlet_address_vs_website_mismatch',
      declared: merchant.outlet_address,
      evidence: websiteAddress,
      source: 'website',
      label: 'Outlet Address',
      evidenceLabel: 'Website address',
      reason: 'Website address does not match the Outlet Address.',
    });

    // Part 3 — the branding on the site vs the merchant's declared short name.
    if (!isBlankish(merchant.short_name) && !isBlankish(websiteBusinessName)) {
      const ok = companyNamesMatch(merchant.short_name, websiteBusinessName, config.thresholds.nameMatch);
      findings.push({
        check: 'website_business_name_vs_short_name_mismatch', ok, source: 'website',
        user: merchant.short_name, ocr: websiteBusinessName,
        severity: ok ? Severity.LOW : Severity.MEDIUM,
        detail: ok ? null
          : `Website business name does not match the merchant's Short Name. `
            + `Short Name: "${merchant.short_name}". Website business name: "${websiteBusinessName}".`,
      });
      if (!ok) reviewReasons.push('website_business_name_vs_short_name_mismatch');
      logger.info({ short_name: merchant.short_name, website_name: websiteBusinessName, ok },
        `[validation] website business name vs short name → ${ok ? 'MATCH' : 'MISMATCH (review)'}`);
    }

    // 4. UBO / director / partner CNIC presence cross-check handled by caller via
    //    RosterValidation below; here we just surface the identity CNIC set.
    findings.push({ check: 'identity_cnics_seen', ok: true, count: ocrCnics.length });

    return {
      findings,
      autofills,
      rejectReasons: [...new Set(rejectReasons)],
      reviewReasons: [...new Set(reviewReasons)],
    };
  },

  /**
   * Reconcile a declared roster (directors/partners) against a set of IDENTITY
   * CNICs. NOTE: `ocrCnics` must be sourced ONLY from identity documents (the CNIC
   * package) — never from every uploaded document, or utility-bill GST/reference
   * numbers and CNICs of unrelated signatories get counted as extra "partners".
   */
  reconcileRoster(declared, ocrCnics, kind) {
    const declaredSet = new Set(declared.map((d) => digits(d.cnic || d.director_cnic || d.partner_cnic)));
    const ocrSet = new Set(ocrCnics.map((c) => c.cnic));
    const onlyDeclared = [...declaredSet].filter((c) => c && !ocrSet.has(c));
    const onlyOcr = [...ocrSet].filter((c) => c && !declaredSet.has(c));
    const ok = onlyDeclared.length === 0 && onlyOcr.length === 0 && declaredSet.size > 0;
    logger.info(
      { kind, declared_cnics: [...declaredSet], identity_cnics: [...ocrSet], only_declared: onlyDeclared, only_ocr: onlyOcr, ok },
      `[validation] roster:${kind} declared=${declaredSet.size} identity_cnics=${ocrSet.size} → ${ok ? 'OK' : 'MISMATCH'}`);
    return {
      check: `roster:${kind}`, ok,
      declared_count: declaredSet.size, ocr_count: ocrSet.size,
      only_declared: onlyDeclared, only_ocr: onlyOcr,
      reject: ok ? null : (kind === 'directors' ? REJECT_REASONS.DIRECTOR_MISMATCH : REJECT_REASONS.PARTNER_MISMATCH),
    };
  },

  /**
   * Cross-document consistency: instead of trusting each document in isolation,
   * compare the SAME field extracted from DIFFERENT documents. If two documents
   * disagree on the company name / registration number / NTN, that's flagged for
   * review (never an auto-reject — OCR is noisy). Returns the canonical
   * highest-confidence value per field so callers use the clearest read.
   * @param {object[]} ocrRows  [{field_name, ocr_value, confidence, document_name}]
   */
  crossDocument(ocrRows = []) {
    const findings = [];
    const reviewReasons = [];
    const canonical = {};
    // These used to be raw `digits(a) === digits(b)`, which bypassed the normalization
    // layer entirely: an NTN read as "D387394-7" on one document and "D387394" on
    // another clustered as two DIFFERENT values and raised a spurious
    // "inconsistent across documents" review flag — for the same number. Cross-document
    // agreement now uses the same confidence-based comparison as everything else.
    const COMPARERS = {
      company_name: (a, b) => companyNamesMatch(a, b, config.thresholds.nameMatch),
      registration_number: (a, b) => compareValues('registration_number', a, b).ok,
      ntn: (a, b) => compareValues('ntn', a, b).ok,
    };
    for (const [field, eq] of Object.entries(COMPARERS)) {
      const rows = ocrRows.filter((r) => r.field_name === field && r.ocr_value != null && String(r.ocr_value).trim());
      if (rows.length < 2) {
        if (rows.length === 1) canonical[field] = { value: rows[0].ocr_value, confidence: rows[0].confidence };
        continue;
      }
      // Cluster the values by fuzzy equality; each cluster keeps its best read.
      const clusters = [];
      for (const r of rows) {
        const c = clusters.find((cl) => eq(cl.value, r.ocr_value));
        if (c) {
          c.documents.push(r.document_name);
          if ((r.confidence ?? 0) > (c.confidence ?? 0)) { c.value = r.ocr_value; c.confidence = r.confidence; }
        } else {
          clusters.push({ value: r.ocr_value, confidence: r.confidence, documents: [r.document_name] });
        }
      }
      const consistent = clusters.length <= 1;
      const best = clusters.slice().sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
      canonical[field] = { value: best.value, confidence: best.confidence };
      findings.push({
        check: `cross_document:${field}`, ok: consistent,
        values: clusters.map((c) => ({ value: c.value, confidence: c.confidence, documents: c.documents })),
        chosen: best.value,
      });
      logger.info(
        { field, consistent, clusters: clusters.map((c) => ({ value: c.value, confidence: c.confidence, documents: c.documents })) },
        `[validation] cross-document ${field}: ${clusters.length} distinct value(s) → ${consistent ? 'CONSISTENT' : 'INCONSISTENT'} (using "${best.value}")`);
      if (!consistent) reviewReasons.push(`${field}_inconsistent_across_documents`);
    }
    return { findings, reviewReasons: [...new Set(reviewReasons)], canonical };
  },

  /**
   * MULTI-DOCUMENT MERGE with a document-priority hierarchy (Phase 3, Tasks 2 & 3).
   * For each field extracted from one or more documents, pick the value from the
   * HIGHEST-priority document (SECP cert > deed > incorporation > NTN > … > form),
   * UNLESS that top read is very low-confidence and a lower-priority document read
   * it much more clearly. Returns the merged field map (value + confidence, the
   * shape ValidationService.run expects) plus a candidate trail for the audit log.
   * @param {object[]} ocrRows [{field_name, ocr_value, confidence, document_name, document_type}]
   */
  mergeByPriority(ocrRows = []) {
    const VERY_LOW = config.ocr.minConfidence * 100; // below this a read is "very low"
    const byField = {};
    for (const r of ocrRows) {
      if (r.ocr_value == null || String(r.ocr_value).trim() === '') continue;
      (byField[r.field_name] ||= []).push({
        value: r.ocr_value, confidence: r.confidence ?? 0,
        document: r.document_name, document_type: r.document_type,
        priority: docPriority(r.document_type),
      });
    }
    const fields = {};
    const trail = {};
    for (const [field, cands] of Object.entries(byField)) {
      // Highest priority first; ties broken by higher confidence.
      const ranked = cands.slice().sort((a, b) => a.priority - b.priority || (b.confidence - a.confidence));
      let chosen = ranked[0];
      if (chosen.confidence < VERY_LOW) {
        const clearer = ranked.find((c) => c.confidence >= VERY_LOW && c.confidence - chosen.confidence >= 15);
        if (clearer) chosen = clearer;
      }
      fields[field] = { value: chosen.value, confidence: chosen.confidence };
      trail[field] = { chosen, candidates: ranked };
    }
    return { fields, trail };
  },

  /**
   * VALIDATION AUDIT TRAIL (Phase 3, Task 8). One record per field showing where a
   * value came from, its confidence, the normalized form, the accepted value, and
   * the validation outcome — internal only (never shown to merchants).
   */
  buildAudit({ merge, findings, merchant }) {
    const compareByField = {};
    const autofillByField = {};
    for (const f of findings || []) {
      if (f.check?.startsWith('compare:')) compareByField[f.check.slice(8)] = f;
      if (f.check?.startsWith('autofill:')) autofillByField[f.check.slice(9)] = f;
    }
    const records = [];
    for (const [field, info] of Object.entries(merge.trail || {})) {
      const chosen = info.chosen;
      const cmp = compareByField[field];
      const auto = autofillByField[field];
      let result = 'extracted';
      let reason = 'No form value to compare; captured from document.';
      let accepted = merchant?.[field] ?? null;
      if (cmp) {
        result = cmp.ok ? 'match' : (cmp.severity || 'mismatch');
        reason = cmp.ok
          ? 'Form value matches the document after normalization.'
          : `Form "${cmp.user}" differs from document "${cmp.ocr}" (${cmp.severity || 'mismatch'}).`;
        accepted = cmp.user;
      } else if (auto) {
        result = auto.ok ? (auto.needs_review ? 'completed_review' : 'completed') : 'withheld_low_confidence';
        reason = auto.ok
          ? `Form field was blank; completed from documents${auto.needs_review ? ' (flagged for review)' : ''}.`
          : 'OCR confidence too low to store; withheld for manual review.';
        accepted = auto.ok ? chosen.value : (merchant?.[field] ?? null);
      }
      records.push({
        field,
        source_document: chosen.document,
        source_type: chosen.document_type,
        extracted_value: chosen.value,
        confidence: chosen.confidence,
        normalized_value: normalizeForAudit(field, chosen.value),
        accepted_value: accepted,
        result,
        reason,
      });
    }
    return records;
  },
};

/** Canonical form of a value for the audit trail (per field type). */
function normalizeForAudit(field, value) {
  if (value == null) return null;
  if (field === 'company_name') return normalizeCompanyName(value);
  if (field === 'ntn' || field.includes('cnic') || field === 'registration_number') return digits(value);
  if (field.includes('date')) return normalizeDate(value);
  return String(value).trim().toLowerCase().replace(/\s+/g, ' ');
}

function compareField(field, a, b) {
  // Every field comparison now goes through the single normalization + confidence
  // layer (utils/normalize.js): OCR folding, abbreviation expansion, unicode/spacing/
  // punctuation cleanup happen FIRST, and the verdict comes back with a confidence
  // score. The old per-field ladder of exact-string / digits-only / date-equality
  // checks is what produced the false rejections.
  return compareValues(field, a, b);
}

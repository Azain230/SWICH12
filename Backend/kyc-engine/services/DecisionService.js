// Final decision (spec STEP 13 / FINAL DECISION). Deterministic hard rules run
// FIRST and are authoritative — a missing document, missing website policy, or a
// confirmed mismatch is an unconditional REJECT no matter what the LLM says. Only
// when no hard rule fires do we defer to Ollama for the PASS vs MANUAL_REVIEW call.
//
// The merchant-facing `reason` is written in plain language; the precise technical
// breakdown is kept in `technical_reason` (and the full findings live in the run's
// result JSONB) for internal review and logs.
import { VerificationStatus, REJECT_REASONS, docLabel } from '../config/constants.js';
import { OllamaService } from './OllamaService.js';
import { logger } from '../utils/logger.js';

// Plain-language names for the fields a merchant would recognize.
const FRIENDLY_FIELD = {
  company_name: 'company name', ntn: 'NTN (tax number)', registration_number: 'registration number',
  date_of_incorporation: 'incorporation date', place_of_incorporation: 'place of incorporation',
  headoffice_address: 'Head Office Address (as per NTN)',
  outlet_address: 'Outlet Address (as per Utility Bill)',
  ubo_phone: "the owner's phone number", ubo_email: "the owner's email address",
};
// Plain-language names for website compliance items.
const FRIENDLY_WEBSITE = {
  terms_conditions: 'a Terms & Conditions page', privacy_policy: 'a Privacy Policy',
  refund_policy: 'a Refund / Return policy', shipping_policy: 'a Shipping / Delivery policy',
  cancellation_policy: 'a Cancellation policy', business_address_found: 'a visible business address',
  contact_number_found: 'a contact number', unreachable: 'the website could not be opened',
};
const friendlyField = (f) => FRIENDLY_FIELD[f] || String(f).replace(/_/g, ' ');
const friendlyWebsite = (k) => FRIENDLY_WEBSITE[k] || String(k).replace(/_/g, ' ');

export const DecisionService = {
  async decide({ validation, roster, website, extractorUnavailable = false }) {
    // FAIL SAFE, NEVER SILENT. If the field extractor was unreachable, every
    // LLM-derived value is absent for reasons that have nothing to do with the
    // merchant — their documents were never actually read. Rejecting on that is
    // punishing a merchant for our outage, and passing would be worse. Short-circuit
    // to manual review with a reason that names the real cause, exactly as
    // OllamaService.decide() does when the model is down.
    if (extractorUnavailable) {
      const technical = 'ai_extraction_unavailable: the field extractor could not be reached, so document fields were never read';
      logger.warn({ technical_reason: technical }, '[decision] MANUAL_REVIEW (extractor unavailable — not the merchant\'s fault)');
      return {
        status: VerificationStatus.MANUAL_REVIEW,
        confidence: 0,
        reason: 'We could not finish checking your documents automatically. '
          + 'Our team will review your application manually — no action is needed from you.',
        technical_reason: technical,
        source: 'rule-engine',
      };
    }

    const hardReject = [
      ...validation.rejectReasons,
      ...roster.filter((r) => r.reject).map((r) => r.reject),
      ...(website.overall_result === 'fail' ? ['missing_website_policy'] : []),
    ];

    if (hardReject.length) {
      const friendly = buildRejectReason(validation, roster, website);
      const technical = buildTechnicalReason(validation, roster, website);
      logger.info({ technical_reason: technical, friendly_reason: friendly },
        '[decision] REJECT (rule-engine)');
      return {
        status: VerificationStatus.REJECT,
        confidence: 100,
        reason: friendly,
        technical_reason: technical,
        source: 'rule-engine',
      };
    }

    // Website unreachable → can't confirm compliance → review.
    const reviewReasons = [...validation.reviewReasons];
    if (website.overall_result === 'manual_review') {
      // Two very different situations, and telling a merchant the wrong one is its own
      // small lie: the site may not have opened at all, or it may have opened fine and
      // simply built its content with JavaScript, which we do not execute.
      // Name the ACTUAL failure. "website_unreachable" was previously used for a DNS
      // failure, an expired certificate, a timeout and a 403 alike, so neither the
      // reviewer nor the merchant could tell which of those had happened.
      reviewReasons.push(website.content_not_readable || website.home_is_shell
        ? 'website_content_not_machine_readable'
        : `website_${website.failure_category || 'unreachable'}`);
    }

    // Defer the nuanced pass/review call to Ollama over the full summary.
    const ai = await OllamaService.decide({ validation, roster, website, reviewReasons });

    // The model's job here is PASS vs MANUAL_REVIEW. It can never wave a review flag
    // through to PASS — and it can never invent a REJECT either.
    //
    // Rejection belongs to the rule engine above, which only rejects when it can name
    // the specific check that failed. Every hard reason was already collected in
    // `hardReject`; reaching this line means none fired, so the merchant's only marks
    // against them are SOFT ones the rules deliberately graded as review-worthy — an
    // address that differs from a utility bill (often the landlord's name), a name the
    // OCR read imperfectly. Letting a 3B local model turn those into a rejection
    // overrules the severity grading on the rules' own evidence, and replaces a
    // specific, actionable message with a generic "could not be approved". That is how
    // a merchant with nothing worse than a soft address mismatch got rejected outright.
    const AI_STATUS = {
      PASS: VerificationStatus.PASS,
      MANUAL_REVIEW: VerificationStatus.MANUAL_REVIEW,
      REJECT: VerificationStatus.MANUAL_REVIEW,   // escalation is not the model's call
    };
    let status = AI_STATUS[ai.decision] || VerificationStatus.MANUAL_REVIEW;
    if (ai.decision === 'REJECT') {
      logger.info({ ai_reason: ai.reason, reviewReasons },
        '[decision] model wanted REJECT but no hard rule fired → MANUAL_REVIEW (a human decides)');
    }
    if (reviewReasons.length && status === VerificationStatus.PASS) {
      status = VerificationStatus.MANUAL_REVIEW;
    }

    const technical = reviewReasons.length ? `Manual review: ${reviewReasons.join(', ')}` : (ai.reason || 'Passed all checks');
    let reason;
    if (status === VerificationStatus.PASS) {
      reason = 'Your application passed all automated checks.';
    } else if (status === VerificationStatus.REJECT) {
      reason = buildRejectReason(validation, roster, website);
    } else {
      reason = buildReviewReason(reviewReasons);
    }
    logger.info({ status, technical_reason: technical, friendly_reason: reason, ai_reason: ai.reason },
      `[decision] ${status} (${OllamaService.modelName()})`);

    return {
      status,
      confidence: ai.confidence,
      reason,
      technical_reason: technical,
      source: OllamaService.modelName(),
    };
  },
};

// ── Merchant-friendly REJECT message ──────────────────────────────────────────
function buildRejectReason(validation, roster, website) {
  const parts = [];

  const missingDocs = (validation.findings || [])
    .find((f) => f.check === 'required_documents' && !f.ok)?.missing || [];
  if (missingDocs.length) {
    parts.push(`Some required documents are missing or could not be read: ${missingDocs.map(docLabel).join(', ')}. `
      + 'Please upload them to continue.');
  }

  if ((validation.rejectReasons || []).includes(REJECT_REASONS.CNIC_PACKAGE_INCOMPLETE)) {
    const pkg = (validation.findings || []).find((f) => f.check === 'cnic_package');
    const cap = (r) => (r === 'ubo' ? 'UBO' : r.charAt(0).toUpperCase() + r.slice(1));
    const who = (pkg?.missing || []).map((p) => `${p.name} (${(p.roles || [p.role]).map(cap).join(', ')})`).join(', ');
    parts.push(`The uploaded CNIC document does not include a clear CNIC for ${who || 'every declared person'}. `
      + 'Please upload clear front and back images of each person\'s CNIC.');
  }

  if (website.overall_result === 'fail' && (website.missing || []).length) {
    parts.push(`Your website is missing some required information: ${website.missing.map(friendlyWebsite).join(', ')}. `
      + 'Please add these and resubmit.');
  }

  for (const f of validation.findings || []) {
    // Only CRITICAL compare failures reject; medium ones (slight variation, date
    // format, reg-number differences) route to manual review, not rejection.
    if (f.check?.startsWith('compare:') && f.ok === false && f.severity === 'critical') {
      const field = f.check.replace('compare:', '');
      if (field === 'company_name') {
        parts.push('The company name entered in the form does not match the uploaded registration document. '
          + 'Please verify the company name or upload the correct document.');
      } else if (field === 'ntn') {
        parts.push('The NTN (tax number) entered does not match the uploaded NTN certificate. '
          + 'Please verify it or upload the correct certificate.');
      } else {
        parts.push(`The ${friendlyField(field)} entered does not match the uploaded documents. Please verify it.`);
      }
    }
  }

  for (const r of roster) {
    if (r.reject) {
      const kind = r.check.includes('partners') ? 'partners' : 'directors';
      const doc = kind === 'partners' ? 'partnership documents' : 'company documents';
      parts.push(`The number of ${kind} declared in the application does not match the uploaded ${doc}.`);
    }
  }

  // Join with newlines so each distinct issue stays one item (the admin portal
  // renders one bullet per line; a plain viewer still reads fine).
  return parts.length ? parts.join('\n') : 'Your application could not be approved automatically. Please review the details and resubmit.';
}

// ── Merchant-friendly MANUAL-REVIEW message ───────────────────────────────────
function buildReviewReason(reviewReasons) {
  // Blurry/unreadable CNIC lines are already person-specific and friendly.
  const blurry = reviewReasons.filter((r) => r.startsWith('Blurry or unreadable CNIC'));
  if (blurry.length) {
    return `${blurry.join(' ')} Your application is under manual review.`;
  }
  const has = (s) => reviewReasons.some((r) => r.includes(s));
  const notes = [];
  if (has('low_ocr_confidence')) notes.push('some details could not be read clearly from the uploaded documents');
  if (has('inconsistent_across_documents')) notes.push('some details differ between the uploaded documents');
  if (has('cnic_name_mismatch')) notes.push('a name on a CNIC did not clearly match the declared name');
  if (has('duplicate_cnics')) notes.push('a CNIC appears more than once');
  if (has('ubo_cnic_not_matched') || has('ubo_identity_unconfirmed')) notes.push("the owner's CNIC could not be automatically matched");
  // Address / branding cross-checks — each says WHICH address disagreed with WHICH
  // document, so "address mismatch" never leaves anyone guessing which one to fix.
  if (has('headoffice_address_vs_ntn_mismatch')) {
    notes.push('the Head Office Address does not match the address on your NTN Certificate');
  }
  if (has('outlet_address_vs_utility_bill_mismatch')) {
    notes.push('the Outlet Address does not match the address on your Utility Bill');
  }
  if (has('outlet_address_vs_website_mismatch')) {
    notes.push('the address published on your website does not match your Outlet Address');
  }
  if (has('website_business_name_vs_short_name_mismatch')) {
    notes.push("the business name on your website does not match your merchant Short Name");
  }
  // One sentence per DISTINCT transport failure, so "we could not open your site" is
  // never conflated with "your certificate has expired" or "your site refused us".
  const WEBSITE_FAILURE_NOTE = {
    website_dns_failure: 'your website’s domain name could not be resolved (DNS lookup failed), so it could not be opened',
    website_ssl_error: 'your website’s HTTPS security certificate could not be verified, so it could not be opened safely',
    website_timeout: 'your website did not respond in time, so the automated checks could not run',
    website_connection_refused: 'your website’s server refused the connection, so it could not be opened',
    website_access_denied: 'your website refused automated access (HTTP 401/403), so the checks could not run',
    website_not_found: 'the website address returned "page not found" (HTTP 404)',
    website_server_error: 'your website returned a server error, so the checks could not run',
    website_unreachable: 'your website could not be opened for automated checks',
  };
  for (const [key, note] of Object.entries(WEBSITE_FAILURE_NOTE)) {
    if (has(key)) { notes.push(note); break; }
  }
  if (has('website_content_not_machine_readable')) {
    notes.push('your website builds its content with JavaScript, so our automated check could not read '
      + 'all of it — our team will look at it manually. No action is needed from you');
  }
  const detail = notes.length ? ` (${notes.join('; ')})` : '';
  return `Your application is under manual review${detail}. Our team will verify the remaining details shortly.`;
}

// ── Internal TECHNICAL breakdown (logs + result JSONB only) ───────────────────
function buildTechnicalReason(validation, roster, website) {
  const parts = [];
  const missingDocs = (validation.findings || [])
    .find((f) => f.check === 'required_documents' && !f.ok)?.missing || [];
  if (missingDocs.length) parts.push(`missing_documents: ${missingDocs.join(', ')}`);
  if ((validation.rejectReasons || []).includes(REJECT_REASONS.CNIC_PACKAGE_INCOMPLETE)) {
    const pkg = (validation.findings || []).find((f) => f.check === 'cnic_package');
    const who = (pkg?.missing || []).map((p) => `${p.name} (${(p.roles || [p.role]).join(',')})`).join(', ');
    parts.push(`cnic_package_incomplete: missing ${who}`);
  }
  if (website.overall_result === 'fail' && (website.missing || []).length) {
    parts.push(`website_missing: ${website.missing.join(', ')}`);
  }
  for (const f of validation.findings || []) {
    if (f.check?.startsWith('compare:') && f.ok === false) {
      parts.push(`${f.check} (form="${f.user}" vs doc="${f.ocr}")`);
    }
  }
  for (const r of roster) {
    if (r.reject) parts.push(`${r.check}: declared ${r.declared_count}, found ${r.found_count ?? r.ocr_count}`);
  }
  return parts.length ? parts.join('; ') : 'no_hard_failures';
}

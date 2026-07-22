// DOCUMENT-TYPE VERIFICATION — "is this file actually the document it was filed as?"
//
// A required document used to be considered satisfied by the mere EXISTENCE of a row
// with that document_type. Nothing checked that the file was what it claimed to be, so
// uploading one file into two slots silently satisfied both (United Retail: "4. NTN.pdf"
// filed as BOTH `ntn` and `utility_bill`).
//
// ── DEFINING vs SUPPORTING markers ───────────────────────────────────────────
// The first version of this file used one flat marker list per type and confirmed a
// document when it matched ANY TWO. That let a document be confirmed by the boilerplate
// its whole DOCUMENT FAMILY shares. Concretely (Organicles): a reviewer replaced a
// wrongly-filed NTN with "3.2 FORM A.pdf" — also wrong for the incorporation slot — and
// it passed, because a SECP Form A contains "companies act" and "cuin", two markers that
// belong to every SECP filing rather than to a certificate of incorporation. The NTN had
// been caught only because it carries FBR wording and NO SECP wording at all.
//
// So markers are now split:
//   DEFINING   — phrases that identify THIS document and no sibling ("certificate of
//                incorporation", "annual return", "memorandum of association"). One hit
//                confirms; one hit for a DIFFERENT type convicts.
//   SUPPORTING — family boilerplate ("companies act", "cuin", "federal board of
//                revenue"). Corroborates a defining hit. Never confirms on its own.
//
// Still deliberately conservative: a document is only called `mistyped` when it carries
// NO defining marker of its declared type AND a defining marker of a different one.
// Anything unrecognised returns `unknown`, which changes nothing.
import { ocrFoldText } from './normalize.js';

const MARKERS = {
  utility_bill: {
    defining: ['electricity consumer bill', 'consumer bill', 'units consumed', 'billing month',
      'bill month', 'meter no', 'consumer no', 'reading date', 'payable within due date'],
    supporting: ['lesco', 'k-electric', 'kelectric', 'sui gas', 'sui northern', 'sui southern',
      'wapda', 'iesco', 'gepco', 'fesco', 'mepco', 'hesco', 'pesco', 'qesco', 'sepco',
      'tariff', 'sub division', 'connection date', 'kwh'],
  },
  ntn: {
    // "federal board of revenue" / "inland revenue" ARE defining: no other document in
    // this pipeline carries them. They started as supporting, which left most NTN
    // certificates unjudged — the majority here are FBR *verification printouts* that
    // say "Federal Board of Revenue" without ever saying "taxpayer registration".
    defining: ['taxpayer registration', 'national tax number', 'income tax ordinance',
      'federal board of revenue', 'inland revenue'],
    supporting: ['tax office', 'type of person', 'registration certificate'],
  },
  certificate_of_incorporation: {
    // "companies act" and "cuin" are NOT here on purpose — every SECP filing has them.
    // "hereby certify" was DEFINING and is not — it is generic certificate boilerplate.
    // A Sindh Form C reads "I hereby certify that M/S … has this day been duly
    // registered as a Partnership Firm", so leaving it defining let a Form C contribute
    // evidence of being an incorporation certificate. Same class of error as the
    // "chief executive" marker removed from form_29.
    // "certificate of conversion" is the SECP instrument issued when a single-member
    // company converts to a private company (s.50 Companies Act 2017). It is the
    // company's constitutive registration document and merchants file it in this slot
    // (United Retail). Specific enough to be defining — nothing else uses the phrase.
    defining: ['certificate of incorporation', 'incorporated under',
      'is this day incorporated', 'certificate of registration', 'certificate of conversion'],
    supporting: ['securities and exchange commission', 'companies act', 'cuin',
      'registrar of companies', 'hereby certify'],
  },
  form_a: {
    defining: ['annual return', 'form a'],
    supporting: ['companies act', 'cuin', 'securities and exchange commission'],
  },
  form_29: {
    // "chief executive" was here and is far too generic — it appears in MOAs, annual
    // returns and incorporation papers alike. A defining marker must name the document.
    defining: ['form 29', 'particulars of directors', 'change in directors'],
    supporting: ['companies act', 'cuin', 'securities and exchange commission'],
  },
  moa: {
    defining: ['memorandum of association'],
    supporting: ['companies act', 'objects of the company', 'share capital'],
  },
  aoa: {
    // "table a to the first schedule" and the interpretation clause are AOA-only —
    // a MOA never adopts Table A regulations. Added from the sample corpus so an
    // AOA whose heading didn't OCR is still recognised by its body.
    defining: ['articles of association', 'table a to the first schedule',
      'regulations contained in table', 'board of directors means'],
    supporting: ['companies act', 'companies ordinance', 'share capital', 'company limited by shares'],
  },
  partnership_deed: {
    defining: ['deed of partnership', 'partnership deed', 'this deed of'],
    supporting: ['partners', 'firm', 'stamp paper', 'partnership act'],
  },
  // FORM C — the Registrar of Firms' ACKNOWLEDGEMENT that a firm has been entered in
  // the Register of Firms (Partnership Act 1932, s.58(1) / Rule 9(a)). Derived from the
  // real sample documents. Deliberately anchored on the REGISTER/REGISTRAR wording
  // rather than on "partnership act", which a partnership DEED also cites — the deed is
  // the agreement between partners, Form C is the state's acknowledgement of it.
  form_c: {
    // Provincial registries word this differently. Punjab/Faisalabad issue an
    // "ACKNOWLEDGEMENT OF REGISTRATION OF FIRM" from the "Registrar of Firms"; SINDH
    // issues one from the "Office of the Registrar of PARTNERSHIP FIRM, Directorate of
    // Industries" certifying the firm "has this day been duly registered as a
    // Partnership Firm". Only the Punjab wording was covered, so a valid Sindh Form C
    // (VENTURE X) went unrecognised — added from the sample corpus.
    defining: ['register of firms', 'acknowledgement of registration',
      'acknowledgment of registration', 'form c', 'registrar of firms',
      'registrar of partnership firm', 'duly registered as a partnership firm'],
    supporting: ['partnership act', 'section 58', 'rule 9', 'name of the firm',
      'entered in the register', 'directorate of industries', 'hereby certify'],
  },
  // An LLP registers with SECP under the LLP Act 2017 and receives an LLP Registration
  // Certificate — a DIFFERENT instrument from a Form C, which only the Registrar of
  // Firms issues under the Partnership Act 1932. See ACCEPTABLE_ALTERNATIVES below.
  llp_registration: {
    defining: ['limited liability partnership act', 'llp registration', 'limited liability partnership'],
    supporting: ['securities and exchange commission', 'registration office'],
  },
  cnic_package: {
    defining: ['national identity card', 'pakistan national identity', 'nadra', 'identity card number'],
    supporting: ["holder's signature", 'date of issue', 'father name', 'country of stay'],
  },
};

const VERIFIABLE = new Set(Object.keys(MARKERS));

/**
 * Documents that legitimately stand in for a required one, because the merchant's ENTITY
 * TYPE cannot produce the document the requirement names.
 *
 * A Limited Liability Partnership is stored with business_type `partnership`, and
 * REQUIRED_DOCS demands a Form C of every partnership — but an LLP registers under the
 * LLP Act 2017 and holds an SECP LLP Registration Certificate. The Registrar of Firms
 * issues Form C only under the Partnership Act 1932, so no LLP can ever obtain one (real
 * case: Ticket Wala LLP). Counting that as a missing document would reject a merchant for
 * failing to supply something that does not exist for their entity type.
 *
 * An alternative is NEVER auto-accepted: it routes to MANUAL REVIEW so a human confirms
 * the substitution. It simply never counts as "missing", so it cannot cause a rejection.
 */
export const ACCEPTABLE_ALTERNATIVES = Object.freeze({
  form_c: ['llp_registration', 'certificate_of_incorporation'],
});

/** True when `actual` may stand in for the `required` document type, pending review. */
export function isAcceptableAlternative(required, actual) {
  return Boolean(actual && (ACCEPTABLE_ALTERNATIVES[required] || []).includes(actual));
}

// Markers are matched through the SAME OCR-tolerance layer the rest of the pipeline
// uses (utils/normalize.js), because raw matching failed on real scans in two ways that
// have nothing to do with the document being wrong:
//
//   glyph confusion   "National ldentity Card"   capital I read as lowercase l
//   concatenation     "National IdentityCard"    RapidOCR drops the space
//
// Eight of thirteen CNIC packages missed for one of those reasons alone. `ocrFoldText`
// folds confusable glyphs (l/I/1→i, O/0→o, S/5→s…), and because it is applied to the
// MARKER as well as the text, both sides land on the same folded form — legibility
// doesn't matter, only consistency.
const flat = (s) => ocrFoldText(String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim());
const squash = (s) => flat(s).replace(/ /g, '');

/**
 * Word-boundary match, plus a squashed fallback for OCR that ran the words together.
 *
 * Short markers ("form a", "form c") are substrings of ordinary words — a plain
 * includes() matches "form a" inside "perform a" and convicts on a coincidence. So
 * boundaries are required, and the squashed fallback is restricted to markers long
 * enough that an accidental substring hit is implausible ("forma" would collide with
 * "proforma"; "nationalidentitycard" collides with nothing).
 */
const SQUASH_MIN = 12;
function hasMarker(text, squashedText, marker) {
  const m = flat(marker);
  if (new RegExp(`(?:^| )${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$| )`).test(text)) return true;
  const sm = squash(marker);
  return sm.length >= SQUASH_MIN && squashedText.includes(sm);
}

const hits = (text, squashedText, list) => (list || []).filter((m) => hasMarker(text, squashedText, m));

/**
 * @returns {{verdict:'ok'|'mistyped'|'unknown', declaredType, looksLike:string|null,
 *            ownHits:string[], otherHits:string[], reason:string}}
 */
export function verifyDocumentType(text, declaredType) {
  const t = flat(text);
  const ts = squash(text);
  const base = { declaredType, ownHits: [], otherHits: [], looksLike: null };

  if (!VERIFIABLE.has(declaredType)) {
    return { ...base, verdict: 'unknown', reason: `No content markers exist for ${declaredType}; not judged.` };
  }
  // No usable text is an OCR problem, never a mis-filed document — treating it as
  // missing would reject a merchant for our inability to read their scan.
  if (t.length < 40) {
    return { ...base, verdict: 'unknown', reason: 'Too little readable text to classify this document.' };
  }

  const ownDefining = hits(t, ts, MARKERS[declaredType].defining);
  const ownSupporting = hits(t, ts, MARKERS[declaredType].supporting);

  // A DEFINING marker of the declared type settles it, whatever else is on the page.
  // (A combined "MOA & AOA.pdf" legitimately carries the defining markers of both, so
  // it is confirmed under either slot — which is exactly right.)
  if (ownDefining.length) {
    return { ...base, ownHits: [...ownDefining, ...ownSupporting], verdict: 'ok',
      reason: `Content matches ${label(declaredType)} (${ownDefining.slice(0, 3).join(', ')}).` };
  }

  // No defining marker of its own. Does something ELSE define it — CONCLUSIVELY?
  //
  // TWO distinct defining markers are required to convict, and that threshold is not
  // arbitrary: measured against every stored document, 1-hit verdicts were wrong 5 times
  // out of 5 and 2-hit verdicts were right 2 times out of 2. A single phrase turns up
  // incidentally — a cross-reference or a schedule heading — which is how the literal
  // words "form a" inside a combined "MOA & AOA.pdf" convicted it of being a Form A.
  // Two independent defining phrases mean the document really is that document.
  //
  // This matters most for SECP filings, which merchants routinely bundle into ONE PDF
  // uploaded against several slots. A combined MOA+AOA must never be called mis-filed
  // just because OCR surfaced one heading and not the other.
  const CONVICT_MIN_DEFINING = 2;
  let best = null;
  for (const other of VERIFIABLE) {
    if (other === declaredType) continue;
    const d = hits(t, ts, MARKERS[other].defining);
    if (d.length < CONVICT_MIN_DEFINING) continue;
    const score = d.length * 10 + hits(t, ts, MARKERS[other].supporting).length;
    if (!best || score > best.score) best = { type: other, hits: d, score };
  }

  if (best) {
    return {
      ...base, ownHits: ownSupporting, looksLike: best.type, otherHits: best.hits, verdict: 'mistyped',
      reason: `This file was submitted as the ${label(declaredType)}, but its content is `
        + `a ${label(best.type)} (${best.hits.slice(0, 3).join(', ')}). `
        + `The ${label(declaredType)} appears not to have been provided.`,
    };
  }

  return {
    ...base, ownHits: ownSupporting, verdict: 'unknown',
    reason: `Could not confirm this file is a ${label(declaredType)}, and it does not clearly match another type.`,
  };
}

const LABELS = {
  utility_bill: 'Utility Bill', ntn: 'NTN Certificate',
  certificate_of_incorporation: 'Certificate of Incorporation', cnic_package: 'CNIC',
  form_a: 'Form A', form_29: 'Form 29', moa: 'Memorandum of Association',
  aoa: 'Articles of Association', partnership_deed: 'Partnership Deed',
};
export const label = (t) => LABELS[t] || String(t).replace(/_/g, ' ');

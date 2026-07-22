// LABEL-ANCHORED FIELD EXTRACTION.
//
// The extractor used to hand the whole OCR blob to the LLM (or to a bare regex) and
// accept whatever came back. With no anchor to the printed LABEL, the first
// plausible-looking token on the page won that field. That is the single root cause
// behind a family of false rejections:
//
//   registration_number  form "0254410"   vs OCR "20240326 2030565"
//                        → a filing/scan STAMP (YYYYMMDD + doc id), not a CUIN.
//   date_of_incorporation form "2023-03-26" vs OCR "24/03/2024"
//                        → the document's PRINT/ISSUE date, not the incorporation date.
//   utility_address      form "…MM Alam Road, Gulberg 2, Lahore" vs OCR "CANALPARK(109501)"
//                        → the SUBDIVISION/feeder name, not the premises address.
//
// None of those are OCR errors — OCR read the page correctly. The wrong REGION of the
// page was chosen. So the fix belongs here, before any comparison: find the printed
// label, take the value that belongs to it, and refuse to emit a value that fails the
// field's own shape rules. A field that cannot be located confidently returns null,
// which the caller turns into MANUAL REVIEW rather than a mismatch — never a rejection
// built on a value we are not sure we read.
//
// Everything here is deterministic (no LLM) and side-effect free.
import { normalizeDate } from './dates.js';

/** Flatten an OCR result into scored lines. Line-level confidence is what lets a
 *  single extracted field carry its OWN confidence instead of the document mean. */
export function toLines(ocr) {
  const out = [];
  for (const [pi, pg] of (ocr?.pages || []).entries()) {
    for (const l of pg.lines || []) {
      const text = String(l.text ?? '').trim();
      if (text) out.push({ text, confidence: pct(l.confidence), page: pi + 1 });
    }
  }
  // Some OCR paths only give us full_text (and the CNIC test harness passes it
  // directly). Fall back to splitting it, with unknown per-line confidence.
  if (!out.length && ocr?.full_text) {
    for (const t of String(ocr.full_text).split('\n')) {
      const text = t.trim();
      if (text) out.push({ text, confidence: null, page: 1 });
    }
  }
  return out;
}

const pct = (c) => (c == null ? null : Math.round(c * 100 * 100) / 100);
const flat = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

// ── Value shapes ─────────────────────────────────────────────────────────────
const DATE_RE = /\b(\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}|\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}|\d{1,2}[\s.\-]*[A-Za-z]{3,9}[\s.\-]*\d{2,4})\b/;
const REG_RE = /\b([A-Z]{0,4}[-\s]?\d{4,10}(?:[-/][A-Z0-9]{1,6})?)\b/i;

/** "20240326" / "2024-03-26" read as a bare number is a DATE STAMP, not an id. */
export function looksLikeDateStamp(v) {
  const d = String(v ?? '').replace(/\D/g, '');
  if (d.length !== 8) return false;
  const y = +d.slice(0, 4); const m = +d.slice(4, 6); const day = +d.slice(6, 8);
  return y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && day >= 1 && day <= 31;
}

/**
 * Shape rules for an SECP registration number / CUIN. Rejecting a wrong-shaped value
 * is what stops a scan stamp, a bill number, a CNIC or an NTN being compared against
 * the merchant's declared registration number.
 */
export function isPlausibleRegistrationNumber(v, { ntn = null, cnics = [] } = {}) {
  const raw = String(v ?? '').trim();
  if (!raw) return false;
  const d = raw.replace(/\D/g, '');
  if (d.length < 5 || d.length > 12) return false;   // CUINs sit in this band
  // A BARE YEAR is not a registration number. SECP certificates cite the governing
  // statute — "Companies Ordinance 1984" — and a 4-digit minimum let "1984" win the
  // field on the IDEAS certificate, replacing the correct "00000010596".
  if (/^(1[89]\d{2}|20\d{2}|21\d{2})$/.test(d)) return false;
  if (looksLikeDateStamp(raw)) return false;          // YYYYMMDD filing/scan stamp
  if (d.length === 13) return false;                  // CNIC
  if (ntn && d === String(ntn).replace(/\D/g, '')) return false;
  if (cnics.some((c) => String(c).replace(/\D/g, '') === d)) return false;
  // A run of several space-separated long numbers is a stamp line
  // ("20240326 2030565"), never a single registration number.
  if (/\d[\s]+\d/.test(raw) && raw.replace(/\D/g, '').length > 10) return false;
  return true;
}

// ── Label matching ───────────────────────────────────────────────────────────
// A spec locates ONE field. `labels` are ranked: earlier = more specific, and a more
// specific label always beats a vaguer one found elsewhere on the page. `negative`
// labels VETO a line outright — that is how "Billing Office"/"Sub Division" stop
// masquerading as the premises address, and how "Date of Issue" stops being read as
// the date of incorporation.
function labelHit(lineFlat, labels) {
  for (const [rank, lab] of labels.entries()) {
    const i = lineFlat.indexOf(flat(lab));
    if (i >= 0) return { rank, index: i, label: lab, end: i + flat(lab).length };
  }
  return null;
}

/**
 * Find the value printed against a label.
 *
 * Looks for the value on the label's own line (after the label), then on the
 * following lines — real documents put "Date of Incorporation" and its value in
 * either arrangement. Returns null rather than guessing.
 *
 * @returns {{value, confidence, label, line, method}|null}
 */
export function findLabeled(lines, {
  labels, negative = [], pattern = null, validate = null, lookahead = 2,
}) {
  const negFlat = negative.map(flat).filter(Boolean);
  const candidates = [];

  for (const [i, line] of lines.entries()) {
    const lf = flat(line.text);
    if (!lf) continue;
    const hit = labelHit(lf, labels);
    if (!hit) continue;
    // Veto: the line is really about something else ("Date of Issue", "Billing Office").
    if (negFlat.some((n) => lf.includes(n))) continue;

    const take = (raw, from, distance) => {
      let v = String(raw ?? '').replace(/^[\s:.\-–—#]+/, '').trim();
      if (!v) return;
      if (pattern) {
        const m = v.match(pattern);
        if (!m) return;
        v = (m[1] ?? m[0]).trim();
      }
      if (validate && !validate(v)) return;
      candidates.push({
        value: v,
        confidence: from.confidence,
        label: hit.label,
        line: from.text,
        method: distance === 0 ? 'label:same-line' : `label:+${distance}`,
        score: hit.rank * 10 + distance,
      });
    };

    // Value after the label on the same line. Slice the RAW line at the label end,
    // mapping through the flattened index is unreliable, so re-find the label in the
    // raw text case-insensitively.
    const rawIdx = line.text.toLowerCase().indexOf(String(hit.label).toLowerCase());
    if (rawIdx >= 0) take(line.text.slice(rawIdx + hit.label.length), line, 0);
    else take(line.text, line, 0);

    // Value on a following line (label printed above its value).
    for (let d = 1; d <= lookahead && i + d < lines.length; d++) {
      const nxt = lines[i + d];
      const nf = flat(nxt.text);
      if (!nf) continue;
      if (negFlat.some((n) => nf.includes(n))) break;   // ran into another field
      take(nxt.text, nxt, d);
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a.score - b.score);
  return candidates[0];
}

// ── Per-document field specs ─────────────────────────────────────────────────
// Only fields whose failure mode was "picked the wrong number on the page" need a
// deterministic anchor; soft prose fields still go to the LLM.

export const REGISTRATION_NUMBER_SPEC = {
  labels: [
    'company registration number', 'registration number', 'registration no',
    'incorporation number', 'cuin', 'reg no', 'corporate universal identification',
  ],
  negative: [
    'ntn', 'national tax', 'cnic', 'identity card', 'bill', 'consumer', 'customer id',
    'reference no', 'gst', 'sales tax', 'phone', 'mobile', 'contact', 'invoice',
    'account no', 'meter', 'challan', 'receipt',
  ],
  pattern: REG_RE,
};

export const DATE_OF_INCORPORATION_SPEC = {
  labels: [
    'date of incorporation', 'incorporated on', 'date of registration',
    'registered on', 'incorporation date', 'registration date',
  ],
  // The decisive fix for #4: every OTHER date printed on an SECP certificate is
  // explicitly excluded, so the extractor can no longer return the print/issue date.
  negative: [
    'date of issue', 'issue date', 'issued on', 'date of printing', 'printed on',
    'print date', 'date of filing', 'filed on', 'filing date', 'date of scan',
    'scanned on', 'generated on', 'date of expiry', 'expiry', 'valid till',
    'valid upto', 'date of birth', 'dated',
  ],
  pattern: DATE_RE,
  validate: (v) => Boolean(normalizeDate(v)),
};

export const UTILITY_ADDRESS_SPEC = {
  // SPECIFIC labels only. A bare "address" was here and it actively made things WORSE
  // than the LLM path on real bills: on MEG it anchored to a billing table and returned
  // "May 26 - 8067357 - 44 11273 4413000U…", and on Sneaker Hub it grabbed an empty
  // label block "TpeOffice,FloorNo:Building Name:NAPlot No" — both replacing addresses
  // that were previously extracted CORRECTLY. If no specific label is printed we return
  // nothing and let the LLM answer, rather than anchoring to whatever follows the most
  // common word on the page.
  labels: [
    'installation address', 'service address', 'premises address', 'property address',
    'customer address', 'consumer address', 'billing address',
  ],
  // The decisive fix for #6. On a Pakistani electricity bill the strings that sit
  // NEAREST the word "address" are the utility's own network topology — the
  // subdivision, the feeder, the grid station, the billing office. Those are
  // attributes of the SUPPLIER, not of the merchant's premises, and reading one of
  // them ("CANALPARK(109501)") produced a guaranteed address mismatch.
  negative: [
    'sub division', 'subdivision', 'sub div', 'feeder', 'grid', 'grid station',
    'billing office', 'consumer office', 'office code', 'office name', 'division',
    'circle', 'region', 'tariff', 'meter', 'reference no', 'connection type',
  ],
  validate: (v) => isPlausibleAddress(v),
};

/**
 * An address has to look like an address. A single all-caps token with a numeric code
 * ("CANALPARK(109501)") is a utility network code; a real premises address carries
 * several words, or a street/area/city term.
 */
// Place words are matched against the SQUASHED string, not on word boundaries.
// RapidOCR routinely runs a whole address together with no spaces —
// "PLOTNO.B-95.&B-96MEHRANTOWNSECTOR31-AKORANGI" and "352-MBLKMTOWNLHR" are both real,
// correct premises addresses. An earlier draft of this gate required 3+ whitespace-
// separated words and would have withheld them, breaking merchants that validate
// correctly today (the token layer in normalize.js already handles squashed forms).
// Verified against every address currently stored in ocr_results.
const PLACE_MARKERS = [
  'road', 'street', 'block', 'plot', 'house', 'floor', 'town', 'colony', 'market',
  'phase', 'sector', 'lane', 'avenue', 'chowk', 'bazar', 'building', 'shop', 'plaza',
  'society', 'scheme', 'gali', 'mohalla', 'nagar', 'abad', 'gulberg', 'korangi',
  'mehran', 'lahore', 'karachi', 'islamabad', 'rawalpindi', 'faisalabad', 'multan',
  'peshawar', 'quetta', 'sialkot', 'gujranwala', 'lhr', 'khi', 'isb',
];

export function isPlausibleAddress(v) {
  const raw = String(v ?? '').trim();
  if (raw.length < 8) return false;
  if (!/[a-z]/i.test(raw)) return false;

  // A BILLING TABLE ROW, not an address: "May 26 - 8067357 - 44 11273 4413000U -
  // 78521 - 15 Jun 26". Mostly digits, and several separate numeric runs. A real
  // address is mostly letters even when it carries a plot and a street number.
  const letters = (raw.match(/[a-z]/gi) || []).length;
  const numerals = (raw.match(/\d/g) || []).length;
  if (numerals > letters) return false;
  if ((raw.match(/\b\d{4,}\b/g) || []).length >= 2) return false;

  // AN EMPTY LABEL BLOCK, not an address: "TpeOffice,FloorNo:Building Name:NAPlot No".
  // Field captions with no values after them — several "label:" pairs, or the
  // not-applicable marker standing in for the value.
  if ((raw.match(/:/g) || []).length >= 2) return false;
  if (/\b(n\s*\/?\s*a|not applicable)\b/i.test(raw)) return false;

  const squashed = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  // A bare utility network code — "CANALPARK(109501)", "109501", "ABC-1234". One word
  // (or none) followed by a numeric code, with nothing that names a place.
  if (/^[a-z]*\d{3,}$/.test(squashed) && !PLACE_MARKERS.some((p) => squashed.includes(p))) return false;
  // A single short token is a network label, not an address, even when it happens to
  // contain a place name — "GULBERG-2" is a FEEDER. (The feeder line is normally
  // vetoed by the negative-label list; this is the second line of defence.) A genuine
  // address squashed into one token is long: "352-MBLKMTOWNLHR" is 16 characters.
  const oneToken = raw.split(/\s+/).filter(Boolean).length === 1;
  if (oneToken && raw.length < 12) return false;
  if (PLACE_MARKERS.some((p) => squashed.includes(p))) return true;
  return raw.split(/\s+/).filter(Boolean).length >= 3;
}

// GLOBAL NORMALIZATION + CONFIDENCE-BASED COMPARISON LAYER.
//
// Every OCR-vs-form comparison in the validation engine goes through here, so the
// rules for "are these the same value?" live in ONE place instead of being reinvented
// per field. The engine used to compare too literally and rejected merchants over
// pure formatting noise:
//
//   date_of_incorporation  "2023-05-18T19:00:00.000Z" vs "Two Thousand and Twenty Three"
//   place_of_incorporation "Islamabad"                vs "lslamabad"   (OCR I→l)
//   outlet_address         "APP#208 FLR#2 …"          vs "…Plot#1,2,3,4, FLR#2 …"
//   ntn                    "5412309-6"                vs "5412309"     (check digit dropped)
//
// None of those are real discrepancies. Normalization happens FIRST; only then is a
// similarity computed, and the verdict is a CONFIDENCE score rather than a yes/no on
// raw strings — so formatting noise scores high and passes, while genuinely different
// values still score low and are still reported.
//
// Normalization is for COMPARISON ONLY. Stored and displayed values are never rewritten.
import { normalizeDate } from './dates.js';

// ── OCR character folding ────────────────────────────────────────────────────
// Visually confusable glyphs collapse to one representative. Applied to both sides,
// so what matters is consistency, not legibility: "Islamabad" and "lslamabad" both
// become "isiamabad" and therefore match.
const OCR_TEXT_FOLD = {
  l: 'i', I: 'i', '1': 'i', '|': 'i', '!': 'i',
  0: 'o', O: 'o', Q: 'o',
  5: 's', S: 's', $: 's',
  8: 'b', B: 'b',
  2: 'z', Z: 'z',
  9: 'g', G: 'g',
};
// Identifiers (NTN/CNIC/registration numbers) are digit strings, so confusable
// LETTERS fold the other way — into the digit they were misread from.
const OCR_DIGIT_FOLD = {
  o: '0', O: '0', D: '0', Q: '0',
  l: '1', I: '1', i: '1', '|': '1',
  s: '5', S: '5',
  b: '8', B: '8',
  z: '2', Z: '2',
  g: '9', G: '9',
  t: '7', T: '7',
};

// ── Abbreviations ────────────────────────────────────────────────────────────
// Expanded before comparison so "FLR#2" and "Floor 2" are the same tokens. Extends
// the older list in fuzzy.js with the forms seen on real Pakistani utility bills and
// NTN certificates.
const ABBREV = {
  // building / unit
  flr: 'floor', fl: 'floor', flor: 'floor', floor: 'floor',
  app: 'apartment', apt: 'apartment', appt: 'apartment', apartment: 'apartment',
  off: 'office', offc: 'office', ofc: 'office',
  bldg: 'building', bld: 'building', bldng: 'building',
  ste: 'suite', shp: 'shop', plt: 'plot', hno: 'house', hse: 'house',
  bnglw: 'bungalow', bglw: 'bungalow',
  // streets
  st: 'street', str: 'street', strt: 'street', gali: 'street',
  rd: 'road', road: 'road', ave: 'avenue', avn: 'avenue', av: 'avenue',
  ln: 'lane', hwy: 'highway', rte: 'route', blvd: 'boulevard',
  // areas
  blk: 'block', bl: 'block', ph: 'phase', sec: 'sector', sect: 'sector',
  colony: 'colony', twn: 'town', mkt: 'market',
  // cities (OCR/short forms seen in the wild)
  ibd: 'islamabad', isb: 'islamabad', islamabad: 'islamabad',
  khi: 'karachi', lhr: 'lahore', rwp: 'rawalpindi', fsd: 'faisalabad', pesh: 'peshawar',
  // misc
  no: 'number', num: 'number', nos: 'number', opp: 'opposite',
};

// Tokens that carry no identifying information — dropping them stops a merchant being
// judged on boilerplate. "islamabad electric supply company" on a utility bill is the
// UTILITY's name, not part of the premises address.
const STOP = new Set([
  'the', 'and', 'of', 'at', 'in', 'near', 'opposite', 'main', 'pakistan',
  'number', 'office', 'shop', 'plot', 'house', 'floor', 'apartment', 'building',
  'electric', 'supply', 'company', 'ltd', 'limited', 'pvt', 'private',
  'wapda', 'sui', 'gas', 'water', 'board',
]);

/** Unicode-normalize, strip diacritics, lowercase, drop punctuation, collapse spaces. */
export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')       // combining accents
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')     // punctuation → space (hyphens, #, commas…)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Fold OCR-confusable characters (text direction). Comparison use only. */
export function ocrFoldText(s) {
  return String(s ?? '').split('').map((c) => OCR_TEXT_FOLD[c] ?? OCR_TEXT_FOLD[c.toLowerCase()] ?? c).join('');
}

/** Fold OCR-confusable characters toward DIGITS, then keep digits only (identifiers). */
export function normalizeIdentifier(s) {
  const folded = String(s ?? '').split('').map((c) => OCR_DIGIT_FOLD[c] ?? c).join('');
  return folded.replace(/\D/g, '');
}

/** Comparable token list: normalized, abbreviation-expanded, OCR-folded, stop-words out. */
export function tokens(s, { dropStop = true } = {}) {
  return normalizeText(s)
    .split(' ')
    .map((t) => ABBREV[t] || t)
    .filter((t) => t && (!dropStop || !STOP.has(t)))
    .map((t) => ocrFoldText(t));
}

// ── Similarity primitives ────────────────────────────────────────────────────
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Edit-distance similarity in [0,1] over OCR-folded normalized strings. */
export function textSimilarity(a, b) {
  const x = ocrFoldText(normalizeText(a));
  const y = ocrFoldText(normalizeText(b));
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/**
 * Token-set similarity for addresses: how much of the SHORTER address is present in
 * the longer one. Coverage (not Jaccard) is the right measure because one side is
 * routinely padded with extra context — the utility company's own name and branch,
 * a city repeated twice — which should not dilute a genuine match.
 */
export function tokenCoverage(a, b) {
  const A = [...new Set(tokens(a))];
  const B = [...new Set(tokens(b))];
  if (!A.length || !B.length) return 0;
  const [short, long] = A.length <= B.length ? [A, B] : [B, A];
  const longSet = new Set(long);
  // Token boundaries are not reliable across documents: one writes "FA-22" (two
  // tokens) where the other writes "FA22" (one), and "Techno City" where the other
  // writes "Technocity". Comparing against the SQUASHED string as well as the token
  // set means the same address is not judged different over a hyphen or a space.
  const longSquashed = long.join('');
  const matched = short.filter((t) => {
    if (longSet.has(t)) return true;
    if (t.length >= 3 && longSquashed.includes(t)) return true;         // split/compound words
    return t.length >= 4 && long.some((u) => u.length >= 4 && textSimilarity(t, u) >= 0.85); // OCR noise
  }).length;
  return matched / short.length;
}

// ── Dates, including years written in words ──────────────────────────────────
const WORD_SMALL = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const WORD_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

/**
 * "Two Thousand and Twenty Three" → 2023 · "nineteen ninety five" → 1995.
 * Returns null when the text is not a year in words.
 */
export function yearFromWords(s) {
  const all = normalizeText(s).split(' ').filter((t) => t && t !== 'and');
  if (!all.length) return null;
  const isNum = (t) => t in WORD_SMALL || t in WORD_TENS || t === 'thousand' || t === 'hundred';

  // The whole string used to have to BE the year, so a real SECP phrasing —
  // "Twenty Fourth day of February, Two Thousand and Sixteen" — parsed as nothing at
  // all and the incorporation date fell through as "unparseable". Scan for the
  // number-word RUNS instead and evaluate each, so the year is recovered from inside
  // prose. Ordinals ("fourth", "seventh") are not number words here, which is what
  // keeps the DAY from being mistaken for the year.
  const runs = [];
  let cur = [];
  for (const t of all) {
    if (isNum(t)) cur.push(t);
    else { if (cur.length) runs.push(cur); cur = []; }
  }
  if (cur.length) runs.push(cur);

  const evaluate = (w) => {
    const k = w.indexOf('thousand');
    if (k >= 0) {
      const lead = w.slice(0, k).reduce((n, t) => n + (WORD_SMALL[t] ?? WORD_TENS[t] ?? 0), 0) || 1;
      const rest = w.slice(k + 1).reduce((n, t) => n + (WORD_SMALL[t] ?? WORD_TENS[t] ?? 0), 0);
      return lead * 1000 + rest;
    }
    if (w.length >= 2 && WORD_SMALL[w[0]] >= 10 && WORD_SMALL[w[0]] <= 19) {
      // "nineteen ninety five" → 19 * 100 + 95
      return WORD_SMALL[w[0]] * 100 + w.slice(1).reduce((n, t) => n + (WORD_SMALL[t] ?? WORD_TENS[t] ?? 0), 0);
    }
    return null;
  };

  for (const run of runs) {
    const year = evaluate(run);
    if (year && year >= 1800 && year <= 2200) return year;
  }
  return null;
}

/**
 * The exact calendar day (YYYY-MM-DD) when the value states one, else null.
 *
 * Delegates the many numeric/month-name formats to the existing normalizeDate() rather
 * than re-implementing them. Two subtleties:
 *  • A `date` column from Postgres arrives as a Date at LOCAL midnight, which in PKT
 *    serialises as "…T19:00:00.000Z" the previous day — so a Date/timestamp is read
 *    with LOCAL components, or every stored date would compare one day early.
 *  • A plain "YYYY-MM-DD" string carries no timezone and is taken verbatim.
 */
export function isoDay(v) {
  if (v == null) return null;
  const local = (d) => (Number.isNaN(d.getTime()) ? null
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  if (v instanceof Date) return local(v);
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;              // plain ISO day
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return local(new Date(s)); // timestamp
  return normalizeDate(s);                                   // DD/MM/YYYY, month names, …
}

/** The 4-digit year in any supported representation, or null. */
export function extractYear(v) {
  if (v == null) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.getUTCFullYear();
  const day = isoDay(v);
  if (day) return Number(day.slice(0, 4));
  const s = String(v).trim();
  const words = yearFromWords(s);
  if (words) return words;
  const bare = s.match(/\b(1[89]\d{2}|20\d{2}|21\d{2})\b/); // any loose 4-digit year
  return bare ? Number(bare[1]) : null;
}

/**
 * True when an address states only a general locality — a town, area or city with no
 * street, plot or building detail ("East Jamshed Town").
 *
 * Such a value is NOT evidence of a discrepancy. An NTN certificate that records only
 * the tax town cannot confirm OR refute a full street address: DMCHS/Tipu Sultan Road
 * genuinely sits inside East Jamshed Town, but establishing that needs a gazetteer we
 * do not have. Token coverage against a full address is then ~9%, which the engine
 * reported as "Head Office Address does not match" — an accusation the document does
 * not support. Comparisons treat this as INSUFFICIENT EVIDENCE instead, mirroring how
 * dates fall back to year precision when a document states only a year.
 */
export function isCoarseLocality(s) {
  const t = tokens(s, { dropStop: false });
  if (!t.length || t.length > 4) return false;
  // Any street/plot/house number means the address is specific, not locality-grade.
  if (/\d/.test(String(s ?? ''))) return false;
  return true;
}

// ── The single comparison entry point ────────────────────────────────────────
// Confidence bands: >= 0.90 match · 0.70-0.89 probable (still a match, flagged
// lower) · < 0.70 genuine mismatch. Addresses use a lower bar because one side is
// routinely truncated or padded by the document it came from.
export const CONFIDENT = 0.90;
export const PROBABLE = 0.70;

/**
 * Compare a form value against an OCR value for one field.
 * @returns {{ok:boolean, confidence:number, method:string, reason:string}}
 */
export function compareValues(field, formValue, ocrValue) {
  const f = String(field || '');
  const bothBlank = !String(formValue ?? '').trim() || !String(ocrValue ?? '').trim();
  if (bothBlank) return { ok: true, confidence: 1, method: 'blank', reason: 'Nothing to compare.' };

  // IDENTIFIERS — NTN / CNIC / registration number. Digits only, after folding letters
  // the OCR may have substituted. A dropped or added CHECK DIGIT is not a mismatch:
  // "5412309-6" and "5412309" are the same NTN written with and without its suffix.
  if (f === 'ntn' || f.includes('cnic') || f === 'registration_number') {
    const a = normalizeIdentifier(formValue);
    const b = normalizeIdentifier(ocrValue);
    if (!a || !b) return { ok: true, confidence: 1, method: 'identifier', reason: 'One side has no digits.' };
    if (a === b) return { ok: true, confidence: 1, method: 'identifier', reason: 'Identifiers match exactly.' };
    const [long, short] = a.length >= b.length ? [a, b] : [b, a];
    if (long.startsWith(short) && long.length - short.length <= 2) {
      return { ok: true, confidence: 0.95, method: 'identifier:core',
        reason: `Same core identifier — one side omits a ${long.length - short.length}-digit suffix (check digit).` };
    }
    const sim = textSimilarity(a, b);
    return { ok: false, confidence: sim, method: 'identifier',
      reason: `Identifiers differ (${a} vs ${b}).` };
  }

  // DATES — compare the calendar day when both sides give one; fall back to the YEAR
  // when a document only states a year (including one written in words).
  if (f.includes('date')) {
    const ya = extractYear(formValue);
    const yb = extractYear(ocrValue);
    const da = isoDay(formValue);
    const db = isoDay(ocrValue);
    if (da && db) {
      const same = da === db;
      return { ok: same, confidence: same ? 1 : (ya && ya === yb ? 0.75 : 0),
        method: 'date:full', reason: same ? 'Same calendar day.' : `Different dates (${da} vs ${db}).` };
    }
    if (ya && yb) {
      const same = ya === yb;
      return { ok: same, confidence: same ? 0.92 : 0, method: 'date:year',
        reason: same ? `Same year (${ya}) — one side states only the year.` : `Different years (${ya} vs ${yb}).` };
    }
    // Neither side parsed — do not manufacture a mismatch out of an unreadable value.
    return { ok: true, confidence: 0.5, method: 'date:unparsed',
      reason: 'Date could not be parsed on one side; not treated as a mismatch.' };
  }

  // ADDRESSES — token coverage after abbreviation expansion and OCR folding.
  if (f.includes('address')) {
    const cov = tokenCoverage(formValue, ocrValue);
    const sim = textSimilarity(formValue, ocrValue);
    const confidence = Math.max(cov, sim);
    const ok = confidence >= PROBABLE;
    return { ok, confidence, method: 'address:tokens',
      reason: ok
        ? `Addresses agree on ${Math.round(confidence * 100)}% of their identifying parts.`
        : `Addresses share only ${Math.round(confidence * 100)}% of their identifying parts.` };
  }

  // NAMES and everything else — OCR-folded similarity, so a single misread glyph
  // ("Islamabad" / "lslamabad") is a high-confidence match rather than a rejection.
  const sim = textSimilarity(formValue, ocrValue);
  const tok = tokenCoverage(formValue, ocrValue);
  const confidence = Math.max(sim, tok);
  const ok = confidence >= (f.includes('name') ? PROBABLE : CONFIDENT - 0.05);
  return { ok, confidence, method: 'text',
    reason: ok
      ? `Values match at ${Math.round(confidence * 100)}% after normalization${sim < 1 ? ' (formatting/OCR differences only)' : ''}.`
      : `Values differ (${Math.round(confidence * 100)}% similar).` };
}

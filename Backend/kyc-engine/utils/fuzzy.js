// Fuzzy text matching for validation. Handles the spec's requirement that
// "Muhammad / Mohammad / Muhamad" be treated as the same when similarity is high,
// and powers the address token-overlap comparison.

/** Levenshtein edit distance. */
export function levenshtein(a, b) {
  a = a || ''; b = b || '';
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

const normalize = (s) => (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

/** Similarity in [0,1] from edit distance on normalized strings. */
export function similarity(a, b) {
  const x = normalize(a), y = normalize(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  const dist = levenshtein(x, y);
  return 1 - dist / Math.max(x.length, y.length);
}

// ── PERSON NAMES ─────────────────────────────────────────────────────────────
// Honorifics / titles that are not part of the name identity.
const NAME_HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'mstr', 'dr', 'prof',
  'engr', 'sir', 'madam', 'mdm', 'jenab', 'janab']);
// All the common Pakistani spellings/abbreviations of "Muhammad" collapse to one
// token, so "M. Azain" / "Mohammad Azain" / "Muhammad Azain" are one person.
const MUHAMMAD_VARIANTS = new Set(['muhammad', 'mohammad', 'mohammed', 'muhammed',
  'muhamad', 'mohamad', 'mohamed', 'mohd', 'muhd', 'mhd', 'md']);
// "son/daughter/wife of" separators — everything after is a father/husband name,
// not part of the person's own name.
const NAME_SEPARATORS = new Set(['s/o', 'd/o', 'w/o', 'so', 'do', 'wo']);

/** Canonical name tokens: lowercased, de-punctuated, honorifics dropped, every
 *  Muhammad-spelling folded to "muhammad", truncated at s/o|d/o|w/o. */
export function personNameTokens(s) {
  const raw = String(s || '').toLowerCase()
    .replace(/[._]/g, ' ')            // "M." / initials → "m"
    .replace(/[^a-z\s/]/g, ' ')
    .replace(/\s+/g, ' ').trim()
    .split(' ');
  const out = [];
  for (const t of raw) {
    if (!t) continue;
    if (NAME_SEPARATORS.has(t)) break;             // stop at s/o, d/o, w/o
    if (NAME_HONORIFICS.has(t)) continue;          // drop titles
    out.push(MUHAMMAD_VARIANTS.has(t) ? 'muhammad' : t);
  }
  return out;
}

/** Canonical person-name string (order preserved) for storage/logging. */
export function normalizePersonName(s) {
  return personNameTokens(s).join(' ');
}

const tokenSim = (a, b) => {
  if (a === b) return 1;
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length);
};

/**
 * True if two strings name the same person, tolerant of ordering, spacing,
 * punctuation, capitalization, honorifics, Muhammad-spelling variants, and single
 * initials ("M. Azain" == "Muhammad Azain"). Order-independent: every token of the
 * shorter name must align to a token of the longer (exact, initial, or fuzzy).
 */
export function namesMatch(a, b, threshold = 0.85) {
  const A = personNameTokens(a);
  const B = personNameTokens(b);
  if (!A.length || !B.length) return false;

  // Order-independent exact set match.
  if ([...A].sort().join(' ') === [...B].sort().join(' ')) return true;

  const [short, long] = A.length <= B.length ? [A, B] : [B, A];
  const used = new Array(long.length).fill(false);
  let matched = 0;
  for (const t of short) {
    for (let i = 0; i < long.length; i++) {
      if (used[i]) continue;
      const u = long[i];
      const isInitial = (t.length === 1 && u.startsWith(t)) || (u.length === 1 && t.startsWith(u));
      if (t === u || isInitial || tokenSim(t, u) >= threshold) { used[i] = true; matched += 1; break; }
    }
  }
  // Every distinctive token of the shorter name found a home → same person.
  if (matched === short.length) return true;
  // Last resort: whole-string fuzzy (catches heavy OCR noise).
  return similarity(A.join(' '), B.join(' ')) >= threshold;
}

/** Alias kept explicit for call sites that specifically mean person names. */
export const personNamesMatch = namesMatch;

// ── ADDRESSES ────────────────────────────────────────────────────────────────
// Postal abbreviations folded to a canonical token so "St."=="Street", "Blk"=="Block".
const ADDRESS_ABBREV = {
  st: 'street', str: 'street', rd: 'road', ave: 'avenue', avn: 'avenue', av: 'avenue',
  ln: 'lane', blk: 'block', bl: 'block', ste: 'suite', apt: 'apartment', flr: 'floor',
  fl: 'floor', ph: 'phase', sec: 'sector', bldg: 'building', bnglw: 'bungalow',
  opp: 'opposite', near: 'near', hno: 'house', gali: 'street', chowk: 'chowk',
  rte: 'route', hwy: 'highway', khi: 'karachi', lhr: 'lahore', isb: 'islamabad',
  no: 'number', num: 'number', '#': 'number',
};
// Filler words that carry no distinguishing signal in an address.
const ADDRESS_STOP = new Set(['the', 'and', 'no', 'number', 'near', 'opposite',
  'main', 'pakistan', 'office', 'shop', 'plot', 'house', 'floor']);

/** Normalized, abbreviation-expanded address tokens (order is NOT preserved). */
export function addressTokensList(s) {
  return normalize(s).split(' ')
    .map((t) => ADDRESS_ABBREV[t] || t)
    .filter((t) => t && !ADDRESS_STOP.has(t));
}

function addressTokens(s) {
  return new Set(addressTokensList(s).filter((t) => t.length > 1));
}

/** Token-overlap of `candidate` against a reference address (e.g. utility bill). */
export function addressOverlap(candidate, reference) {
  const ref = addressTokens(reference);
  if (ref.size === 0) return { overlap: 0, matched: [] };
  const cand = addressTokens(candidate);
  const matched = [...ref].filter((t) => cand.has(t));
  return { overlap: matched.length / ref.size, matched };
}

/**
 * True if two addresses are equivalent ignoring word ORDER, punctuation, spacing,
 * and abbreviations. "Suite 3, Block A, Shahrah-e-Faisal" ==
 * "Block A Suite 3 Shahrah-e-Faisal". Uses set overlap: a match needs either high
 * coverage of the smaller address or a Jaccard score above `threshold`.
 */
export function addressesMatch(a, b, threshold = 0.5) {
  const A = addressTokens(a);
  const B = addressTokens(b);
  if (!A.size || !B.size) return false;
  const inter = [...A].filter((t) => B.has(t)).length;
  const union = new Set([...A, ...B]).size;
  const coverage = inter / Math.min(A.size, B.size);
  const jaccard = inter / union;
  return coverage >= 0.8 || jaccard >= threshold;
}

/** Only digits — for comparing CNIC / NTN across sources. */
export const digits = (s) => (s || '').replace(/\D/g, '');

// Placeholder / "not provided" values a merchant may type into a required field.
// These must be treated as EMPTY, not as a real value to compare against a
// document (otherwise "N/A" vs an OCR'd number is a false mismatch → false reject).
const BLANKISH = new Set(['', 'n/a', 'na', 'n.a', 'n.a.', 'n\\a', 'none', 'nil',
  'null', 'nan', '-', '--', '.', 'tbd', 'xx', 'xxx']);

/** True if a value is empty or a "not provided" placeholder ("N/A", "-", …). */
export function isBlankish(v) {
  if (v == null) return true;
  return BLANKISH.has(String(v).trim().toLowerCase());
}

// Legal-form / business tokens that are NOT part of the distinctive company name.
// Dropped from BOTH sides before comparison, so "M/S Attir" == "Attir" and
// "AZURE TECH (PRIVATE) LIMITED" == "Azure Tech".
const COMPANY_STOPWORDS = new Set(['messrs', 'private', 'pvt', 'limited', 'ltd',
  'smc', 'public', 'company', 'co', 'corporation', 'corp', 'incorporated', 'inc',
  'enterprises', 'enterprise', 'the', 'and']);

/**
 * Canonical form of a company / firm name for comparison. Strips a leading
 * "M/S" / "Messrs" business prefix and any legal-form suffix tokens
 * (Private, Limited, Pvt, Ltd, SMC, …), then lowercases and collapses
 * punctuation. "M/S Attir" and "Attir" both normalize to "attir".
 */
export function normalizeCompanyName(s) {
  let t = String(s || '').toLowerCase();
  // Leading business prefix: "m/s", "m/s.", "m.s", "m s", "messrs".
  t = t.replace(/^\s*(m\s*\/\s*s\.?|m\.?\s*s\.?|messrs\.?)\s+/i, ' ');
  return t
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !COMPANY_STOPWORDS.has(w))
    .join(' ')
    .trim();
}

/**
 * True if two company names are the same once legal prefixes/suffixes are
 * normalized away. Exact after normalization, or fuzzy-close (spelling/OCR
 * variants) above `threshold`.
 */
export function companyNamesMatch(a, b, threshold = 0.85) {
  const na = normalizeCompanyName(a);
  const nb = normalizeCompanyName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // One being a prefix/subset of the other (e.g. brand vs full legal name).
  if (na.includes(nb) || nb.includes(na)) return true;
  return similarity(na, nb) >= threshold;
}

/**
 * True if the declared company / business name appears ANYWHERE in a document's
 * full text — not just the single field OCR happened to extract. This matters for
 * NTN certificates that list several business / branch names under one taxpayer
 * (e.g. "Boost" is one of AU Technologies / Umer Enterprises / Boost): the brand
 * the merchant declared is present in the certificate even if it isn't the first
 * name the extractor picked. Every distinctive token of the declared name must
 * appear as a whole word in the text.
 */
export function companyNamePresentInText(declared, text) {
  const nd = normalizeCompanyName(declared);
  if (!nd || !text) return false;
  const hay = normalize(text); // lowercased, punctuation → spaces
  const tokens = nd.split(' ').filter((t) => t.length >= 2);
  if (!tokens.length) return false;
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return tokens.every((t) => new RegExp(`\\b${esc(t)}\\b`).test(hay));
}

/**
 * True when the declared NTN appears anywhere in a document's full text — used to
 * confirm an alphanumeric NTN (e.g. "A596791") that the field extractor's digit
 * regex can't capture, so a certificate listing several reference numbers doesn't
 * produce a false mismatch. Both sides are folded to bare alphanumerics with the
 * common OCR confusions (O↔0, I/L↔1) normalized, then a substring check is done.
 */
export function ntnPresentInText(ntn, text) {
  const fold = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1');
  const needle = fold(ntn);
  if (needle.length < 5 || !text) return false; // too short to be reliable
  return fold(text).includes(needle);
}

/**
 * Graded company-name comparison (Phase 3 severity). Returns:
 *   'match'  — same once M/S / Pvt Ltd etc. are normalized away (auto-fixed).
 *   'minor'  — not an exact match but clearly a variant (a word off, OCR noise) →
 *              MANUAL REVIEW, not an outright rejection.
 *   'mismatch' — genuinely different companies → REJECT.
 */
export function companyNameSeverity(a, b, matchThreshold = 0.85, minorThreshold = 0.6) {
  if (companyNamesMatch(a, b, matchThreshold)) return 'match';
  const sim = similarity(normalizeCompanyName(a), normalizeCompanyName(b));
  return sim >= minorThreshold ? 'minor' : 'mismatch';
}

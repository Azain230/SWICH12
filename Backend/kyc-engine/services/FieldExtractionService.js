// Turns a document's OCR output into typed fields with provenance.
//
// HYBRID extraction, by field character:
//   • Structured numbers (CNIC, NTN) → strict REGEX. They have fixed shapes, and
//     the LLM tends to mis-format them (e.g. padding an NTN into a CNIC shape).
//   • Soft fields (names, gender, dates, addresses, registration number) → the
//     local LLM reads the OCR text and returns clean values — far more robust than
//     regex on messy OCR (which used to grab labels like "CUIN" or "'s/").
// And it is DOCUMENT-TYPE-AWARE: each field is only pulled from doc types that
// actually carry it (no more father_name coming out of an MOA).
import { digits, namesMatch, similarity, normalizePersonName } from '../utils/fuzzy.js';
import { parseDateObj, normalizeDate } from '../utils/dates.js';
import { extractYear } from '../utils/normalize.js';
import {
  toLines, findLabeled, isPlausibleRegistrationNumber, isPlausibleAddress,
  REGISTRATION_NUMBER_SPEC, DATE_OF_INCORPORATION_SPEC, UTILITY_ADDRESS_SPEC,
} from '../utils/labeledFields.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { OllamaService } from './OllamaService.js';

const CNIC_RE = /\b\d{5}-?\d{7}-?\d\b/g;
const NTN_RE = /\b\d{7}-\d\b|\b\d{7}\b/;         // 7 digits, optional -check digit
const pct = (c) => Math.round((c ?? 0) * 100 * 100) / 100; // 0..1 -> 0..100

// All fields extracted per document type. Structured ones (cnic/ntn) are handled
// by regex below; the rest go to the LLM.
const FIELDS_BY_DOC = {
  cnic:        ['cnic', 'name', 'father_name', 'gender', 'date_of_birth', 'issue_date', 'expiry_date', 'residential_address'],
  cnic_front:  ['cnic', 'name', 'father_name', 'gender', 'date_of_birth', 'issue_date', 'expiry_date'],
  cnic_back:   ['residential_address', 'issue_date', 'expiry_date'],
  // `ntn_address` is what the merchant's Head Office Address is checked against — the
  // NTN certificate is the document that states it. Nothing read an address off this
  // document before, so there was nothing to verify the head office address with.
  ntn:         ['ntn', 'company_name', 'ntn_address'],
  certificate_of_incorporation: ['registration_number', 'date_of_incorporation', 'place_of_incorporation', 'registration_authority', 'company_name'],
  registration_certificate:     ['registration_number', 'date_of_incorporation', 'registration_authority', 'company_name'],
  utility_bill:                 ['utility_address'],
};
const STRUCTURED = new Set(['cnic', 'ntn']);

const FIELD_DESC = {
  name: 'full name of the person on the card',
  father_name: "the father's or husband's name",
  gender: 'Male or Female',
  date_of_birth: 'date of birth',
  issue_date: 'date the card/document was issued',
  expiry_date: 'date the card/document expires',
  residential_address: 'residential / present address',
  company_name: 'the registered company / business name',
  registration_number: 'the SECP Registration Number / CUIN / Incorporation Number '
    + 'printed after a "Registration No", "CUIN", or "Incorporation Number" label on '
    + 'this SECP/Registrar registration document. Return the NUMBER value only (not the '
    + 'label words). This is NOT a bill number, GST number, consumer/customer id, NTN, '
    + 'CNIC, or phone number — if the only numbers present are those, return null.',
  date_of_incorporation: 'date of incorporation / registration of the company or firm',
  place_of_incorporation: 'place / city of incorporation',
  registration_authority: 'the authority that issued this registration — e.g. "SECP" '
    + '(Securities and Exchange Commission of Pakistan) for companies, or "Registrar '
    + 'of Firms" for partnerships. Return the authority name only, or null.',
  utility_address: 'the service / premises postal address printed on this utility bill '
    + '(the address the utility is billed to). Return the address line only, or null.',
  ntn_address: 'the business / registered postal address printed on this NTN or tax '
    + 'registration certificate (often labelled "Address", "Business Address" or '
    + '"Registered Address"). Return the address line only — not the taxpayer name, '
    + 'NTN number, or any label words. Return null if no address is printed.',
};

// Strong markers of a utility (electricity/gas/water) bill. When a document typed
// as a registration/incorporation certificate actually contains these, it was
// mis-classified on upload — extracting a "registration number" from it just grabs
// the BILL number (this is exactly how "5317098" was pulled for M/S Attir). We skip
// registration-field extraction on such pages rather than emit an arbitrary value.
const UTILITY_BILL_MARKERS = [
  'electricity consumer bill', 'consumer bill', 'lesco', 'k-electric', 'kelectric',
  'sui gas', 'sui northern', 'sui southern', 'wapda', 'iesco', 'gepco', 'fesco',
  'mepco', 'hesco', 'pesco', 'qesco', 'sepco', 'units consumed', 'payable within due date',
  'billing month', 'bill month', 'g.s.t #', 'gst #', 'meter no', 'reference no',
  'due date', 'reading date',
];
const REG_DOC_TYPES = new Set(['certificate_of_incorporation', 'registration_certificate']);

function looksLikeUtilityBill(text) {
  const low = String(text || '').toLowerCase();
  const hits = UTILITY_BILL_MARKERS.filter((m) => low.includes(m));
  return { isBill: hits.length >= 2, hits };
}

export async function extractFields(ocr, documentName, documentType) {
  const targets = FIELDS_BY_DOC[documentType];
  if (!targets || !targets.length) return [];

  const text = ocr.full_text
    || (ocr.pages || []).flatMap((p) => (p.lines || []).map((l) => l.text)).join('\n');
  if (!text.trim()) return [];

  // Guard: a registration/incorporation doc that is really a utility bill must NOT
  // yield a registration_number / date_of_incorporation (it would grab the bill's
  // own numbers). Skip extraction and flag the mis-typed document.
  if (REG_DOC_TYPES.has(documentType)) {
    const { isBill, hits } = looksLikeUtilityBill(text);
    if (isBill) {
      logger.warn({ documentName, documentType, markers: hits },
        `[extract] "${documentName}" is typed ${documentType} but looks like a UTILITY BILL — skipping registration-field extraction (would emit the bill number)`);
      return [];
    }
  }

  const confs = (ocr.pages || []).flatMap((p) => (p.lines || []).map((l) => l.confidence)).filter((c) => c != null);
  const meanConf = confs.length ? pct(confs.reduce((a, b) => a + b, 0) / confs.length) : 60;

  const lines = toLines(ocr);

  const rows = [];
  const row = (field, value, { confidence = meanConf, method = 'llm', page = null } = {}) => rows.push({
    field_name: field, ocr_value: value, confidence: confidence ?? meanConf,
    extraction_method: method,
    page_number: page, bounding_box: null, document_name: documentName,
  });

  // --- structured numbers via regex ---
  if (targets.includes('cnic')) {
    const m = text.match(CNIC_RE);
    if (m) row('cnic', formatCnic(m[0]), { confidence: lineConfidenceFor(lines, m[0]) ?? meanConf, method: 'regex' });
  }
  if (targets.includes('ntn')) {
    const m = ntnFromText(text);
    if (m) row('ntn', m, { confidence: lineConfidenceFor(lines, m) ?? meanConf, method: 'regex' });
  }

  // ── PASS 1 — DETERMINISTIC, LABEL-ANCHORED EXTRACTION ─────────────────────
  // These three fields are the ones that used to be filled by "the first plausible
  // token on the page". They are now read from the value printed against their own
  // LABEL, with the competing labels (Date of Issue, Sub Division, …) vetoed. If the
  // label is not found, the field is left EMPTY on purpose — an empty field routes to
  // manual review, whereas a guessed one produces a false mismatch.
  const anchoredSpecs = anchoredSpecsFor(targets, text);
  const anchored = new Set();
  for (const [key, spec] of Object.entries(anchoredSpecs)) {
    const hit = findLabeled(lines, spec);
    if (!hit) {
      logger.info({ documentName, documentType, field: key },
        `[extract] ${key}: no labelled value found — leaving blank for manual review rather than guessing`);
      continue;
    }
    anchored.add(key);
    row(key, hit.value, { confidence: hit.confidence ?? meanConf, method: hit.method });
    logger.info({ documentName, field: key, value: hit.value, label: hit.label, confidence: hit.confidence, method: hit.method },
      `[extract] ${key} = "${hit.value}" (anchored to the "${hit.label}" label)`);
  }

  // ── PASS 2 — SOFT FIELDS VIA THE LLM, SHAPE-GATED ─────────────────────────
  // Anything the anchored pass already answered is not asked again. Whatever the model
  // does return for a gated field must still satisfy that field's shape rules, so a
  // hallucinated or mis-picked value is dropped instead of being compared.
  const soft = targets.filter((k) => !STRUCTURED.has(k) && !anchored.has(k));
  if (soft.length) {
    const extracted = await OllamaService.extractFields(text, soft.map((k) => ({ key: k, desc: FIELD_DESC[k] })));
    for (const key of soft) {
      let val = extracted?.[key];
      if (val == null) continue;
      val = String(val).trim();
      if (!val || val.toLowerCase() === 'null' || val.toLowerCase() === 'n/a') continue;
      const gate = VALUE_GATES[key];
      if (gate && !gate(val, text)) {
        logger.warn({ documentName, documentType, field: key, rejected_value: val },
          `[extract] DISCARDED ${key}="${val}" — it does not have the shape of a ${key.replace(/_/g, ' ')}; field left blank for manual review`);
        continue;
      }
      row(key, val, { confidence: lineConfidenceFor(lines, val) ?? meanConf, method: 'llm' });
    }
  }
  return rows;
}

/**
 * Which fields this document type must be able to yield. VerificationService uses this
 * to tell "we never looked for it" apart from "we looked and could not read it" — the
 * latter is what routes an application to manual review instead of a rejection.
 */
export function expectedFieldsFor(documentType) {
  return FIELDS_BY_DOC[documentType] || [];
}

// Confidence of the OCR line a value was actually read from. Replaces the old
// document-MEAN confidence, which gave a crisply-printed registration number and a
// smudged address the identical score and made confidence-based review meaningless.
function lineConfidenceFor(lines, value) {
  const needle = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!needle) return null;
  let best = null;
  for (const l of lines) {
    if (l.confidence == null) continue;
    const hay = l.text.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (hay.includes(needle) && (best == null || l.confidence > best)) best = l.confidence;
  }
  return best;
}

// The anchored specs, bound to this document's own context: a registration number is
// only plausible if it isn't the NTN or a CNIC printed on the same page.
function anchoredSpecsFor(targets, text) {
  const out = {};
  if (targets.includes('registration_number')) {
    const ntn = labelledNtn(text);
    const cnics = text.match(CNIC_RE) || [];
    out.registration_number = {
      ...REGISTRATION_NUMBER_SPEC,
      validate: (v) => isPlausibleRegistrationNumber(v, { ntn, cnics }),
    };
  }
  if (targets.includes('date_of_incorporation')) out.date_of_incorporation = DATE_OF_INCORPORATION_SPEC;
  if (targets.includes('utility_address')) out.utility_address = UTILITY_ADDRESS_SPEC;
  return out;
}

// Shape gates applied to LLM output for fields with a known failure mode.
const VALUE_GATES = {
  registration_number: (v, text) => isPlausibleRegistrationNumber(v, {
    ntn: labelledNtn(text), cnics: text.match(CNIC_RE) || [],
  }),
  // A date must be READABLE AS A DATE — but "readable" includes the prose forms SECP
  // certificates actually use ("Twenty Fourth day of February, Two Thousand and
  // Sixteen", "27th December 2004"). normalizeDate() alone returns null for those, and
  // gating on it would have discarded four incorporation dates currently stored — which
  // the comparison layer already matches correctly at year precision. So accept
  // anything from which a year can be recovered.
  date_of_incorporation: (v) => Boolean(normalizeDate(v) || extractYear(v)),
  utility_address: (v) => isPlausibleAddress(v),
  ntn_address: (v) => isPlausibleAddress(v),
};

function formatCnic(s) {
  const d = digits(s);
  return d.length === 13 ? `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}` : s.trim();
}

// An NTN that is EXPLICITLY LABELLED, with no loose fallback.
//
// Used only as the "this registration number is really the NTN" exclusion. The loose
// fallback in ntnFromText() matches any bare 7-digit token, and an SECP incorporation
// certificate carries NO NTN at all — so the fallback matched the 7-digit CUIN itself,
// the exclusion concluded "registration number == NTN", and three CORRECT registration
// numbers (AZURE TECH 0233459, IT Corner 0230087, Nature Rang 0254410) were withheld.
// An exclusion must only fire on evidence that is actually there.
function labelledNtn(text) {
  const m = String(text || '').match(/(?:ntn|n\.?t\.?n)\s*[:.]?\s*([A-Z]?\d{6,7}-?\d?)/i);
  return m ? m[1] : null;
}

// Prefer an NTN printed after an NTN/Reference label; else the first 7(-1) digit token.
function ntnFromText(text) {
  // Prefer a value that is explicitly labelled "NTN". Allow an optional leading
  // letter so alphanumeric NTNs (e.g. "A596791") are captured, not just 7 digits.
  const labelled = text.match(/(?:ntn|n\.?t\.?n)\s*[:.]?\s*([A-Z]?\d{6,7}-?\d?)/i)
    || text.match(/(?:reference\s*no\.?)\s*[:.]?\s*(\d{7}-?\d?)/i);
  if (labelled) return labelled[1];
  const m = text.match(/\b[A-Z]\d{6}\b/) || text.match(NTN_RE);
  return m ? m[0] : null;
}

/** Collect every CNIC seen across a document set (for director/partner rosters). */
export function collectCnics(ocr) {
  const out = [];
  for (const pg of ocr.pages || []) {
    for (const line of pg.lines || []) {
      const m = (line.text || '').match(CNIC_RE);
      if (m) m.forEach((c) => out.push({ cnic: digits(c), confidence: pct(line.confidence) }));
    }
  }
  return out;
}

// ── CNIC PACKAGE ─────────────────────────────────────────────────────────────
// One uploaded file holds the front+back CNICs of the UBO and every declared
// director/partner. Analyze the whole package: detect every CNIC per page,
// classify each one (ubo/director/partner) by matching the DECLARED rosters,
// extract the UBO's identity fields from the UBO's own pages, extract a name per
// director/partner page, and report who is missing / duplicated / unreadable.
// Fail-safe: a page we can't read never accuses anyone — it downgrades a
// "missing person" from reject to manual review.

// All identity fields extracted from ONE person's CNIC (front+back). Used both by
// the CNIC-package analyzer (for the matched UBO) and the standalone OCR test tool,
// so the test reflects exactly what production extracts.
// Note the deliberate date_of_birth slot: giving the model a bucket for the DOB
// stops it mis-filing the DOB as the issue date (the three dates sit close
// together on the card). We extract it but do NOT store it (no column).
const CNIC_FIELD_SPEC = [
  { key: 'name', desc: 'the card holder\'s OWN full name — the value printed after the "Name" label ONLY. This is NOT the "Father Name"/"Husband Name" value. If no Name value is clearly present, return null.' },
  { key: 'father_name', desc: 'the value after the "Father Name" label; if the card shows "Husband Name" instead (no father name), use that husband name.' },
  { key: 'gender', desc: 'the gender value (Male or Female) shown next to the "Gender" label — ONLY if an M or F value is clearly present. If no gender value is visible (just the label, or nothing), return null. Do NOT guess.' },
  { key: 'date_of_birth', desc: 'the value labelled "Date of Birth" (dd.mm.yyyy)' },
  { key: 'issue_date', desc: 'ONLY the value labelled "Date of Issue" (dd.mm.yyyy). NOT the Date of Birth.' },
  { key: 'expiry_date', desc: 'ONLY the value labelled "Date of Expiry" (dd.mm.yyyy) or the word "Lifetime". NOT the Date of Birth or Date of Issue.' },
  { key: 'residential_address', desc: 'present / current residential address if shown in English, else null' },
  { key: 'place_of_stay', desc: 'the "Country of Stay" value printed on the card (usually Pakistan), else null' },
];

// Same person-name ignoring word order / punctuation / case ("Ali Haji" == "Haji Ali").
function sameNameTokens(a, b) {
  const norm = (s) => String(s).toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
  const na = norm(a); const nb = norm(b);
  return na.length > 0 && na === nb;
}

// RapidOCR sometimes concatenates words ("MuhammadAdeelNoorani"). Re-insert spaces
// at lowercase→uppercase boundaries so names match and store cleanly.
function splitConcatenatedName(s) {
  if (!s) return s;
  return String(s)
    .replace(/([a-zà-ɏ])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract every identity field from the OCR of a SINGLE CNIC (front and/or back).
 * CNIC number is regex (fixed shape); the soft fields go to the local LLM.
 * Returns a flat object with null for anything not found + the mean OCR confidence.
 * Writes NOTHING — pure extraction, safe to run in a test harness.
 */
export async function extractCnicFields(ocr) {
  const text = ocr.full_text
    || (ocr.pages || []).flatMap((p) => (p.lines || []).map((l) => l.text)).join('\n');
  const confs = (ocr.pages || []).flatMap((p) => (p.lines || []).map((l) => l.confidence)).filter((c) => c != null);
  const confidence = confs.length ? pct(confs.reduce((a, b) => a + b, 0) / confs.length) : null;

  const out = {
    cnic: null, name: null, father_name: null, gender: null, date_of_birth: null,
    issue_date: null, expiry_date: null, residential_address: null,
    place_of_stay: null, confidence,
  };
  if (!text.trim()) return out;

  const m = text.match(CNIC_RE);
  if (m) out.cnic = formatCnic(m[0]);

  const extracted = await OllamaService.extractFields(text, CNIC_FIELD_SPEC);
  for (const { key } of CNIC_FIELD_SPEC) {
    let v = extracted?.[key];
    if (v == null) continue;
    v = String(v).trim();
    if (!v || ['null', 'n/a'].includes(v.toLowerCase())) continue;
    out[key] = v;
  }
  out.name = splitConcatenatedName(out.name);
  out.father_name = splitConcatenatedName(out.father_name);
  // Gender is encoded in the CNIC number: the final digit is ODD for male, EVEN
  // for female. This is far more reliable than OCR-reading the small M/F field, so
  // derive it from the number whenever we have one.
  if (out.cnic) {
    const last = digits(out.cnic).slice(-1);
    if (last) out.gender = (parseInt(last, 10) % 2 === 1) ? 'male' : 'female';
  }
  // A person's name can't equal their father's name — that means the model grabbed
  // the "Father Name" as the name (happens when the card's Name value wasn't read,
  // e.g. some Pakistan Origin Cards). Compare as an unordered token set ("Ali Haji"
  // == "Haji Ali") and null the name rather than corrupt the declared value.
  if (out.name && out.father_name && sameNameTokens(out.name, out.father_name)) {
    out.name = null;
  }
  // Issue/expiry integrity. The OCR often lists "Date of Issue" and "Date of
  // Expiry" out of order, so the model swaps them — which would falsely flag a
  // valid CNIC as expired (or vice-versa). A CNIC always expires AFTER it's
  // issued, so if expiry < issue, swap them back.
  const di = parseDateObj(out.issue_date);
  const de = parseDateObj(out.expiry_date);
  if (di && de && de < di) {
    const t = out.issue_date; out.issue_date = out.expiry_date; out.expiry_date = t;
  }
  // A card can't be issued and expire on the same day — that means the model
  // copied the issue date into expiry (happens on "Lifetime" cards, which have no
  // expiry date). Drop the bogus expiry.
  if (out.issue_date && out.expiry_date && out.issue_date === out.expiry_date) {
    out.expiry_date = null;
  }
  return out;
}

/**
 * @param {object} ocr        OCR result for the cnic_package document
 * @param {object} declared   { ubo, directors, partners } rows as declared on the form
 * @returns {{ people, missing, unknown, duplicates, unreadableCount, meanConfidence, rows, nameChecks }}
 */
export async function analyzeCnicPackage(ocr, { ubo = null, directors = [], partners = [] }) {
  // Per-page view: text, mean OCR confidence, CNICs present.
  const pages = (ocr.pages || []).map((p, i) => {
    const lines = p.lines || [];
    const text = lines.map((l) => l.text).join('\n');
    const confs = lines.map((l) => l.confidence).filter((c) => c != null);
    const meanConf = confs.length ? pct(confs.reduce((a, b) => a + b, 0) / confs.length) : 0;
    const cnics = [...new Set((text.match(CNIC_RE) || []).map(digits))];
    return { page: i + 1, text, meanConf, cnics };
  });

  // Declared roster, one raw entry per (role, person). The SAME human can be
  // declared under several roles (a UBO is very often also a director or partner) —
  // those raw entries share a CNIC.
  const rawDeclared = [
    ...(ubo ? [{ role: 'ubo', name: ubo.name || 'UBO', cnic: digits(ubo.cnic || '') }] : []),
    ...directors.map((d) => ({ role: 'director', name: d.director_name || 'Director', cnic: digits(d.director_cnic || '') })),
    ...partners.map((p) => ({ role: 'partner', name: p.partner_name || 'Partner', cnic: digits(p.partner_cnic || '') })),
  ];
  // Collapse people who share a CNIC into ONE person carrying ALL their roles. This
  // is the fix for overlapping roles: a UBO who is also a partner is a single
  // individual, not two people — so it is never reported as a "missing" partner
  // merely because the same CNIC was already matched as the UBO. Entries with no
  // CNIC can't be de-duplicated and stay separate. Primary `role` = first seen
  // (UBO wins, since it is listed first).
  // Duplicate-person detection (Phase 3, Task 4): CNIC is the primary identity key;
  // when a person has no CNIC we fall back to a fuzzy NAME match so the same
  // individual isn't duplicated merely because of role or spelling differences. A
  // new person is only created when neither the CNIC nor the name matches anyone
  // already seen.
  const declaredPeople = [];
  const byCnic = new Map();
  const GENERIC = new Set(['UBO', 'Director', 'Partner']);
  for (const d of rawDeclared) {
    let existing = d.cnic ? byCnic.get(d.cnic) : null;
    if (!existing && !d.cnic && !GENERIC.has(d.name)) {
      existing = declaredPeople.find((p) => !GENERIC.has(p.name)
        && namesMatch(p.name, d.name, config.thresholds.nameMatch));
    }
    if (existing) {
      if (!existing.roles.includes(d.role)) existing.roles.push(d.role);
      if (GENERIC.has(existing.name) && !GENERIC.has(d.name)) existing.name = d.name; // prefer a real name
      if (!existing.cnic && d.cnic) { existing.cnic = d.cnic; byCnic.set(d.cnic, existing); }
    } else {
      const person = { role: d.role, roles: [d.role], name: d.name, cnic: d.cnic };
      declaredPeople.push(person);
      if (d.cnic) byCnic.set(d.cnic, person);
    }
  }
  logger.info(
    { declared: declaredPeople.map((p) => ({ name: p.name, cnic: p.cnic, roles: p.roles })) },
    `[cnic-package] declared people after role-merge: ${declaredPeople.length} (from ${rawDeclared.length} role rows)`);

  // Detected CNIC -> pages it appears on (front+back of one card = up to 2 pages).
  const detected = new Map();
  for (const pg of pages) {
    for (const c of pg.cnics) {
      if (!detected.has(c)) detected.set(c, []);
      detected.get(c).push(pg.page);
    }
  }

  const fmtCnic = (c) => `${c.slice(0, 5)}-${c.slice(5, 12)}-${c.slice(12)}`;
  const pageText = (nums) => nums.map((n) => pages[n - 1]?.text || '').join('\n');
  const pageConf = (nums) => {
    const cs = nums.map((n) => pages[n - 1]?.meanConf ?? 0);
    return cs.length ? Math.round((cs.reduce((a, b) => a + b, 0) / cs.length) * 100) / 100 : 0;
  };

  // ── MATCH DECLARED PEOPLE TO UPLOADED CARDS, BY IDENTITY ──────────────────
  // This used to be a single exact-digits lookup (`detected.has(person.cnic)`),
  // which meant ONE mistyped or misread digit filed a person as "missing" even
  // though their card was sitting in the package and OCR had read their name off
  // it perfectly. That is what rejected Azure for a director whose CNIC was
  // plainly there. Matching is now on IDENTITY, never on upload order:
  //
  //   Pass 1  exact CNIC digits            → certain (confidence 100)
  //   Pass 2  the NAME printed on the card → for whoever is left over
  //
  // Pass 2 only runs when something is actually unmatched, so the happy path costs
  // exactly what it did before (no extra model calls).
  const people = [];    // found, with role + pages + why we think it is them
  const missing = [];
  const matchedCards = new Set();

  const unresolved = [];
  for (const person of declaredPeople) {
    if (person.cnic && detected.has(person.cnic)) {
      matchedCards.add(person.cnic);
      people.push({
        ...person,
        card_cnic: person.cnic,
        pages: detected.get(person.cnic),
        matched_by: 'cnic_exact',
        match_confidence: 100,
        match_reason: `CNIC ${fmtCnic(person.cnic)} was read from the uploaded card.`,
      });
    } else {
      unresolved.push(person);
    }
  }

  // Pass 2 — identity match. Every card nobody claimed is read for its name, then
  // each leftover person is paired with the best-scoring card. Scoring is greedy
  // over all candidate pairs so one card can never be handed to two people, and a
  // pair is only ever a CANDIDATE if namesMatch() says so — the score just ranks
  // the candidates. That gate is what keeps this from inventing matches.
  const freeCards = [...detected.entries()]
    .filter(([c]) => !matchedCards.has(c))
    .map(([cnic, pgs]) => ({ cnic, pages: pgs }));

  if (unresolved.length && freeCards.length) {
    for (const card of freeCards) {
      card.identity = await extractCnicFields({ full_text: pageText(card.pages) });
    }
    const candidates = [];
    for (const person of unresolved) {
      if (GENERIC.has(person.name)) continue;      // "Director" with no real name — nothing to match on
      for (const card of freeCards) {
        const cardName = card.identity?.name;
        if (!cardName) continue;
        if (!namesMatch(person.name, cardName, config.thresholds.nameMatch)) continue;
        candidates.push({
          person, card,
          score: similarity(normalizePersonName(person.name), normalizePersonName(cardName)),
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const takenPerson = new Set(); const takenCard = new Set();
    for (const c of candidates) {
      if (takenPerson.has(c.person) || takenCard.has(c.card)) continue;
      takenPerson.add(c.person); takenCard.add(c.card);
      matchedCards.add(c.card.cnic);
      const declaredFmt = c.person.cnic ? fmtCnic(c.person.cnic) : '(none provided)';
      people.push({
        ...c.person,
        card_cnic: c.card.cnic,
        pages: c.card.pages,
        identity: c.card.identity,
        matched_by: 'name',
        match_confidence: Math.round(c.score * 100),
        match_reason: `Declared CNIC ${declaredFmt} matched no card, but the card reading `
          + `${fmtCnic(c.card.cnic)} is printed with the name "${c.card.identity.name}", which matches `
          + `the declared "${c.person.name}". Identified by name; the declared number looks mistyped.`,
      });
    }
    for (const person of unresolved) if (!takenPerson.has(person)) missing.push(person);
  } else {
    missing.push(...unresolved);
  }

  // A card is only "unknown" if NOBODY claimed it — by number or by name.
  const unknown = [...detected.keys()].filter((c) => !matchedCards.has(c));
  logger.info(
    { detected_cnics: [...detected.keys()], matched: people.map((p) => ({ name: p.name, cnic: p.cnic, roles: p.roles })), missing: missing.map((p) => ({ name: p.name, cnic: p.cnic, roles: p.roles })), unknown_in_package: unknown },
    `[cnic-package] detected ${detected.size} CNIC(s) in identity package; matched ${people.length}, missing ${missing.length}, unknown ${unknown.length}`);

  // Duplicates: the SAME card appearing on 3+ pages (front+back = 2 is normal; more
  // means the same card was uploaded again). We intentionally do NOT flag a CNIC
  // shared across roles — that is a person holding multiple roles (UBO + partner),
  // which is legitimate and handled by the role-merge above.
  const duplicates = [...detected.entries()].filter(([, pgs]) => pgs.length > 2).map(([c]) => c);

  // Unreadable pages: no CNIC found and (low OCR confidence or barely any text).
  // Their existence means a "missing" person may simply be on a page we couldn't
  // read → manual review instead of reject (decided by the caller).
  const unreadableCount = pages.filter(
    (p) => p.cnics.length === 0 && (p.meanConf < 60 || p.text.trim().length < 30)).length;

  const confs = pages.map((p) => p.meanConf).filter((c) => c > 0);
  const meanConfidence = confs.length ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 100) / 100 : null;

  // Evidence rows for ocr_results + field extraction.
  const rows = [];
  const nameChecks = [];
  let uboOcr = null;     // full OCR'd identity of the matched UBO → merchant_ubo
  // Pages shared by several people (one photo of many cards) make per-person LLM
  // name extraction unreliable — skip name extraction there; CNIC match stands.
  const pageOwners = {};
  people.forEach((p) => p.pages.forEach((n) => { pageOwners[n] = (pageOwners[n] || 0) + 1; }));
  const hasOwnPages = (p) => p.pages.every((n) => pageOwners[n] === 1);

  for (const person of people) {
    const conf = pageConf(person.pages);
    // The evidence row carries what the CARD actually says, which is not always the
    // declared number — that difference is the whole point of a name match.
    rows.push({
      field_name: `${person.role}_cnic`, ocr_value: fmtCnic(person.card_cnic),
      confidence: conf, page_number: person.pages[0], bounding_box: null, document_name: null,
    });

    if (person.roles.includes('ubo')) {
      // Full identity extraction from the UBO's own pages → merchant_ubo. (This
      // person may ALSO be a partner/director — that's fine, they're one human.)
      // Reuse the identity pass 2 already read, so a name match costs no second call.
      const f = person.identity || await extractCnicFields({ full_text: pageText(person.pages) });
      f.cnic = fmtCnic(person.cnic);   // keep the DECLARED number as the identifier
      f.matched_cnic = person.card_cnic; // digits of the card that matched (for gender)
      f.confidence = conf;
      // Identity is only "confirmed" when the NUMBER matched. A name match is strong
      // enough to say the card is present, but not to overwrite the declared identity
      // — VerificationService reads matched_by to decide exactly that.
      if (person.matched_by !== 'cnic_exact') f.matched_by = person.matched_by;
      uboOcr = f;
      // Evidence rows. field_name uses the keys VerificationService maps into
      // merchant_ubo columns (name → ubo_name; the rest are 1:1). 'cnic' also
      // feeds the declared-vs-card compare.
      const push = (fn, v) => rows.push({ field_name: fn, ocr_value: v, confidence: conf,
        page_number: person.pages[0], bounding_box: null, document_name: null });
      push('cnic', f.cnic);
      if (f.name) { push('ubo_name', f.name); checkName(person, f.name, nameChecks); }
      for (const k of ['father_name', 'gender', 'issue_date', 'expiry_date', 'residential_address', 'place_of_stay']) {
        if (f[k]) push(k, f[k]);
      }
    } else if (hasOwnPages(person)) {
      // Directors/partners: name + CNIC number.
      const extracted = await OllamaService.extractFields(
        pageText(person.pages), [{ key: 'name', desc: 'full name of the person on the identity card' }]);
      const val = extracted?.name && splitConcatenatedName(String(extracted.name).trim());
      if (val && !['null', 'n/a'].includes(val.toLowerCase())) {
        person.extracted_name = val;
        rows.push({ field_name: `${person.role}_name`, ocr_value: val, confidence: conf,
          page_number: person.pages[0], bounding_box: null, document_name: null });
        checkName(person, val, nameChecks);
      }
    }
  }

  // Robust UBO fallback. If the declared UBO CNIC didn't exactly match a card
  // (OCR digit error, a merchant typo, or placeholder test data), we STILL read
  // the UBO's details from the CNIC so merchant_ubo gets populated. We identify
  // the UBO card by (a) matching the declared UBO name, or (b) it being the only
  // card present (the sole-proprietor case). We keep the form's CNIC number — we
  // do NOT overwrite the key identifier with an unmatched (possibly misread) read.
  if (ubo && !uboOcr) {
    const declaredName = ubo.name || '';
    const candidates = [...detected.entries()].map(([c, pgs]) => ({ cnic: c, pages: pgs }));
    let chosen = null;
    if (candidates.length === 1) {
      chosen = candidates[0];
    } else if (declaredName) {
      for (const cand of candidates) {
        const f = await extractCnicFields({ full_text: pageText(cand.pages) });
        if (f.name && namesMatch(declaredName, f.name, config.thresholds.nameMatch)) { chosen = { ...cand, pre: f }; break; }
      }
    }
    if (chosen) {
      const conf = pageConf(chosen.pages);
      const f = chosen.pre || await extractCnicFields({ full_text: pageText(chosen.pages) });
      f.matched_cnic = chosen.cnic;   // the card that matched — used to DERIVE gender
      f.cnic = null;          // keep the form-provided CNIC; don't overwrite with an unmatched read
      f.confidence = conf;
      f.matched_by = candidates.length === 1 ? 'single_card' : 'name';
      uboOcr = f;
      logger.info(
        { matched_by: f.matched_by, matched_cnic: f.matched_cnic, name: f.name, gender: f.gender, place_of_stay: f.place_of_stay, has_address: Boolean(f.residential_address) },
        `[cnic-package] UBO populated via fallback (${f.matched_by}); keeping form CNIC`);
      const push = (fn, v) => rows.push({ field_name: fn, ocr_value: v, confidence: conf, page_number: chosen.pages[0], bounding_box: null, document_name: null });
      if (f.name) push('ubo_name', f.name);
      for (const k of ['father_name', 'gender', 'issue_date', 'expiry_date', 'residential_address', 'place_of_stay']) if (f[k]) push(k, f[k]);
    } else {
      logger.info({ declaredName, candidates: candidates.length },
        '[cnic-package] UBO could not be matched to any detected card — merchant_ubo stays as declared');
    }
  }

  const detectedCnics = [...detected.keys()];
  return { people, missing, unknown, duplicates, unreadableCount, meanConfidence, rows, nameChecks, uboOcr, detectedCnics };
}

// Cross-check an OCR-extracted name against the declared person (fuzzy — OCR text
// is noisy, so a mismatch flags review rather than rejecting).
function checkName(person, extractedName, nameChecks) {
  const ok = namesMatch(person.name, extractedName, config.thresholds.nameMatch);
  nameChecks.push({
    check: `package:name:${person.role}:${person.cnic}`, ok,
    declared: person.name, ocr: extractedName,
  });
}

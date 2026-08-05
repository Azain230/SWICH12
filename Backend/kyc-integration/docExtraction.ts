/**
 * Wrapper-layer document extraction for the documents the vendored kyc-engine does not
 * read: Memorandum of Association (MOA), Articles of Association (AOA), a combined
 * MOA+AOA PDF, and the Letter / Certificate of Incorporation.
 *
 * The engine (kyc-engine/) is left UNTOUCHED. This module runs alongside it from
 * verificationService and emits field rows in the SAME shape the engine produces
 * ({ field_name, ocr_value, confidence, extraction_method }), so they flow through the
 * existing merge → validation → DB-mapping path with no engine change.
 *
 * Phases: 3 (document-specific extraction), 4 (combined MOA+AOA — one OCR/extract),
 * 5 (Letter of Incorporation verification incl. natural-language date normalisation).
 */

import { config } from './config.js';

export type ExtractedRow = {
  field_name: string;
  ocr_value: string | null;
  confidence: number;          // 0..1
  extraction_method: string;
};

// ── Natural-language date normalisation (Phase 5) ────────────────────────────
// Incorporation certificates phrase the date in words, e.g.
//   "Given at Islamabad this Nineteenth day of May, Two Thousand and Twenty Three"
// We normalise to ISO YYYY-MM-DD so it can be compared to the merchant-entered date.

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

// Day ordinals 1..31 as words (spaces or hyphens between tens and ones both accepted).
const ORDINAL_ONES: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
  eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16,
  seventeenth: 17, eighteenth: 18, nineteenth: 19,
};
const ORDINAL_TENS: Record<string, number> = { twentieth: 20, thirtieth: 30 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30 };
const CARD_ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
};
const CARD_TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

/** Parse an ordinal day phrase ("nineteenth", "twenty first", "thirty-first") → 1..31. */
function ordinalDay(phrase: string): number | null {
  const t = phrase.toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
  if (ORDINAL_ONES[t] != null) return ORDINAL_ONES[t];
  if (ORDINAL_TENS[t] != null) return ORDINAL_TENS[t];
  const parts = t.split(' ');
  if (parts.length === 2 && TENS[parts[0]] != null && ORDINAL_ONES[parts[1]] != null) {
    const d = TENS[parts[0]] + ORDINAL_ONES[parts[1]];
    return d <= 31 ? d : null;
  }
  return null;
}

/** Parse a year phrase in words: "two thousand and twenty three" → 2023; "nineteen ninety five" → 1995. */
function yearFromWords(phrase: string): number | null {
  const words = phrase.toLowerCase().replace(/-/g, ' ').replace(/,/g, ' ')
    .split(/\s+/).filter((w) => w && w !== 'and');
  if (!words.length) return null;
  // "two thousand [and] twenty three"
  const ti = words.indexOf('thousand');
  if (ti !== -1) {
    const mult = ti > 0 && CARD_ONES[words[ti - 1]] != null ? CARD_ONES[words[ti - 1]] : 1;
    let year = mult * 1000;
    year += sumUnder100(words.slice(ti + 1));
    return year >= 1900 && year <= 2100 ? year : null;
  }
  // "nineteen ninety five" (hundreds form): first word 13..20 acts as the century.
  if (CARD_ONES[words[0]] != null && CARD_ONES[words[0]] >= 13) {
    const year = CARD_ONES[words[0]] * 100 + sumUnder100(words.slice(1));
    return year >= 1900 && year <= 2100 ? year : null;
  }
  return null;
}

/** Sum a run of number-words below 100: ["twenty","three"] → 23. */
function sumUnder100(words: string[]): number {
  let n = 0;
  for (const w of words) {
    if (CARD_TENS[w] != null) n += CARD_TENS[w];
    else if (CARD_ONES[w] != null) n += CARD_ONES[w];
  }
  return n;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Normalise a raw incorporation date (words or standard formats) to ISO YYYY-MM-DD.
 * Returns null if it cannot be understood (never guesses).
 */
export function normalizeIncorporationDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();

  // Words: "…<optional tens> <ordinal> day of <Month>[,] <year words>".
  // Capture only the ONE (or two: "twenty first") ordinal words immediately before
  // "day of" — not the whole sentence prefix ("Given at Islamabad this …").
  const wordy = /\b(?:([a-z]+)\s+)?([a-z]+)\s+day\s+of\s+([a-z]+)[,\s]+([a-z][a-z\s-]{2,50})/i.exec(s);
  if (wordy) {
    const tensW = (wordy[1] || '').toLowerCase();
    const onesW = wordy[2].toLowerCase();
    const day = (TENS[tensW] != null && ORDINAL_ONES[onesW] != null)
      ? TENS[tensW] + ORDINAL_ONES[onesW]
      : ordinalDay(onesW);
    const month = MONTHS[wordy[3].toLowerCase()];
    const year = yearFromWords(wordy[4]);
    if (day && month && year && day <= 31) return `${year}-${pad(month)}-${pad(day)}`;
  }

  // "19 May 2023" / "19th May, 2023"
  const dmy = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)[,\s]+(\d{4})\b/i.exec(s);
  if (dmy && MONTHS[dmy[2].toLowerCase()]) {
    return `${dmy[3]}-${pad(MONTHS[dmy[2].toLowerCase()])}-${pad(Number(dmy[1]))}`;
  }

  // ISO 2023-05-19
  const iso = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(s);
  if (iso) return `${iso[1]}-${pad(Number(iso[2]))}-${pad(Number(iso[3]))}`;

  // Numeric DD/MM/YYYY or DD-MM-YYYY (Pakistani day-first convention)
  const num = /\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})\b/.exec(s);
  if (num) {
    const d = Number(num[1]), m = Number(num[2]);
    if (d >= 1 && d <= 31 && m >= 1 && m <= 12) return `${num[3]}-${pad(m)}-${pad(d)}`;
  }
  return null;
}

/** True when two normalised dates refer to the same calendar day. */
export function datesEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeIncorporationDate(a), nb = normalizeIncorporationDate(b);
  return !!na && !!nb && na === nb;
}

// ── Combined MOA + AOA detection (Phase 4) ───────────────────────────────────
// Many merchants upload one PDF containing both. Detect it from the OCR text so the
// single extraction can populate BOTH the MOA and AOA records (no duplicate OCR/extract).
export function detectCombinedMoaAoa(ocrText: string): { hasMoa: boolean; hasAoa: boolean; combined: boolean } {
  const t = String(ocrText || '').toLowerCase();
  const hasMoa = /memorandum\s+of\s+association/.test(t);
  const hasAoa = /articles\s+of\s+association/.test(t);
  return { hasMoa, hasAoa, combined: hasMoa && hasAoa };
}

// ── Document-specific extraction prompts (Phase 3) ───────────────────────────
// One prompt per document TYPE so the model knows exactly what to pull. Structured as a
// field list; the model returns strict JSON. Only fields genuinely present are filled.
type FieldSpec = { key: string; desc: string };

const MOA_FIELDS: FieldSpec[] = [
  { key: 'company_name', desc: 'the full registered company name as printed in the memorandum' },
  { key: 'registration_number', desc: 'the SECP Registration Number / CUIN / Incorporation Number if printed; else null' },
  { key: 'registered_office_address', desc: 'the registered office / situation clause address' },
  { key: 'principal_objects', desc: 'a short summary of the principal line of business / objects of the company' },
  { key: 'authorized_capital', desc: 'the authorised share capital amount if stated (e.g. "Rs. 1,000,000"); else null' },
  { key: 'subscribers', desc: 'the names of the subscribers / directors to the memorandum, comma-separated; else null' },
  { key: 'subscriber_cnics', desc: 'the CNIC numbers of those subscribers/directors in the SAME ORDER as the names (format xxxxx-xxxxxxx-x), comma-separated; else null' },
];
const AOA_FIELDS: FieldSpec[] = [
  { key: 'company_name', desc: 'the full registered company name as printed in the articles' },
  { key: 'registration_number', desc: 'the SECP Registration Number / CUIN if printed; else null' },
  { key: 'directors', desc: 'the names of the first / named directors (or partners), comma-separated; else null' },
  { key: 'director_cnics', desc: 'the CNIC numbers of those directors/partners in the SAME ORDER as the names (format xxxxx-xxxxxxx-x), comma-separated; else null' },
  { key: 'company_secretary', desc: 'the company secretary name if named; else null' },
  { key: 'share_capital', desc: 'the share capital / division of shares if stated; else null' },
];
// NOTE: MOA/AOA never carry the incorporation DATE or PLACE — those come only from the
// certificate/letter of incorporation, so they are deliberately NOT extracted here.
const INCORP_FIELDS: FieldSpec[] = [
  { key: 'company_name', desc: 'the full company name the certificate is issued to' },
  { key: 'registration_number', desc: 'the Registration Number / CUIN / Incorporation Number printed after that label. The NUMBER only — not a bill/NTN/CNIC number' },
  { key: 'place_of_incorporation', desc: 'the city/place of incorporation (e.g. Islamabad, Karachi, Lahore)' },
  { key: 'date_of_incorporation_raw', desc: 'the incorporation date EXACTLY as printed, even if written in words (e.g. "Nineteenth day of May, Two Thousand and Twenty Three")' },
];
// Form 29 (SECP) — "Particulars of Directors, Chief Executive, Secretary, etc."
const FORM_29_FIELDS: FieldSpec[] = [
  { key: 'company_name', desc: 'the company name printed on the form' },
  { key: 'registration_number', desc: 'the SECP Registration Number / CUIN if printed; else null' },
  { key: 'directors', desc: 'the names of ALL directors / officers listed, comma-separated' },
  { key: 'chief_executive', desc: 'the name of the Chief Executive / CEO if listed; else null' },
  { key: 'company_secretary', desc: 'the name of the Company Secretary if listed; else null' },
  { key: 'officer_cnics', desc: 'the CNIC numbers of the listed officers (xxxxx-xxxxxxx-x), comma-separated; else null' },
];
// Form A (SECP) — "Annual Return" (companies with share capital): members + capital.
const FORM_A_FIELDS: FieldSpec[] = [
  { key: 'company_name', desc: 'the company name printed on the return' },
  { key: 'registration_number', desc: 'the SECP Registration Number / CUIN if printed; else null' },
  { key: 'registered_office_address', desc: 'the registered office address stated on the return; else null' },
  { key: 'authorized_capital', desc: 'the authorised / paid-up share capital amount if stated; else null' },
  { key: 'members', desc: 'the names of the members / shareholders listed, comma-separated; else null' },
  { key: 'directors', desc: 'the names of directors listed if present, comma-separated; else null' },
];

const FIELDS_FOR_TYPE: Record<string, FieldSpec[]> = {
  moa: MOA_FIELDS,
  aoa: AOA_FIELDS,
  certificate_of_incorporation: INCORP_FIELDS,
  letter_of_incorporation: INCORP_FIELDS,
  form_29: FORM_29_FIELDS,
  form_a: FORM_A_FIELDS,
};

/** Document types the vendored engine does NOT extract — handled here in the wrapper. */
export const COMPANY_DOC_TYPES = new Set(['moa', 'aoa', 'certificate_of_incorporation', 'letter_of_incorporation', 'form_29', 'form_a']);

/** Field set for a doc. A combined MOA+AOA file gets the UNION so one extraction covers both. */
function specsFor(docType: string, combined: boolean): FieldSpec[] {
  if (combined && (docType === 'moa' || docType === 'aoa')) {
    const seen = new Set<string>(); const out: FieldSpec[] = [];
    for (const f of [...MOA_FIELDS, ...AOA_FIELDS]) if (!seen.has(f.key)) { seen.add(f.key); out.push(f); }
    return out;
  }
  return FIELDS_FOR_TYPE[docType] || [];
}

const SYSTEM_PROMPT =
  'You read Pakistani company registration documents (SECP). Extract ONLY the requested '
  + 'fields from the provided document text. Never invent values. Never return a label as a '
  + 'value. Copy names, numbers, and dates exactly as printed. If a field is not clearly '
  + 'present, return null for it. Respond with ONLY a JSON object with exactly the requested keys.';

function buildPrompt(specs: FieldSpec[], text: string): string {
  const lines = specs.map((f) => `- "${f.key}": ${f.desc}`).join('\n');
  // Keep the doc text within the model's default context window (~4096 tokens): 16000
  // chars overflowed it → the prompt truncated → the model returned an empty {}. 8000
  // chars (~2.5k tokens) leaves room for the field list and reliably fits; the identifying
  // fields (company name, directors/subscribers, reg no) sit on the first pages anyway.
  const body = String(text || '').slice(0, 8000);
  return `${SYSTEM_PROMPT}\n\nFields to extract:\n${lines}\n\nReturn ONLY a JSON object with exactly these keys: `
    + `${specs.map((f) => `"${f.key}"`).join(', ')}. Use null for anything not clearly present.\n\n`
    + `DOCUMENT TEXT (OCR):\n${body}`;
}

/**
 * Call the Ollama model with a strict-JSON extraction prompt. Never throws.
 * Retries on transient failures (timeout / dropped call) AND on a spurious EMPTY object.
 * A reasoning model (qwen3, even with /no_think) intermittently returns `{}` with all
 * fields null for a document it can actually read, so an all-empty result is retried a
 * few times; a result with any real value is returned immediately. Never throws.
 */
async function ollamaJson(prompt: string, attempts = 3): Promise<Record<string, any> | null> {
  const perCallMs = Math.min(config.ollama.timeoutMs, 90_000);
  let lastParsed: Record<string, any> | null = null;
  console.log(`[extraction] Calling Ollama (${config.ollama.url}, model: ${config.ollama.model})`);
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${config.ollama.url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: config.ollama.model, prompt, stream: false, format: 'json',
          keep_alive: '30m', options: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(perCallMs),
      });
      if (res.ok) {
        const data: any = await res.json();
        const parsed = JSON.parse(data.response);
        if (parsed && typeof parsed === 'object') {
          lastParsed = parsed;
          const hasValue = Object.values(parsed).some((v) => v != null && String(v).trim() !== '');
          if (hasValue) {
            console.log(`[extraction] ✓ Got fields on attempt ${i + 1}`);
            return parsed;
          }
          console.log(`[extraction] Empty response, retrying (${i + 1}/${attempts})`);
        }
      } else {
        console.log(`[extraction] HTTP ${res.status} on attempt ${i + 1}`);
      }
    } catch (e) {
      console.log(`[extraction] Error attempt ${i + 1}: ${e}`);
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(`[extraction] Exhausted retries, returning: ${JSON.stringify(lastParsed)}`);
  return lastParsed;
}

/**
 * Extract fields from an MOA / AOA / (Letter/Certificate of) Incorporation document.
 * Returns engine-shaped rows. `date_of_incorporation` is emitted normalised to ISO, and
 * `company_name` / `registration_number` / `place_of_incorporation` reuse the SAME field
 * names the engine uses so they merge and validate through the existing path.
 */
export async function extractCompanyDoc(ocrText: string, docType: string, combined = false): Promise<ExtractedRow[]> {
  const specs = specsFor(docType, combined);
  if (!specs.length) return [];
  const out = await ollamaJson(buildPrompt(specs, ocrText));
  if (!out) return [];

  const rows: ExtractedRow[] = [];
  const push = (field: string, value: any) => {
    const v = value == null ? null : String(value).trim();
    if (v) rows.push({ field_name: field, ocr_value: v, confidence: 0.75, extraction_method: `llm:${docType}` });
  };

  for (const spec of specs) {
    if (spec.key === 'date_of_incorporation_raw') {
      const iso = normalizeIncorporationDate(out[spec.key]);
      if (iso) rows.push({ field_name: 'date_of_incorporation', ocr_value: iso, confidence: 0.75, extraction_method: `llm:${docType}:date-norm` });
    } else {
      push(spec.key, out[spec.key]);
    }
  }
  return rows;
}

// ── UBO ↔ director/partner cross-check (MOA/AOA) ─────────────────────────────
// A UBO is frequently one of the directors/partners/subscribers, so merchants often do
// NOT repeat the UBO separately. Treat "UBO matches a director/partner" as VALID — not a
// missing-UBO discrepancy. These helpers pull the roster from extracted MOA/AOA rows and
// test the declared UBO against it (by CNIC first, then name).
const _digits = (v: any) => String(v ?? '').replace(/\D/g, '');
const _normName = (v: any) => String(v ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
const _splitList = (v: string | null | undefined) => String(v ?? '').split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);

/** Collect director/partner/subscriber names + CNICs from extracted MOA/AOA rows. */
export function directorsFromRows(rows: ExtractedRow[]): { names: string[]; cnics: string[] } {
  const names: string[] = [], cnics: string[] = [];
  for (const r of rows) {
    if (r.field_name === 'directors' || r.field_name === 'subscribers') names.push(..._splitList(r.ocr_value));
    if (r.field_name === 'director_cnics' || r.field_name === 'subscriber_cnics') {
      cnics.push(..._splitList(r.ocr_value).map(_digits).filter((c) => c.length >= 12));
    }
  }
  return { names, cnics };
}

/**
 * Is the declared UBO among the MOA/AOA directors/partners? Matches on CNIC (digits) first,
 * then on name (exact / substring both ways). A match is the EXPECTED, valid case.
 */
export function uboAmongDirectors(
  ubo: { name?: string | null; cnic?: string | null },
  dir: { names: string[]; cnics: string[] },
): { matched: boolean; how: 'cnic' | 'name' | '' } {
  const uc = _digits(ubo.cnic);
  if (uc && uc.length >= 12 && dir.cnics.some((c) => c === uc)) return { matched: true, how: 'cnic' };
  const un = _normName(ubo.name);
  if (un && dir.names.some((n) => { const nn = _normName(n); return nn && (nn === un || nn.includes(un) || un.includes(nn)); })) {
    return { matched: true, how: 'name' };
  }
  return { matched: false, how: '' };
}

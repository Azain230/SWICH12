// Date normalization — one place for every date format the pipeline sees, so
// comparisons never fail merely because two documents wrote the same day
// differently ("27-06-2023" vs "2023-06-27" vs "27JUN2023"). Consolidates what used
// to be two near-duplicate parsers (VerificationService.parseDate +
// FieldExtractionService.parseCnicDate).

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const pad = (n) => String(n).padStart(2, '0');

/** Two-digit years → 19xx/20xx (CNIC-era heuristic: >30 ⇒ 1900s). */
function fullYear(y) {
  const n = Number(y);
  if (y.length === 4) return n;
  return n > 30 ? 1900 + n : 2000 + n;
}

/**
 * Normalize almost any Pakistani document date to ISO `YYYY-MM-DD`, or null.
 * Handles: YYYY-MM-DD, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YYYY, and DD-MON-YY(YY)
 * ("25JUN91", "27 Jun 2023"). Day/month order is assumed day-first (PK convention).
 */
export function normalizeDate(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;

  // ISO first: YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD
  let m = s.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})$/);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;

  // Day-first numeric: DD-MM-YYYY / DD.MM.YYYY / DD/MM/YYYY
  m = s.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})$/);
  if (m) return `${fullYear(m[3])}-${pad(m[2])}-${pad(m[1])}`;

  // Month-name: 25JUN91, 27 Jun 2023, 27-JUN-2023
  m = s.match(/^(\d{1,2})[\s.\-]*([A-Za-z]{3,4})[\s.\-]*(\d{2,4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return `${fullYear(m[3])}-${pad(mon)}-${pad(m[1])}`;
  }
  return null;
}

/** Parsed Date object (UTC midnight) for ordering comparisons, or null. */
export function parseDateObj(v) {
  const iso = normalizeDate(v);
  return iso ? new Date(`${iso}T00:00:00Z`) : null;
}

/** True if two dates refer to the same calendar day, ignoring format. */
export function datesMatch(a, b) {
  const x = normalizeDate(a);
  const y = normalizeDate(b);
  return Boolean(x) && x === y;
}

/**
 * Dependency-free .xlsx writer for the UBO export.
 *
 * Produces a genuine OOXML spreadsheet (a ZIP of a few XML parts) with NO third-party
 * library — so the admin "Download UBO details" button yields one real Excel file per
 * company, one row per UBO. Strings are written inline (t="inlineStr"), so there is no
 * sharedStrings/styles part to keep in sync. The ZIP uses the STORE method (no
 * compression), which is fully valid and avoids any deflate/CRC-of-compressed subtlety.
 */

type UboLike = Record<string, any>;

// ── XML + value helpers ─────────────────────────────────────────────────────
function xmlEscape(v: any): string {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** ISO timestamp → YYYY-MM-DD; leaves already-short or non-date strings untouched. */
function dateOnly(v: any): string {
  const s = String(v == null ? '' : v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s;
}

/** 0 → "A", 25 → "Z", 26 → "AA" … for cell references. */
function colLetter(idx: number): string {
  let s = '';
  let n = idx;
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return s;
}

// ── minimal STORE-method ZIP with CRC-32 ────────────────────────────────────
function crc32(buf: Buffer): number {
  let crc = ~0;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (~crc) >>> 0;
}

function zipStore(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const DOS_DATE = 0x21; // 1980-01-01, a valid DOS date
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const size = e.data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4);         // version needed
    local.writeUInt16LE(0, 6);          // flags
    local.writeUInt16LE(0, 8);          // compression = store
    local.writeUInt16LE(0, 10);         // mod time
    local.writeUInt16LE(DOS_DATE, 12);  // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);      // compressed size (== size for store)
    local.writeUInt32LE(size, 22);      // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);         // extra length
    localParts.push(local, nameBuf, e.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir header signature
    central.writeUInt16LE(20, 4);         // version made by
    central.writeUInt16LE(20, 6);         // version needed
    central.writeUInt16LE(0, 8);          // flags
    central.writeUInt16LE(0, 10);         // compression
    central.writeUInt16LE(0, 12);         // mod time
    central.writeUInt16LE(DOS_DATE, 14);  // mod date
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);         // extra length
    central.writeUInt16LE(0, 32);         // comment length
    central.writeUInt16LE(0, 34);         // disk number start
    central.writeUInt16LE(0, 36);         // internal attrs
    central.writeUInt32LE(0, 38);         // external attrs
    central.writeUInt32LE(offset, 42);    // local header offset
    centralParts.push(central, nameBuf);

    offset += 30 + nameBuf.length + size;
  }

  const centralStart = offset;
  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4);          // disk number
  eocd.writeUInt16LE(0, 6);          // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);         // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

// ── sheet + workbook assembly ───────────────────────────────────────────────
function sheetXml(headers: string[], rows: string[][]): string {
  const cell = (colIdx: number, rowIdx: number, val: string) =>
    `<c r="${colLetter(colIdx)}${rowIdx}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(val)}</t></is></c>`;
  const rowXml = (cells: string[], rowIdx: number) =>
    `<row r="${rowIdx}">${cells.map((v, c) => cell(c, rowIdx, v)).join('')}</row>`;
  const body = [rowXml(headers, 1), ...rows.map((r, i) => rowXml(r, i + 2))].join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${body}</sheetData></worksheet>`;
}

const HEADERS = [
  '#', 'Name', 'CNIC', 'Father Name', 'Gender', 'Date of Birth', 'Nationality',
  'Email', 'Phone', 'CNIC Issue Date', 'CNIC Expiry Date', 'Residential Address', 'Place of Stay',
];

/** Build a one-sheet .xlsx: header row + one row per UBO. Returns the file bytes. */
export function buildUboXlsx(shortName: string, ubos: UboLike[]): Buffer {
  const rows = (ubos || []).map((u, i) => [
    String(i + 1),
    u.Name ?? u.name ?? '',
    u.Cnic ?? u.cnic ?? '',
    u.FatherName ?? '',
    u.Gender ?? '',
    dateOnly(u.DateOfBirth),
    u.Nationality ?? '',
    u.Email ?? u.email ?? '',
    u.Phone ?? u.phone ?? '',
    dateOnly(u.IssueDate),
    dateOnly(u.ExpiryDate),
    u.ResidentialAddress ?? '',
    u.PlaceOfStay ?? '',
  ].map((v) => String(v ?? '')));

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `</Types>`;
  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;
  const workbook =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="UBO Details" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const workbookRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `</Relationships>`;
  const sheet = sheetXml(HEADERS, rows);

  const b = (s: string) => Buffer.from(s, 'utf8');
  return zipStore([
    { name: '[Content_Types].xml', data: b(contentTypes) },
    { name: '_rels/.rels', data: b(rootRels) },
    { name: 'xl/workbook.xml', data: b(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: b(workbookRels) },
    { name: 'xl/worksheets/sheet1.xml', data: b(sheet) },
  ]);
}

/** Sanitise the short name into a safe download filename: <short>_ubo_details.xlsx */
export function uboExportFileName(shortName: string): string {
  const safe = String(shortName || 'merchant')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'merchant';
  return `${safe}_ubo_details.xlsx`;
}

/**
 * Merchant Agreement generation (Phase 1).
 *
 * Fills the reusable template (templates/merchant-agreement-v1.docx) with onboarding
 * + sales data via docxtemplater. The template is authored from the master Word doc
 * with placeholders only in text nodes, so fonts / spacing / pagination / headers /
 * footers are preserved exactly. Field mapping is data-driven and centralised here so
 * future template versions or new fields need no engine changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PizZip from 'pizzip';
import Docxtemplater from 'docxtemplater';

// ESM-safe __dirname (this project runs under tsx as ES modules).
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const AGREEMENT_TEMPLATE_VERSION = 'v2';
const TEMPLATE_PATH = path.resolve(HERE, '..', 'templates', 'merchant-agreement-v2.docx');

// ── formatting helpers ──────────────────────────────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0');
function ddmmyyyy(d: Date): string { return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`; }
function firstOfMonth(d: Date): string { return `01-${pad(d.getMonth() + 1)}-${d.getFullYear()}`; }

const BUSINESS_TYPE_WORDING: Record<string, string> = {
  sole_proprietor: 'Sole Proprietorship',
  partnership: 'Partnership',
  pvt_public_ltd: 'Private Limited',
  smc_private_ltd: 'SMC-Private Limited',
  public_ltd: 'Public Limited',
  ngo: 'NGO',
};
function businessTypeWording(t: string | null): string {
  if (!t) return 'Private Limited';
  return BUSINESS_TYPE_WORDING[t] || t.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// Sales channel key → Annexure-A display name (professional wording used in the deed).
const CHANNEL_LABEL: Record<string, string> = {
  Ewallet: 'Wallets',
  '1Bill': '1Bill',
  'Direct Debit': 'IBFT (Account Pull)',
  QR: 'QR',
  RTP: 'Raast',
  BNPL: 'BNPL',
  Cards: 'Cards',
};
const SLAB_LABEL: Record<string, string> = {
  upto_10k: 'Up to 10k', '10k_100k': '10k–100k', '100k_250k': '100k–250k',
  '250k_1mn': '250k–1mn', '1mn_plus': '1mn+',
};
const SLAB_ORDER = ['upto_10k', '10k_100k', '100k_250k', '250k_1mn', '1mn_plus'];

function pct(v: any): string {
  const s = String(v ?? '').trim();
  if (!s) return '—';
  return /%$/.test(s) ? s : `${s}%`;
}

/** Build the Annexure-A rows from the merchant's actual sold Sales channels. */
export function buildMdrRows(channels: any[]): Array<{ type: string; rate: string }> {
  const rows: Array<{ type: string; rate: string }> = [];
  for (const c of channels || []) {
    const key = c.channel;
    if (key === 'Cards') {
      if (c.mdr_local != null && c.mdr_local !== '') rows.push({ type: 'Cards (Local)', rate: `${pct(c.mdr_local)} + tax` });
      if (c.mdr_international != null && c.mdr_international !== '') rows.push({ type: 'Cards (Intl)', rate: `${pct(c.mdr_international)} + tax` });
    } else if (c.mdr_slabs && typeof c.mdr_slabs === 'object') {
      const parts = SLAB_ORDER.filter((k) => c.mdr_slabs[k] != null)
        .map((k) => `${SLAB_LABEL[k] || k}: ${pct(c.mdr_slabs[k])}`);
      rows.push({ type: CHANNEL_LABEL[key] || key, rate: `${parts.join(', ')} + tax` });
    } else {
      rows.push({ type: CHANNEL_LABEL[key] || key, rate: `${pct(c.mdr)} + tax` });
    }
  }
  return rows;
}

const firstNonEmpty = (...vals: any[]) => {
  for (const v of vals) if (v != null && String(v).trim() !== '') return String(v).trim();
  return '';
};

// Goods/Services enum → natural wording for the recital.
function goodsWording(v: string): string {
  const s = (v || '').trim().toLowerCase();
  if (s === 'both') return 'goods and services';
  if (s === 'goods' || s === 'services') return s;
  return v ? v.trim() : '';
}

/** Business category for the recital — the merchant's selected "nature of business"
 *  (the field labelled "business category" on the form). When they chose "Others",
 *  use the description they typed; only fall back to the literal "Others" when the
 *  merchant genuinely selected it and left no description. Never defaults to "Others"
 *  while a real category exists. */
function businessCategory(app: any): string {
  const nature = firstNonEmpty(app.NatureOfBusiness);
  if (nature && nature.toLowerCase() !== 'others') return nature;   // a real selected category
  return firstNonEmpty(app.NatureOfBusinessOther, app.BusinessCategory) || nature || '';
}

// Strip test/admin markers like "(DELETE)" from a company name and tidy spacing.
export function cleanCompanyName(name: string): string {
  return (name || '')
    .replace(/\s*\(\s*delete\s*\)\s*/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Recital B — a naturally-reading sentence built from onboarding data. Format:
 *   {Company} operates {Short}, under the website {Website} that provides {Goods} in the category of {Category}.
 * The website is NOT preceded by "a". When Company == Short (or no short name), the
 * "operates {Short}," portion is omitted. Optional parts drop cleanly.
 */
export function computeRecitalB(app: any): string {
  const company = cleanCompanyName(firstNonEmpty(app.BusinessName)) || '(Client Name)';
  const short = firstNonEmpty(app.ShortName);
  const hasBrand = short && short.toLowerCase() !== company.toLowerCase();
  const website = firstNonEmpty(app.WebsiteUrl);
  const products = goodsWording(firstNonEmpty(app.GoodsOrServices));
  const category = businessCategory(app);

  let mid = '';
  if (hasBrand && website) mid = ` ${short}, under the website ${website}`;
  else if (hasBrand) mid = ` ${short}`;
  else if (website) mid = ` under the website ${website}`;

  let s = `${company} operates${mid}`;
  if (products) s += ` that provides ${products}`;
  if (category) s += ` in the category of ${category}`;
  s += '.';
  return s.replace(/\s{2,}/g, ' ').replace(/\s+([.,])/g, '$1').trim();
}

/**
 * Sanitised download filename: Agreement_<ShortName>.<ext> (falls back to company
 * name). Spaces → underscores, invalid filename characters removed.
 */
export function agreementFileName(app: any, ext = 'docx'): string {
  const base = firstNonEmpty(app.ShortName, app.BusinessName) || 'merchant';
  const safe = base
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '') || 'merchant';
  return `Agreement_${safe}.${ext}`;
}

export interface AgreementData { [k: string]: any; }

/**
 * Pure field mapping — application row (PascalCase columns) + latest APPROVED sales
 * submission (Channels already parsed to an array). Exposed for testing.
 */
export function computeAgreementFields(app: any, sales: any | null, now: Date = new Date()): AgreementData {
  const company = cleanCompanyName(firstNonEmpty(app.BusinessName)) || '(Client Name)';
  const short = firstNonEmpty(app.ShortName);
  const hasBrand = short && short.toLowerCase() !== company.toLowerCase();
  const channels = Array.isArray(sales?.Channels) ? sales.Channels
    : (typeof sales?.Channels === 'string' ? JSON.parse(sales.Channels || '[]') : []);

  return {
    // Page 1
    datedFirstOfMonth: firstOfMonth(now),
    clientName: company,
    executed: ddmmyyyy(now),
    // Page 1 "Executed on DD-MM-YYYY" and Page 2 "made on DD-MM-YYYY" share {today}.
    today: ddmmyyyy(now),
    // Page 2 client description
    businessType: businessTypeWording(app.BusinessType),
    ntn: firstNonEmpty(app.NTN) || '------------',
    brandSentence: hasBrand ? ` and doing its business with the brand name of "${short}"` : '',
    // Recital B (Page 2) + Page-4 website (plain URL).
    recitalB: computeRecitalB(app),
    website: firstNonEmpty(app.WebsiteUrl),
    outletAddress: firstNonEmpty(
      app.OutletAddress, app.HeadOfficeAddress, app.Address,
    ) || '(Client Address)',
    // Annexure B settlement + bank details
    settlementCycle: (firstNonEmpty(sales?.SettlementTime) || 'T+1').toUpperCase(),
    bankAccountTitle: firstNonEmpty(app.AccountTitle, app.SettlementAccountTitle),
    bankIban: firstNonEmpty(app.Iban, app.SettlementAccountNumber),
    bankBeneficiary: firstNonEmpty(app.BankName, app.SettlementBankName),
    bankBranchAddress: firstNonEmpty(app.BranchName),
    bankBranchCode: firstNonEmpty(app.BranchCode),
    // Annexure A pricing (loop)
    mdr: buildMdrRows(channels),
  };
}

/** Render the template with `data` and return the .docx bytes. */
export function renderAgreementBuffer(data: AgreementData): Buffer {
  const content = fs.readFileSync(TEMPLATE_PATH, 'binary');
  const zip = new PizZip(content);
  const doc = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true });
  doc.render(data);
  const out = doc.getZip();
  // Strip any highlighting the master template put on its fill-in placeholders, so
  // inserted values inherit the surrounding text formatting (no yellow markers).
  // Only <w:highlight> (text highlighting) is removed; legitimate table shading
  // (<w:shd>, e.g. the Annexure-A header) is left untouched.
  const docXml = out.file('word/document.xml');
  if (docXml) {
    const cleaned = docXml.asText().replace(/<w:highlight\b[^>]*\/?>/g, '');
    out.file('word/document.xml', cleaned);
  }
  return out.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Generate the agreement for an application, write a VERSIONED file, and return its
 * location. Never overwrites: each generation gets its own file under the app's
 * uploads folder. Caller records the version row.
 */
export function generateAgreementFile(
  app: any, sales: any | null, version: number, uploadsBaseDir: string,
): { relativePath: string; absolutePath: string; filename: string; data: AgreementData } {
  const data = computeAgreementFields(app, sales);
  const buf = renderAgreementBuffer(data);
  const safeName = (app.BusinessName || 'merchant').replace(/[^\w.-]+/g, '_').slice(0, 60);
  const dir = path.join(uploadsBaseDir, String(app.Id), 'agreements');
  fs.mkdirSync(dir, { recursive: true });
  const filename = `agreement-${safeName}-v${version}.docx`;
  const absolutePath = path.join(dir, filename);
  fs.writeFileSync(absolutePath, buf);
  const relativePath = path.join(String(app.Id), 'agreements', filename);
  return { relativePath, absolutePath, filename, data };
}

// Domain constants — the KYC business rules, ported from the Python pipeline's
// config.py. Kept in one place so services and validation stay in sync.

export const VerificationStatus = Object.freeze({
  DRAFT: 'draft',
  VERIFYING: 'verifying',
  PASS: 'pass',
  MANUAL_REVIEW: 'manual_review',
  REJECT: 'reject',
});

export const FieldSource = Object.freeze({ USER: 'user', OCR: 'ocr', SYSTEM: 'system' });

// Private Limited and Public Limited were merged into ONE type in migration 0026 —
// the DB enum no longer has the separate values. Both file the same statutory forms
// and the same documents, so the distinction bought nothing.
export const BusinessType = Object.freeze({
  SOLE_PROPRIETOR: 'sole_proprietor',
  PARTNERSHIP: 'partnership',
  PRIVATE_PUBLIC_LTD: 'private_public_ltd',
  SMC: 'smc',
});

export const DocumentType = Object.freeze({
  CNIC_PACKAGE: 'cnic_package', // ONE file: front+back CNICs of UBO + all directors/partners
  CNIC: 'cnic',                 // legacy: combined CNIC of all directors/partners
  CNIC_FRONT: 'cnic_front',     // legacy: UBO CNIC card — front
  CNIC_BACK: 'cnic_back',       // legacy: UBO CNIC card — back
  NTN: 'ntn',
  BUSINESS_REGISTRATION: 'business_registration',
  UTILITY_BILL: 'utility_bill',
  MOA: 'moa',
  AOA: 'aoa',
  FORM_A: 'form_a',
  FORM_C: 'form_c',
  FORM_D: 'form_d',
  FORM_1: 'form_1',
  FORM_29: 'form_29',
  CERTIFICATE_OF_INCORPORATION: 'certificate_of_incorporation',
  LETTER_OF_INCORPORATION: 'letter_of_incorporation',
  PARTNERSHIP_DEED: 'partnership_deed',
  REGISTRATION_CERTIFICATE: 'registration_certificate',
  OTHER: 'other',
});

// Required documents by business type (mirrors the confirmed lean-form spec).
// The CNIC PACKAGE — one file with front+back CNICs of the UBO and every
// director/partner — is required for every merchant. (Legacy merchants with the
// old cnic_front/cnic_back/cnic uploads are grandfathered in ValidationService.)
export const REQUIRED_DOCS = Object.freeze({
  [BusinessType.SOLE_PROPRIETOR]: [
    DocumentType.CNIC_PACKAGE, DocumentType.NTN, DocumentType.UTILITY_BILL,
  ],
  // A partnership must file the deed, Form C, the utility bill and the NTN. The
  // NTN Certificate (document type `registration_certificate`) and Form D/3 may be
  // uploaded but are NOT required.
  [BusinessType.PARTNERSHIP]: [
    DocumentType.CNIC_PACKAGE, DocumentType.NTN, DocumentType.PARTNERSHIP_DEED,
    DocumentType.FORM_C, DocumentType.UTILITY_BILL,
  ],
  [BusinessType.PRIVATE_PUBLIC_LTD]: companyDocs(),
  [BusinessType.SMC]: companyDocs(),
});

// Base company docs. The age-dependent forms are added by the validation engine:
// < 18 months → Form 1; >= 18 months → Form A + Form 29 (see ValidationService).
function companyDocs() {
  return [
    DocumentType.CNIC_PACKAGE, DocumentType.NTN,
    DocumentType.CERTIFICATE_OF_INCORPORATION, DocumentType.MOA, DocumentType.AOA,
    DocumentType.UTILITY_BILL,
  ];
}

// Human-readable labels for document types (used in verdict reasons / CSV).
export const DOC_LABELS = Object.freeze({
  cnic_package: 'CNIC of UBO, Directors & Partners (Front & Back)',
  cnic: 'CNIC (all directors/partners)', cnic_front: 'UBO CNIC — Front',
  cnic_back: 'UBO CNIC — Back', ntn: 'NTN certificate',
  certificate_of_incorporation: 'Certificate of Incorporation',
  moa: 'Memorandum of Association (MOA)', aoa: 'Articles of Association (AOA)',
  form_a: 'Form A', form_29: 'Form 29', form_1: 'Form 1', form_c: 'Form C',
  form_d: 'Form D / Form 3', partnership_deed: 'Partnership Deed',
  registration_certificate: 'Registration Certificate',
  letter_of_incorporation: 'Letter of Incorporation', utility_bill: 'Utility bill',
  business_registration: 'Business registration', other: 'Other document',
});
export const docLabel = (t) => DOC_LABELS[t] || t;

// Statutory docs whose officer roster the UBO/directors must appear in.
export const STATUTORY_DOC_TYPES = Object.freeze([
  DocumentType.FORM_A, DocumentType.FORM_29, DocumentType.FORM_C,
  DocumentType.MOA, DocumentType.AOA, DocumentType.CERTIFICATE_OF_INCORPORATION,
]);

// Fields OCR attempts to extract from the documents (spec: OCR EXTRACTION).
export const OCR_FIELDS = Object.freeze([
  'company_name', 'ntn', 'registration_number', 'issue_date', 'expiry_date',
  'father_name', 'gender', 'residential_address', 'place_of_stay',
  'ubo_name', 'ubo_cnic',
]);

// MERCHANT-level fields the validation engine may compare against the form and/or
// auto-complete from documents. Per-person identity fields (ubo_name, father_name,
// gender, cnic dates, partner_*/director_*) are DELIBERATELY excluded — those are
// owned by the CNIC-package analyzer (identity-confirmed writes), not merchant
// data-completion, so they must not raise low-confidence review flags here.
export const COMPLETABLE_MERCHANT_FIELDS = Object.freeze([
  'company_name', 'ntn', 'registration_number', 'place_of_incorporation',
  'date_of_incorporation', 'registration_authority', 'nature_of_business',
]);

// Incorporated company types — the ones that file statutory forms (Form 1 / A / 29)
// and that carry a Registration Authority + Registration Number.
export const COMPANY_TYPES = Object.freeze([
  BusinessType.PRIVATE_PUBLIC_LTD, BusinessType.SMC,
]);

// REGISTRATION AUTHORITY — a fixed set; the form uses a dropdown and the backend
// accepts nothing else. `code` is what is stored (matching the "SECP" already on
// existing merchants); `label` is what the merchant sees.
export const REGISTRATION_AUTHORITIES = Object.freeze([
  Object.freeze({ code: 'FBR', label: 'FBR (Federal Board of Revenue)' }),
  Object.freeze({ code: 'SECP', label: 'SECP (Securities and Exchange Commission of Pakistan)' }),
  Object.freeze({ code: 'ROF', label: 'ROF (Registrar of Firms)' }),
]);
export const REGISTRATION_AUTHORITY_CODES = Object.freeze(REGISTRATION_AUTHORITIES.map((a) => a.code));

// INCORPORATION DETAILS ARE AN SECP THING. SECP is the companies registrar: it is
// what issues an incorporation number, and it is the only authority for which a
// place and date of incorporation exist at all. FBR issues NTNs and ROF registers
// firms — neither incorporates anyone, so for those the three fields below are not
// merely optional, they are meaningless: the form hides them, the service strips
// them, and Joi never asks for them.
export const INCORPORATION_AUTHORITY = 'SECP';
/**
 * The fields that exist ONLY for an SECP-registered company. Kept as one list so the
 * form, Joi and MerchantService cannot disagree about what "incorporation details"
 * means. NOTE this is deliberately narrower than INCORPORATION_FIELDS below, which
 * also covers registration_authority itself and company_age_bracket — those survive
 * whatever authority is chosen.
 */
export const SECP_ONLY_FIELDS = Object.freeze([
  'registration_number', 'place_of_incorporation', 'date_of_incorporation',
]);
/** True when this merchant must supply registration number + place + date. */
export const requiresIncorporationDetails = (merchant) =>
  COMPANY_TYPES.includes(merchant?.business_type)
  && merchant?.registration_authority === INCORPORATION_AUTHORITY;

// COMPANY AGE → statutory forms. A company incorporated less than 18 months ago
// files Form 1; from 18 months on it files Form A + Form 29. Driven by
// date_of_incorporation, never asked of the merchant.
export const INCORPORATION_AGE_MONTHS = 18;
/**
 * True when `date` is less than 18 months before `now`. Uses the real 18-month
 * ANNIVERSARY of the incorporation date rather than an average-month approximation,
 * so a company incorporated exactly 18 months ago counts as "18 months or more".
 * A null/invalid date ⇒ false (treated as an established company).
 */
export function isYoungCompany(date, now = new Date()) {
  if (!date) return false;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return false;
  const anniversary = new Date(d.getTime());
  anniversary.setMonth(anniversary.getMonth() + INCORPORATION_AGE_MONTHS);
  return now.getTime() < anniversary.getTime();
}
/** The Company Age the merchant selects on the form (stored on the merchant row). */
export const CompanyAge = Object.freeze({
  LT_18: 'lt_18_months',    // less than 18 months
  GTE_18: 'gte_18_months',  // 18 months or more
});
export const COMPANY_AGE_VALUES = Object.freeze(Object.values(CompanyAge));

/**
 * A merchant's company age. The merchant's explicit selection wins; merchants
 * onboarded before the selector existed fall back to their incorporation date.
 */
export function companyAgeOf(merchant = {}, now = new Date()) {
  if (COMPANY_AGE_VALUES.includes(merchant.company_age_bracket)) return merchant.company_age_bracket;
  return isYoungCompany(merchant.date_of_incorporation, now) ? CompanyAge.LT_18 : CompanyAge.GTE_18;
}

/**
 * The statutory forms a company must upload:
 *   < 18 months → Form 1 only;  ≥ 18 months → Form A + Form 29.
 */
export const formsForCompanyAge = (merchant, now = new Date()) =>
  (companyAgeOf(merchant, now) === CompanyAge.LT_18 ? ['form_1'] : ['form_a', 'form_29']);

// INCORPORATION DETAILS (Phase 1). These belong only to incorporated business types.
// A partnership (like a sole proprietor) has none, so for those types the fields are
// never stored, never validated and never OCR-compared — see MerchantService.create
// and ValidationService.run.
export const INCORPORATION_FIELDS = Object.freeze([
  'registration_number', 'place_of_incorporation', 'date_of_incorporation', 'registration_authority',
  'company_age_bracket',
]);
export const TYPES_WITHOUT_INCORPORATION = Object.freeze([
  BusinessType.PARTNERSHIP, BusinessType.SOLE_PROPRIETOR,
]);
/** True when the business type carries no incorporation details at all. */
export const hasNoIncorporation = (businessType) => TYPES_WITHOUT_INCORPORATION.includes(businessType);

// DOCUMENT PRIORITY (Phase 3, Task 2). When the SAME field is read from several
// documents, the value from the HIGHER-priority (lower number) document wins —
// unless its OCR confidence is very low and a lower-priority document read it much
// more clearly. Official registration documents outrank secondary sources, which
// outrank the merchant's own form. Website/form aren't OCR documents but are given
// numbers so the merge logic can rank every source uniformly.
export const DOC_PRIORITY = Object.freeze({
  registration_certificate: 1,        // SECP / Registrar of Firms certificate
  partnership_deed: 2,
  cnic_package: 2, cnic: 2, cnic_front: 2, cnic_back: 2, // identity documents
  certificate_of_incorporation: 3,
  business_registration: 3,
  letter_of_incorporation: 3,
  ntn: 4,                             // FBR / NTN
  form_a: 4, form_29: 4, form_c: 4, form_d: 4, form_1: 4,
  moa: 5, aoa: 5,
  utility_bill: 6,
  website: 6,                         // website-extracted values
  other: 8,
  form: 7,                            // merchant-entered form values (lowest)
});
export const docPriority = (t) => DOC_PRIORITY[t] ?? 8;

// VALIDATION SEVERITY (Phase 3, Task 5). Not every discrepancy is a rejection.
//   critical → REJECT   (missing mandatory docs, unreadable/invalid CNIC, invalid
//                        registration, tampered docs, company completely different)
//   medium   → MANUAL REVIEW (low OCR confidence, missing website info, minor
//                        address mismatch, slight company-name variation)
//   low      → AUTO-FIX  (M/S prefix, case, date format, whitespace, punctuation —
//                        resolved by normalization, recorded but never penalized)
export const Severity = Object.freeze({ CRITICAL: 'critical', MEDIUM: 'medium', LOW: 'low' });

// Reasons that force each terminal decision (spec: FINAL DECISION).
export const REJECT_REASONS = Object.freeze({
  MISSING_DOCUMENT: 'missing_mandatory_document',
  CNIC_PACKAGE_INCOMPLETE: 'cnic_package_incomplete',
  MISSING_WEBSITE_POLICY: 'missing_website_policy',
  COMPANY_MISMATCH: 'company_name_mismatch',
  NTN_MISMATCH: 'ntn_mismatch',
  PARTNER_MISMATCH: 'partner_mismatch',
  DIRECTOR_MISMATCH: 'director_mismatch',
  INVALID_REGISTRATION: 'invalid_registration',
});

export const MANUAL_REVIEW_REASONS = Object.freeze({
  BLURRY_CNIC: 'blurry_cnic',
  UNREADABLE_OCR: 'unreadable_ocr',
  LOW_OCR_CONFIDENCE: 'low_ocr_confidence',
  ADDRESS_UNCERTAIN: 'address_match_uncertain',
});

// NOTE: the Pakistani bank ↔ IBAN-code list lives in `config/banks.js` (Phase 2) —
// it is the business-supplied source of truth shared by the form's bank dropdown and
// the backend's IBAN-vs-bank check. The old partial PK_BANK_CODES map that used to
// live here was unused and has been removed to avoid two competing lists.

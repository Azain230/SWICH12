/**
 * Translation layer between Swich upload slots and KYC-pipeline document types.
 *
 * Swich names its uploads after the *form slot* they came from, and the slot name
 * encodes the business type (ntn_sole vs ntn_partner vs ntn_company are the same
 * kind of document asked three times). The pipeline names documents after what
 * they *are*. Everything below maps the former onto the latter.
 *
 * The slot name reaches us as the multer fieldname and is persisted into the
 * filename as `${fieldname}-${safeName}` by saveUploadedFiles(), so a document's
 * type is recoverable from disk alone — no database lookup needed.
 *
 * NGO/Trust is deliberately absent: the pipeline has no NGO business type and no
 * required-document set for one, so those applications cannot be verified yet.
 * See isSupportedBusinessType() below.
 */

/** Document types as the pipeline names them (config/constants.js, DocumentType). */
export type PipelineDocumentType =
  | 'cnic_package'
  | 'ntn'
  | 'utility_bill'
  | 'partnership_deed'
  | 'form_c'
  | 'certificate_of_incorporation'
  | 'moa'
  | 'aoa'
  | 'form_1'
  | 'form_a'
  | 'form_29';

/** Swich upload slot -> pipeline document type. One-to-one by design. */
export const SLOT_TO_DOCUMENT_TYPE: Readonly<Record<string, PipelineDocumentType>> = Object.freeze({
  // Sole proprietor
  cnic_owner: 'cnic_package',
  ntn_sole: 'ntn',
  utility_sole: 'utility_bill',

  // Partnership
  cnic_partners: 'cnic_package',
  partnership_deed: 'partnership_deed',
  form_c: 'form_c',
  ntn_partner: 'ntn',
  utility_partner: 'utility_bill',

  // Pvt / Public Ltd
  cnic_directors: 'cnic_package',
  certificate_of_incorporation: 'certificate_of_incorporation',
  moa: 'moa',
  aoa: 'aoa',
  form_1: 'form_1',
  form_a: 'form_a',
  form_29: 'form_29',
  ntn_company: 'ntn',
  utility_company: 'utility_bill',
});

/**
 * Swich business_type -> pipeline business_type.
 *
 * Note the spelling difference: Swich says `pvt_public_ltd`, the pipeline enum says
 * `private_public_ltd`. They are the same thing. `ngo_trust` has no counterpart.
 */
export const BUSINESS_TYPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  sole_proprietor: 'sole_proprietor',
  partnership: 'partnership',
  pvt_public_ltd: 'private_public_ltd',
});

/**
 * Documents required per Swich business type, excluding the age-dependent company
 * forms which requiredStatutoryForms() supplies.
 *
 * This mirrors REQUIRED_DOCS in the pipeline. It is restated here rather than
 * imported because Swich's business types and slot names differ, and because a
 * silent drift between the form and the verification engine is the single most
 * expensive failure mode: the engine hard-rejects on missing_mandatory_document,
 * so a document the form never collects becomes an automatic rejection.
 *
 * If you add a slot to merchant-kyc-form.html, add it here in the same commit.
 */
export const REQUIRED_DOCUMENT_TYPES: Readonly<Record<string, readonly PipelineDocumentType[]>> = Object.freeze({
  sole_proprietor: Object.freeze(['cnic_package', 'ntn', 'utility_bill'] as const),
  partnership: Object.freeze(['cnic_package', 'ntn', 'partnership_deed', 'form_c', 'utility_bill'] as const),
  pvt_public_ltd: Object.freeze([
    'cnic_package', 'ntn', 'certificate_of_incorporation', 'moa', 'aoa', 'utility_bill',
  ] as const),
});

/** Months threshold for company statutory forms. Mirrors INCORPORATION_AGE_MONTHS. */
export const INCORPORATION_AGE_MONTHS = 18;

/**
 * True when the company is less than 18 months old.
 *
 * Exact port of isYoungCompany() in the pipeline's config/constants.js — it uses the
 * real 18-month ANNIVERSARY rather than an average-month approximation, so a company
 * incorporated exactly 18 months ago counts as "18 months or more".
 *
 * A null or invalid date returns false, i.e. treated as an ESTABLISHED company. That
 * matches the pipeline, and the fallback direction matters: it means a missing date
 * asks for Form A + Form 29, which is what the verification engine will also demand.
 * Returning nothing here instead would let an application pass Swich's own check and
 * then be hard-rejected upstream for a missing document.
 */
export function isYoungCompany(
  dateOfIncorporation: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!dateOfIncorporation) return false;
  const d = dateOfIncorporation instanceof Date ? dateOfIncorporation : new Date(dateOfIncorporation);
  if (Number.isNaN(d.getTime())) return false;
  const anniversary = new Date(d.getTime());
  anniversary.setMonth(anniversary.getMonth() + INCORPORATION_AGE_MONTHS);
  return now.getTime() < anniversary.getTime();
}

/**
 * The SECP forms a company must file, by age. Under 18 months a company has not yet
 * filed its first annual return, so Form 1 stands in for Form A + Form 29.
 *
 * Mirrors formsForCompanyAge() in the pipeline. Always returns one of the two sets,
 * never an empty list — see isYoungCompany() on why a missing date resolves to the
 * established-company branch rather than to "undecided".
 */
export function requiredStatutoryForms(
  dateOfIncorporation: string | Date | null | undefined,
  now: Date = new Date(),
): PipelineDocumentType[] {
  return isYoungCompany(dateOfIncorporation, now) ? ['form_1'] : ['form_a', 'form_29'];
}

/** Full required set for an application, including age-dependent company forms. */
export function requiredDocumentsFor(
  businessType: string,
  dateOfIncorporation?: string | Date | null,
): PipelineDocumentType[] {
  const base = REQUIRED_DOCUMENT_TYPES[businessType];
  if (!base) return [];
  return businessType === 'pvt_public_ltd'
    ? [...base, ...requiredStatutoryForms(dateOfIncorporation)]
    : [...base];
}

/** Whether the pipeline can verify this business type at all. NGO/Trust cannot. */
export function isSupportedBusinessType(businessType: string): boolean {
  return businessType in BUSINESS_TYPE_MAP;
}

/**
 * Map a Swich application row onto the merchant shape the engine expects.
 *
 * ValidationService reads `merchant[field]` keyed by OCR field names, so the keys
 * here are the pipeline's vocabulary, not Swich's column names.
 *
 * Swich collects ONE address. The pipeline distinguishes the head office (compared
 * against the NTN certificate) from the outlet (compared against the utility bill),
 * so the single value is mapped to both — as far as Swich is concerned it is the
 * same address, and comparing it against both documents is correct.
 *
 * Lives here rather than in verificationService so it stays a pure function that
 * can be imported and tested without opening a database connection.
 */
export function toMerchant(app: any) {
  // New onboarding columns take precedence; fall back to the legacy single Address for
  // applications submitted before Phase 5.x.
  const legacyAddress = app.Address || null;
  const headOffice = app.HeadOfficeAddress || legacyAddress;
  const outlet = app.OutletAddress || legacyAddress;
  return {
    // short_name is the engine's merchant reference; kept as BusinessName (Swich's
    // historical mapping) so the engine identifier is stable.
    short_name: app.BusinessName || '',
    company_name: app.BusinessName || null,
    business_type: BUSINESS_TYPE_MAP[app.BusinessType] || app.BusinessType,
    ntn: app.NTN || null,
    // Head office is verified against the NTN certificate; outlet against the utility bill.
    headoffice_address: headOffice,
    outlet_address: outlet,
    utility_address: outlet,
    ntn_address: headOffice,
    city: null,
    province: null,
    website: app.WebsiteUrl || null,
    date_of_incorporation: app.DateOfIncorporation || null,
    // Phase 5.x onboarding columns. Previously hardcoded null, so verification could
    // not compare them; now the engine compares merchant vs OCR (compare-only — the
    // OCR write-back never overwrites a merchant-entered value).
    registration_number: app.RegistrationNumber || null,
    place_of_incorporation: app.PlaceOfIncorporation || null,
    registration_authority: app.RegistrationAuthority || null,
    nature_of_business: app.NatureOfBusiness || null,
  };
}

/**
 * Recover the upload slot from a stored filename.
 *
 * saveUploadedFiles() writes `${fieldname}-${safeName}` for new submissions and
 * `resubmit-${fieldname}-${Date.now()}${ext}` for resubmissions. Slot names contain
 * underscores but never hyphens, so the first hyphen is an unambiguous delimiter.
 *
 * Returns null for files that are not merchant uploads at all — signed agreements
 * and admin-uploaded drafts also live in the application directory.
 */
export function slotFromFileName(fileName: string): string | null {
  const name = fileName.startsWith('resubmit-') ? fileName.slice('resubmit-'.length) : fileName;
  const idx = name.indexOf('-');
  if (idx <= 0) return null;
  const slot = name.slice(0, idx);
  return slot in SLOT_TO_DOCUMENT_TYPE ? slot : null;
}

/** Pipeline document type for a stored filename, or null if it is not a KYC upload. */
export function documentTypeFromFileName(fileName: string): PipelineDocumentType | null {
  const slot = slotFromFileName(fileName);
  return slot ? SLOT_TO_DOCUMENT_TYPE[slot] : null;
}

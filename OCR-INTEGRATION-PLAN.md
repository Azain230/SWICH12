# Integrating the merchant-KYC OCR pipeline into the Swich KYC backend

Analysis only — no code changes made. All citations are `file:line` and were read directly.

**Codebases**

| Role | Path | Notes |
|---|---|---|
| OCR / KYC pipeline (authoritative) | `~/Downloads/kyc-pipeline-hammadbhai-changes` | The one to integrate |
| Swich KYC system | `~/Desktop/KYC` (`Backend/`, `Frontend/`) | The target |
| Stale duplicate | `~/merchant-kyc-pipeline` | Older copy; **delete or archive** |
| Empty scaffold | `~/merchant-onboarding-backend` | 13 dirs, 0 files; **delete** |

---

## 0. Three corrections to the brief

The task description doesn't match what's on disk. These change the design, so they come first.

**0.1 — The KYC logic is Node.js, not Python.** The brief describes "a Python OCR/KYC pipeline" to be called from Node. In reality only *raw text extraction* is Python. Document-type verification, field extraction, validation and the pass/manual_review/reject decision are a **7,192-line Node/Express backend** in `backend/src/`. This is good news: the logic you want is already in Swich's language. The integration is therefore **not** primarily a Python↔Node bridge — it is a **persistence and storage port** (Supabase/Postgres → SQL Server + local disk).

**0.2 — The pipeline is not deterministic, and it cannot pass anything without an LLM.** The brief says "deterministic KYC validation." Only `ValidationService.js` is deterministic. Field extraction is LLM-backed via **Ollama** (`OllamaService.js:59-88`), and unlike the decision path it *throws* rather than degrading:

```js
throw new ExtractorUnavailableError(lastErr?.message || 'unknown error');
```

`VerificationService.js:265-268` catches it and sets `extractorUnavailable`, which short-circuits `DecisionService.js:39-50` to `manual_review` with confidence 0. So the pipeline never crashes without Ollama — **but it can never return `pass` either.** Running Ollama (`llama3.1`) next to IIS on Windows is a hard prerequisite, not an optional enhancement.

Note this also contradicts the stored project note about "free Groq Llama 4" — that was a previous iteration. It is now a local Ollama server.

**0.3 — `ocr-portable/` already is the integration artifact.** Someone anticipated this exact task. `ocr-portable/ocr_worker.py` is **byte-identical** to `backend/python/rapidocr_worker.py` (verified via `diff`), packaged with pinned requirements, a `setup.sh`, a self-test, and a documented Node.js client. It is genuinely reusable verbatim.

---

## 1. The eight questions, answered

**1. Where OCR execution starts.** `POST /api/merchant/:shortName/verify` → `merchant.controller.js:42-47`. It is **fire-and-forget**: `VerificationService.verifyInBackground(shortName)` is called un-awaited and the route immediately returns `202`. There is no job queue — in-flight runs exist only in Node process memory. The sole durability mechanism is the `verification_status = 'verifying'` row, which `server.js:17-27` re-queues on boot.

**2. Files/functions that trigger OCR.** `VerificationService.verify()` (`:152`) → per-document `getOcr()` (`:193`) → `OcrService.extract()` (`OcrService.js:23`) → `spawn()` of the Python worker (`OcrService.js:37`). Three admin routes also trigger runs: replace document (`AdminService.js:354`), delete document (`:366`), rerun (`:386`).

**3. How document paths are passed into OCR.** They aren't. `OcrService.extract()` takes a **`Buffer`**, not a path. `VerificationService.js:136-137` downloads bytes from Supabase Storage, then `OcrService` writes them to its own temp file and passes *that* absolute path to Python. Storage keys never reach Python. **This is the key seam for Swich**: Swich already has the bytes on local disk, so it can skip the Supabase round trip entirely and hand `OcrService` a `readFile()` buffer.

**4. OCR input format.** `python <worker.py> <absolute-path> [lang]`. Path must be `.pdf/.jpg/.jpeg/.png`. The `lang` arg is accepted but **never read** (`ocr_worker.py:126`). Format is selected by filename suffix (`:131`), which is why the temp file's extension matters.

**5. OCR output format.** One JSON object on stdout, all logging on stderr:

```jsonc
{ "ok": true, "engine": "rapidocr-v4mobile+v5server",
  "pages": [ { "page": 1, "lines": [ { "text": "...", "confidence": 0.94, "bbox": [x,y,w,h] } ] } ],
  "full_text": "newline-joined" }
```

**6. Document-type verification.** `utils/documentType.js` — a pure, deterministic, two-class marker system. DEFINING markers identify a document uniquely; SUPPORTING markers are family boilerplate. The decision rule is deliberately asymmetric (`:181-241`): **one** own defining hit confirms `ok`; convicting a document as `mistyped` requires **two** defining markers of another type. Text is folded through `ocrFoldText` (`normalize.js:93`) to absorb glyph confusion (`l/1/I→i`, `0/O→o`, `5/S→s`). Returns `{verdict: 'ok'|'mistyped'|'unknown', looksLike, reason}`. A `mistyped` verdict skips field extraction entirely (`VerificationService.js:232`) on the reasoning that reading fields off the wrong file invents evidence.

**7. How pass/manual_review/reject is generated.** `DecisionService.decide()` (`:32`), four branches:

- **Branch 0** — `extractorUnavailable` → `manual_review`, confidence 0, `source: 'rule-engine'`.
- **Branch 1** — any hard reject reason → `reject`, confidence 100. Populated by: `missing_mandatory_document`, `company_name_mismatch` (only when similarity < 0.6), `ntn_mismatch`, `cnic_package_incomplete` (only when no pages were unreadable), director/partner mismatch (legacy path only), and `missing_website_policy` when `website.overall_result === 'fail'`.
- **Branch 2** — website escalation appends to `reviewReasons`.
- **Branch 3** — Ollama is consulted, then **clamped**: `AI_STATUS` maps the model's `REJECT` → `manual_review`, because "escalation is not the model's call." Then `if (reviewReasons.length && status === PASS) status = MANUAL_REVIEW`.

So: **`pass` requires zero hard rejects AND zero review reasons AND the model saying PASS.** The model can never reject; it can only downgrade a clean run. Confidence on this path is entirely the model's number.

**8. Reusable without modification.** See §4 — Tier 1 (10 files, ~verbatim) and Tier 2 (2 files, config shim only).

---

## 2. Architecture

The pipeline layers cleanly, which is what makes this feasible:

```
   HTTP  →  Controllers  →  Services  →  Repositories  →  Postgres
                              │                └──────────→ Supabase Storage
                              ├── OcrService  →  spawn(python) → RapidOCR/ONNX
                              ├── OllamaService → HTTP → llama3.1
                              └── WebsiteService → outbound HTTP
```

The load-bearing property: **the decision logic never touches the database.** `ValidationService`, `DecisionService`, `FieldExtractionService`, `documentType.js` and all of `utils/` are free of DB and storage concerns. Only `VerificationService` (orchestration) and the repositories are coupled to Postgres.

Two exceptions worth naming, because they break the clean layering and will bite during the port:

- `VerificationService` embeds raw SQL inside its transaction: `insert into website_checks` (`:435-445`) and `insert into ${table} ... on conflict do nothing` (`:557-559`).
- `AdminService.js` bypasses repositories entirely and issues raw `pg` queries at ~13 call sites, two of which (`:223`, `:226`) interpolate identifiers into SQL text.

**Postgres-isms that have no SQL Server equivalent** and must be rewritten: `$n` placeholders, `returning *`, `distinct on` (`DocumentRepository.js:16`, `MerchantRepository.js:33-35`), `on conflict do nothing`, `jsonb`, `now()`, `gen_random_uuid()`, `count(*)::int`, and `information_schema` introspection in `SheetsExportService.js:15-16`.

---

## 3. Execution flow (end to end, as it exists today)

1. `verify` route → `verifyInBackground` → `verify(shortName)` (`VerificationService.js:152`)
2. Set status `verifying`; audit `verification.started` (`:157-158`)
3. Load directors, partners, latest-version documents in parallel (`:163-167`)
4. **Per document** (`:188-274`):
   a. `getOcr()` — three-tier cache: in-run `Map` keyed by `file_hash` (`:104`) → persisted `ocr_cache` JSONB (`:126`) → cold `StorageService.download()` + `OcrService.extract()` (`:136-137`)
   b. `verifyDocumentType(full_text, document_type)` (`:207`); `mistyped` → `continue` without extracting
   c. `extractFields()`, or `analyzeCnicPackage()` for CNIC packages (`:238-242`)
   d. `collectCnics()` (`:253`)
5. `mergeByPriority(ocrRows)` — resolve conflicting values by source priority (`:279`)
6. `WebsiteService.check()` — **before** validation, because validation consumes its output (`:290-292`)
7. `ValidationService.run({merchant, ocrFields, presentDocTypes, ...})` (`:295-301`)
8. `crossDocument()` consistency checks (`:306-308`)
9. Fold in CNIC-package findings (`:316-348`)
10. `DecisionService.decide({validation, roster, website, extractorUnavailable})` (`:402`)
11. Single transaction: create run → bulk-insert OCR rows → website_checks → patch merchant → insert OCR-discovered directors/partners (`:421-564`)
12. Detached Google Sheets export (`:574`), errors swallowed

**Caching is load-bearing.** OCR is deterministic for identical bytes, so `file_hash` (SHA-256, `utils/hash.js:5`) keys both an in-run map and a persistent `ocr_cache` JSONB column. This turns re-verification from multi-second into instant, and it is what lets a file uploaded into two slots carry its twin's text into the type check. **Preserve this in the port** — it is not an optimization detail, it is why the same document uploaded twice doesn't cost twice.

---

## 4. Reusable modules

### Tier 1 — verbatim, zero changes (the real prize)

All pure: no DB, no network, no LLM, no Supabase.

| Module | What it gives you |
|---|---|
| `ocr-portable/` | The entire OCR engine. Subprocess contract, pinned deps, self-test |
| `utils/documentType.js` | Document-type verification, 11 types, marker tables + fold logic |
| `utils/normalize.js` | OCR-aware comparison primitives, confidence bands, glyph folding |
| `utils/fuzzy.js` | Name/company similarity, `companyNameSeverity` grading |
| `utils/dates.js` | Date parsing/normalization |
| `utils/labeledFields.js` | Deterministic label-anchored extraction |
| `utils/iban.js` | ISO 13616 MOD-97 (currently **unused** — see §7.5) |
| `utils/hash.js` | SHA-256 for the OCR cache key |
| `config/constants.js` | Enums, `REQUIRED_DOCS`, `DOC_LABELS`, `DOC_PRIORITY`, reject reasons |
| `services/ValidationService.js` | **All 10 deterministic rule families.** The only fully deterministic service |

The marker tables in `documentType.js` and the thresholds in `ValidationService.js` encode real empirical tuning — the comments document *why* each marker was demoted or removed (e.g. `hereby certify` demoted because a Sindh Form C uses that wording; `CONVICT_MIN_DEFINING = 2` because "1-hit verdicts were wrong 5 times out of 5"). **Do not re-derive these.** Copy them.

### Tier 2 — reusable behind a config shim

| Module | Change needed |
|---|---|
| `services/DecisionService.js` | None to the logic; needs `config` + `OllamaService` resolvable |
| `services/FieldExtractionService.js` | Same |
| `services/OcrService.js` | Only `config.ocr.*`; the spawn logic itself is sound (but see §7.1) |
| `services/OllamaService.js` | Only `config.ollama.*` |
| `services/WebsiteService.js` | Optional — include only if Swich wants website compliance |

The blocker for all of these is `config/index.js:5-9`, which calls `required()` at **import time** and throws without `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `DATABASE_URL`. Because it's imported transitively by nearly everything, **a config shim is the first piece of adapter work** — nothing else can be imported until it exists.

### Tier 3 — replace entirely

`StorageService.js` (Supabase → local disk), all of `repositories/` (pg → mssql), `db/pool.js`, `db/migrate.js`, `config/supabase.js`, `VerificationService.js` orchestration, `AdminService.js`, all of `services/google/`.

---

## 5. Required adapter layer

Six pieces, in dependency order.

**5.1 Config shim.** Replace `config/index.js` with one that reads Swich's env and drops the Supabase requirements. Must expose `config.ocr.*`, `config.ollama.*`, `config.thresholds.*` with the same shape and identical defaults (`autofillThreshold` 0.95, `minConfidence` 0.60, `nameMatch` 0.85, `addressMatch` 0.50). Changing these silently changes verification outcomes.

**5.2 Storage adapter.** Swich already has bytes on local disk at `uploads/<applicationId>/<fieldname>-<safeName>`. Implement the same interface (`download(path) → Buffer`) over `fs.readFile`. This *removes* a network hop rather than adding one.

**5.3 Document-type mapper.** Swich's upload slugs are not the pipeline's `DocumentType` values. This mapping is required and does not exist yet:

| Swich slug | Pipeline `DocumentType` |
|---|---|
| `cnic_owner`, `cnic_partners`, `cnic_directors` | `cnic_package` |
| `ntn_sole`, `ntn_partner`, `ntn_company` | `ntn` |
| `utility_sole`, `utility_partner`, `utility_company` | `utility_bill` |
| `partnership_deed` | `partnership_deed` |
| `moa` | `moa` |
| `form_a_29` | `form_a` **and** `form_29` — one slot, two types |
| `ngo_*` (9 slugs) | **no equivalent exists** |

**5.4 SQL Server repository layer.** Reimplement `DocumentRepository`, `OcrResultRepository`, `VerificationRunRepository` against `mssql`. Rewrite the Postgres-isms listed in §2. `distinct on (document_type) ... order by version desc` becomes a `ROW_NUMBER()` window; `jsonb` becomes `NVARCHAR(MAX)`; `returning *` becomes `OUTPUT INSERTED.*` (Swich already uses this at `send-kyc-email.ts:480`).

**5.5 SQL Server schema.** Three new tables mirroring `merchant_documents`, `ocr_results`, `verification_runs`. Keep `file_hash`, `ocr_cache`, `ocr_status`, `ocr_confidence`, `version` — the cache depends on all of them.

**5.6 Orchestrator.** A Swich-side rewrite of `VerificationService.verify()` preserving the exact step order in §3. This is where the two systems actually meet, and it is the only genuinely new logic.

---

## 6. Files to modify vs leave untouched

### Swich — modify

| File | Change |
|---|---|
| `Backend/send-kyc-email.ts:489` | After `saveUploadedFiles`, enqueue verification (fire-and-forget, mirroring `202`) |
| `Backend/send-kyc-email.ts:393` | Same for resubmission |
| `Backend/send-kyc-email.ts:644-697` | Surface OCR/verification results on the admin detail endpoint |
| `Backend/package.json` | Add pipeline deps |
| `Frontend/admin-panel.html` | Display findings/confidence to reviewers |

`saveUploadedFiles` (`:61`) is the ideal hook: it is called from exactly two routes, and it already carries document type as the multer **fieldname**, persisted into the filename as `${fieldname}-${safeName}`. **The trigger point and the type signal both already exist** — nothing upstream needs to change.

### Swich — leave untouched

All auth (`requireMerchantAuth`, `requireAdminAuth`, JWT), all email templates and SMTP, the agreement/go-live flow, sales submissions, user/role management, `db.ts` connection pooling, `web.config`, and the merchant-facing form. Verification is strictly additive.

### Pipeline — leave untouched

Everything in Tier 1 (§4). Copy it; do not edit it. Every edit to `documentType.js` markers or `ValidationService` thresholds is a change to verification behaviour that your test fixtures won't catch.

### Pipeline — do not port at all

`services/google/*` (Sheets/Drive/Gmail export), `CsvService`, `ReportPdfService`, `EmailHistoryService`, `ReviewEmailService`, `AdminService`, `MerchantService`, all controllers/routes, `db/migrate.js`. Swich has its own equivalents or doesn't need them.

---

## 7. Risks and open decisions

**7.1 — `OcrService` has no timeout and no concurrency cap.** `spawn()` at `OcrService.js:37` has no `timeout`, no `AbortController`, no `kill()`. A hung worker hangs the request forever. There is also no semaphore — N concurrent verifications spawn N Python processes, each loading ONNX models at ~1–2 GB RSS. The pipeline gets away with it because `VerificationService.js:188` serializes *within* one merchant. **On IIS with real concurrency this will exhaust memory.** Add a timeout and a small worker pool during the port. `ocr-portable/README.md` explicitly recommends both.

**7.2 — Structured OCR errors are silently discarded.** The worker emits `{ok: false, error}` on **stdout** with a **non-zero exit code** (`ocr_worker.py:140`). `OcrService._runWorker` rejects on the exit code before parsing stdout, and surfaces only `err.slice(0,500)` from **stderr** — which is empty, because the error went to stdout. Every OCR failure therefore loses its own error message. Worth fixing while porting; it's a two-line change and it will save real debugging time.

**7.3 — `pass` is impossible without Ollama.** See §0.2. Decide now whether Ollama runs on the IIS box, on a separate host, or whether Swich accepts that every application lands in manual review initially. This is a deployment prerequisite, not a code detail.

**7.4 — Business-type and required-docs mismatch — RESOLVED, see §9.** The pipeline's `REQUIRED_DOCS` (`constants.js:50-73`) demands documents the Swich form did not collect, and `missing_mandatory_document` is a **hard reject** (`DecisionService.js:52-70`) — so wired up as-was, every Swich company application would have been auto-rejected. The form has been extended to close the gap; details in §9.

Still outstanding: Swich's `ngo_trust` has **no counterpart** in the pipeline enum (`sole_proprietor`, `partnership`, `private_public_ltd`, `smc`). **Descoped from this phase.** `isSupportedBusinessType()` in the adapter returns false for it, so NGO applications must bypass automated verification entirely until an NGO document set is authored upstream.

**7.5 — Bank account details are never verified.** `utils/iban.js` implements full MOD-97 validation but is imported by nothing on the verification path. Swich collects `settlement_account_number`, `settlement_bank_name`, `settlement_account_title`. If settlement-account validation is expected, it does not currently exist in either system.

**7.6 — Seven document types can never be type-verified.** `documentType.js` has markers for 11 types; `DocumentType` defines 18. `business_registration`, `form_d`, `form_1`, `letter_of_incorporation`, `registration_certificate`, `other` and the legacy `cnic*` variants always return `unknown`. `form_1` is notable — it is *required* for companies under 18 months, so the youngest companies' key statutory form is unverifiable.

**7.7 — Pre-existing security issues in the Swich backend.** Three hardcoded credentials (SQL Server user/password, SMTP app password, and a placeholder JWT secret default) have been **moved to environment variables** — see `Backend/.env.example`. `db.ts` and the JWT setup now refuse to start when their values are missing, rather than falling back to a default that could reach production unnoticed.

**These credentials must still be rotated.** They existed in plaintext on disk before this change, so changing where they are read from does not undo any prior exposure.

Still open: CORS is configured to reflect any origin (`send-kyc-email.ts:90-93`), which combined with `credentials: true` means any website can make authenticated requests on a logged-in merchant's behalf. Worth restricting to the known frontend origins.

---

## 8. Recommended sequencing

1. ~~Resolve §7.4 (required-docs mismatch)~~ — **done, §9.** Resolve §7.3 (Ollama hosting); it is a deployment decision and still blocks `pass` outcomes.
2. Stand up `ocr-portable/` on the Windows box; run its self-test. Prove OCR works in isolation before wiring anything.
3. ~~Build the config shim (§5.1)~~ — **done**, `Backend/kyc-integration/config.ts`. Storage adapter (§5.2) still to do.
4. Add the three SQL Server tables (§5.5) and repositories (§5.4).
5. Write the orchestrator (§5.6) mirroring §3 step for step.
6. Wire the trigger into `saveUploadedFiles`, results into the admin endpoint.
7. Surface findings in the admin panel.

Steps 2–5 are independently testable against the existing `demo/` and `sample_merchant/` fixtures, which is the cheapest way to confirm the ported logic still produces identical verdicts.

---

## 9. Implemented in this phase

NGO/Trust descoped. Combined slots split into one-file-one-type, per decision.

### Form slots (`Frontend/merchant-kyc-form.html`)

| Business type | Slots after change |
|---|---|
| sole_proprietor | `cnic_owner`, `ntn_sole`, `utility_sole` *(unchanged — already complete)* |
| partnership | `cnic_partners`, `partnership_deed`, **`form_c`** *(new)*, `ntn_partner`, `utility_partner` |
| pvt_public_ltd | `cnic_directors`, **`certificate_of_incorporation`** *(new)*, `moa`, **`aoa`** *(split from `moa`)*, `ntn_company`, `utility_company`, plus conditionally **`form_1`** or **`form_a`** + **`form_29`** *(split from `form_a_29`)* |

The partnership deed slot previously read "Registered partnership deed / copy of Form C" and the company slots bundled MOA+AOA and Form A+29. Those are now separate uploads, so each file carries exactly one document type.

### Conditional statutory forms

A `date_of_incorporation` field was added to the company section. `updateCompanyForms()` shows Form 1 for companies under 18 months and Form A + Form 29 otherwise, and **clears any file already picked for a form that no longer applies** — otherwise editing the date after uploading would silently submit a document that was never requested.

The age rule is an exact port of `isYoungCompany()`: the real 18-month **anniversary**, not average-month arithmetic, so a company incorporated exactly 18 months ago counts as established. Verified against the pipeline's own `formsForCompanyAge()` across 10 dates including both boundary sides — all agree.

A missing or invalid date resolves to the **established-company** branch (Form A + 29), matching the pipeline. The opposite fallback would let an application pass Swich's own check and then be hard-rejected upstream.

### Backend

- `date_of_incorporation` accepted at `/api/submit-kyc` and persisted to `kyc_applications.DateOfIncorporation`
- Exposed as `date_of_incorporation` on both admin list and detail endpoints
- `Backend/migrations/001_ocr_verification_schema.sql` — consolidated additive migration, **not yet applied**

### Adapter scaffolding (`Backend/kyc-integration/`)

- **`documentTypeMap.ts`** — slot→document-type map (now one-to-one), business-type map (`pvt_public_ltd`→`private_public_ltd`), Swich-side `REQUIRED_DOCUMENT_TYPES`, the age rule, and `documentTypeFromFileName()` which recovers a document's type from disk alone via the `${fieldname}-${safeName}` convention.
- **`config.ts`** — replaces the pipeline's `config/index.js`, which throws at import time without Supabase/Postgres env vars and therefore blocks reusing any pipeline module. Keeps all calibrated thresholds at their pipeline values, and adds the OCR timeout and concurrency cap the pipeline lacks (§7.1).

`REQUIRED_DOCUMENT_TYPES` is restated rather than imported, because Swich's type and slot names differ. **This is a deliberate duplication with a drift risk**: if a slot is added to the form, it must be added there in the same commit, or the engine will hard-reject on a document the form never asked for.

### Verified

Adapter logic cross-checked against the pipeline's imported `formsForCompanyAge()` (10 date cases, all agree) and filename→type resolution (correctly returns `null` for non-KYC files such as signed agreements). Form behaviour driven in-browser: conditional visibility across all three states, stale-file cleanup, and 7 validation cases covering each business type and both company ages — all pass.

### Phase 2 — OCR runtime

- **`ocr-portable/`** copied into the project so the deploy folder is self-contained. Source only; `.ocr-venv` is gitignored and must be rebuilt per machine. Added `setup.ps1`, since `setup.sh` is bash and this deploys to Windows/IIS.
- **`storage.ts`** — local-disk adapter replacing Supabase Storage. Recovers document type from the filename convention, versions resubmissions so the newest supersedes the original, skips non-KYC files (signed agreements, admin drafts), and refuses path traversal outside the uploads root.
- **`ocrService.ts`** — spawns the worker with three fixes over the pipeline: a timeout (it has none), a concurrency cap (~1–2 GB RSS per worker), and extension-by-content-sniffing. It also surfaces the worker's own error message, which the pipeline discards by checking the exit code before parsing stdout.
- **`repositories.ts`** + **`migrations/001_ocr_verification_schema.sql`** — `kyc_documents`, `kyc_verification_runs`, `kyc_ocr_results`, plus denormalised verdict columns on `kyc_applications`.

Verified: OCR on a real 14-page NTN (1,705 lines, 65s) with type detection returning `ok`; the storage adapter against all 9 real upload folders; the concurrency cap holding at 2 under 6 parallel requests; error surfacing on unreadable input; and a clean strict typecheck of every module against `@types/mssql`.

**Bug found in existing Swich code:** `saveUploadedFiles` builds resubmission names as `resubmit-${fieldname}-${Date.now()}${ext}`, and `ext` is empty when the original filename had none — `Frontend/uploads/A0850090-.../resubmit-ntn_sole-1783683292584` is a live example. Since `ocr_worker.py` picks its PDF-vs-image path from the suffix, those files would fail OCR. Worked around by sniffing magic bytes; worth fixing at the source too.

### Not done

- **The orchestrator** — nothing sequences OCR → type check → extract → validate → decide yet.
- **The trigger** — uploading still starts no verification.
- **Admin-panel display.**
- **Field extraction, validation and decisioning** — those pipeline modules have not been ported.
- **Ollama** — not deployed. Without it nothing can return `pass`.
- **The migrations have not been run**, and the SQL is the one part of this work never executed: no SQL Server was reachable from the development machine, and Docker was unavailable. `repositories.selfTest()` checks the tables exist; run it first.

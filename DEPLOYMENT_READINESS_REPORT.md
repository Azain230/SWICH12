# SWICH Merchant KYC — Deployment Readiness Report

> **Status:** Development → Deployment **planning** only. No code, config, or architecture was changed to produce this report.
> **Purpose:** Give another engineer (or an AI assistant) a complete, factual picture of the system so a *phased* deployment plan can be designed and reviewed before any deployment work begins.
> **Generated:** 2026-07-30 · **Repo:** `~/Desktop/KYC` (branch `main`)

Where a fact could not be confirmed from the codebase it is marked **Unknown – requires manual verification.**

---

## 1. High-Level System Overview

A compliance-first KYC/KYB platform that moves a merchant from application → live, agreement-backed payment-gateway account. Machine work (OCR + AI) does the first pass; humans adjudicate across role-based internal views.

| Component | What it is | Where it lives |
|---|---|---|
| **Merchant Portal** | Public, passwordless (magic-link) web app: apply, upload documents, track status, review agreement, submit integration | `Frontend/index.html`, `merchant-kyc-form.html`, `merchant-dashboard.html` (static HTML/JS) |
| **Internal Operations Portal** | Single RBAC-gated admin app for Compliance / Sales / Sales-Head / Legal / Account-Creation | `Frontend/admin-panel.html` |
| **Backend API** | Monolithic Express app (all REST endpoints, auth, workflow, orchestration) | `Backend/send-kyc-email.ts` |
| **OCR Pipeline** | Python worker: RapidOCR (PP-OCRv4 mobile → PP-OCRv5 server fallback), ONNX | `ocr-portable/ocr_worker.py`, invoked from `kyc-integration/ocrService.ts` |
| **AI Verification Engine** | LLM field extraction + rule/cross-doc validation + decision | `Backend/kyc-engine/` (vendored) + `Backend/kyc-integration/verificationService.ts`, `docExtraction.ts` |
| **Agreement Generation** | One-click merchant agreement `.docx` from a versioned template | `kyc-integration/agreementService.ts`, `Backend/templates/*.docx` (docxtemplater) |
| **Database** | System of record | **Target:** SQL Server. **Current:** local SQLite clone behind a T-SQL-compatible shim |
| **Google Drive** | Per-merchant document mirror | Apps Script Web App (`apps-script/Code.gs`) |
| **Google Sheets** | One-row-per-merchant reporting mirror | Same Apps Script Web App |
| **Background Services** | Verification, Google sync, agreement gen — all in-process, fire-and-forget | inside the Express process |

**Interaction flow (happy path):** Merchant submits → backend stores files + row → async OCR (Python) → LLM extraction (Ollama) → rule/cross-doc validation → verdict. Compliance approves → Sales prices → Sales-Head approves (auto-generates agreement) → merchant approves draft → Legal dispatches/uploads signed → merchant submits integration → Account Creation marks Live. Every step fires a fire-and-forget sync to Google Sheets + Drive.

```mermaid
flowchart LR
  subgraph Client["Static Frontend (HTML/JS)"]
    MP[Merchant Portal]
    AP[Ops/Sales/KYC Portal]
  end
  subgraph Server["Backend — Express monolith (tsx, no build)"]
    API[REST API + JWT/RBAC]
    VS[Verification orchestrator]
    AG[Agreement engine]
    SY[Google sync - fire&forget]
  end
  DB[("DB: SQL Server target /\nlocal SQLite shim now")]
  OCR["Python OCR worker\n(RapidOCR/ONNX)"]
  LLM["Ollama\n(llama3.2:3b local / Qwen3-14B via Colab)"]
  GAS["Apps Script Web App"]
  GD[("Google Drive")]
  GS[("Google Sheets")]
  SMTP["SMTP (nodemailer)"]

  MP <--> API
  AP <--> API
  API <--> DB
  API --> VS --> OCR
  VS --> LLM
  API --> AG
  API --> SY --> GAS
  GAS --> GD
  GAS --> GS
  API --> SMTP
```

---

## 2. Project Structure

```
~/Desktop/KYC/
├── Backend/                      # Node/Express backend (ESM, run via tsx — NO build step)
│   ├── send-kyc-email.ts         # ★ Monolithic entrypoint: all API routes, auth, workflow
│   ├── db.ts                     # DB engine selector (sqlite | mssql)
│   ├── db-sqlite.ts              # T-SQL-compatible shim over node:sqlite (local dev DB)
│   ├── kyc-engine/               # ★ VENDORED — do NOT modify. OCR field extraction + validation + decision
│   │   ├── services/             #   OllamaService, FieldExtractionService, ValidationService, DecisionService
│   │   ├── utils/                #   normalize (dates/addresses/fuzzy), documentType, fuzzy
│   │   ├── config/               #   thresholds, constants
│   │   └── middleware/           #   errors
│   ├── kyc-integration/          # ★ EDITABLE wrapper layer around the engine
│   │   ├── verificationService.ts#   orchestrates OCR → engine + wrapper extraction → validation → decision
│   │   ├── ocrService.ts         #   invokes the Python OCR worker
│   │   ├── docExtraction.ts      #   wrapper LLM extraction for MOA/AOA/incorporation/Form 29/Form A + date norm + UBO↔director check
│   │   ├── websiteService.ts     #   website crawl + policy/address checks
│   │   ├── googleSync.ts         #   builds payload + POSTs to Apps Script
│   │   ├── agreementService.ts   #   .docx generation
│   │   ├── repositories.ts / onboardingRepository.ts  # data access
│   │   ├── storage.ts, config.ts, documentTypeMap.ts, uboExcel.ts
│   ├── migrations/               # 8 T-SQL migration files (000–008)
│   ├── scripts/                  # clone-prod-to-local, reset-local-data, agreement schema/template
│   ├── templates/                # merchant-agreement-v1/v2 .docx
│   ├── data/                     # local SQLite DB (gitignored)
│   └── .env / .env.local / .env.production / .env.example
├── Frontend/                     # Static HTML/JS (no framework, no build)
│   ├── index.html                #   merchant email-entry / magic-link start
│   ├── merchant-kyc-form.html    #   multi-step application form
│   ├── merchant-dashboard.html   #   merchant status/agreement/integration
│   ├── admin-panel.html          #   internal RBAC portal (all departments)
│   ├── config.js                 #   BACKEND_URL (points at backend / tunnel)
│   ├── dev-sample-fill.js        #   ?dev=1 sample filler
│   └── uploads/                  #   uploaded documents on disk (gitignored)
├── apps-script/Code.gs           # Google Drive + Sheets Web App (deployed separately, "Anyone")
├── ocr-portable/                 # Python OCR worker + requirements + setup scripts (venv gitignored)
├── collab_qwen_model_runner.ipynb# Colab notebook to host Qwen 3 14B on a free GPU + tunnel
├── OCR-INTEGRATION-PLAN.md
├── KYC/  swich/                  # nested unrelated repos (gitignored) — not part of deployment
└── .gitignore / .vscode
```

**Shared libraries / notable modules:** `db-sqlite.ts` (the T-SQL→SQLite translation shim) and the `kyc-engine` (vendored, shared with the "old reference" backend — byte-identical) are the two most load-bearing pieces.

---

## 3. Current Architecture

| Layer | Implementation | Notes |
|---|---|---|
| **Frontend** | Static HTML + vanilla JS, no framework, **no build step** | Served locally by `python3 -m http.server 5500`; talks to `BACKEND_URL` in `config.js` |
| **Backend** | Single Express app in `send-kyc-email.ts`, **run directly via `tsx`** (no compile/`dist`) | ESM, `type: module`; JWT auth; RBAC enforced server-side per route |
| **Database** | `db.ts` selects engine by `DB_ENGINE`: `sqlite` (default now) via `db-sqlite.ts`, or `mssql` | Production SQL Server is **decommissioned / read-only**; app currently runs 100% on the local SQLite shim |
| **OCR** | Python `ocr_worker.py` (RapidOCR ONNX, two-tier) spawned per document | Requires a Python venv + `OCR_PORTABLE_DIR`/`PYTHON_BIN` configured |
| **AI** | Ollama HTTP API (`/api/generate`, `format:json`) | Model: `llama3.2:3b` locally (8 GB RAM ceiling) **or** `qwen3-fast` (Qwen 3 14B) via a Colab GPU cloudflared tunnel |
| **Background workers** | **None external.** OCR/verification/sync run in-process, async, fire-and-forget | No queue, no separate worker, no scheduler |
| **Storage** | Local filesystem `Frontend/uploads/<appId>/` (+ mirrored to Google Drive) | `UPLOADS_BASE_DIR` configurable |
| **Reporting** | Google Sheets (one upserted row per merchant) + CSV/Excel exports | Via Apps Script |

**Request flow:** Client → `BACKEND_URL` (currently a cloudflared tunnel → `localhost:8000`) → Express route → SQLite shim / filesystem → (async) OCR worker + Ollama + Apps Script. Responses return immediately; heavy work is fire-and-forget.

---

## 4. Environment & Dependencies

### Runtimes / local software
| Dependency | Version | Mandatory? | Notes |
|---|---|---|---|
| Node.js | v26.x observed (`package.json` `engines` is **empty** — no pin) | ✅ | Uses `node:sqlite` (built-in) → needs a recent Node |
| `tsx` | devDependency | ✅ | Runs TypeScript directly; **there is no build/`dist` output** |
| Python 3 | Unknown pin – requires manual verification | ✅ (for OCR) | Runs `ocr_worker.py`; needs a venv from `ocr-portable/requirements.txt` |
| Ollama | ≥ 0.32.5 observed | ✅ (for AI) | Local or remote via `OLLAMA_URL` |
| SQL Server | target only | ⚠️ | Not currently used; app runs on SQLite shim |
| `cloudflared` | for public demo access | Optional | Ephemeral quick tunnels (dev only) |

### Node dependencies
`express`, `cors`, `multer` (uploads), `jsonwebtoken` (auth), `nodemailer` (email), `mssql` (SQL Server driver), `docxtemplater` + `pizzip` (agreement docx). Dev: `tsx`.

### Python dependencies
`ocr-portable/requirements.txt` — RapidOCR / ONNX runtime stack (exact pins: see file).

### Environment variables (from `.env.example`, names only)
`DB_ENGINE, LOCAL_DB_PATH, DB_USER, DB_PASSWORD, DB_SERVER, DB_NAME, DB_ENCRYPT, DB_TRUST_SERVER_CERT, JWT_SECRET, FRONTEND_URL, PORT, SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD, ADMIN_EMAIL, LEGAL_EMAIL, FROM_EMAIL, FROM_NAME, UPLOADS_BASE_DIR, OCR_PORTABLE_DIR, PYTHON_BIN, OCR_WORKER_SCRIPT, OCR_LANG, OCR_TIMEOUT_MS, OCR_MAX_CONCURRENCY, OCR_AUTOFILL_THRESHOLD, OCR_MIN_CONFIDENCE, OLLAMA_URL, OLLAMA_MODEL, OLLAMA_TIMEOUT_MS, NAME_MATCH_THRESHOLD, ADDRESS_MATCH_THRESHOLD, KYC_LOG_LEVEL, NODE_ENV, GOOGLE_SYNC_ENABLED, GOOGLE_SCRIPT_URL, GOOGLE_SYNC_TIMEOUT_MS`

**Mandatory:** DB_*/DB_ENGINE, JWT_SECRET, PORT, UPLOADS_BASE_DIR, OCR_*, OLLAMA_URL/MODEL. **Optional/feature-gated:** SMTP_* (magic link / notifications), GOOGLE_* (Drive/Sheets sync). SMTP-off → console dev links; GOOGLE_SYNC_ENABLED=false → sync is a no-op.

---

## 5. Database Assessment

- **Engine today:** local **SQLite** file `Backend/data/kyc-local.db`, accessed through `db-sqlite.ts`, a shim that exposes the `mssql` API surface and translates T-SQL to SQLite at runtime. `DB_ENGINE=sqlite` is the default.
- **Target:** SQL Server (`mssql` driver present; `.env.production` exists). Production SQL Server is currently **decommissioned / read-only** and is never written by the app.
- **Tables (12):** `kyc_applications`, `kyc_ubo`, `kyc_poc`, `kyc_documents`, `kyc_ocr_results`, `kyc_verification_runs`, `sales_submissions`, `agreement_versions`, `audit_log`, `activity_log`, `admin_users`, `user_roles`.
- **Relationships:** `kyc_applications` is the parent aggregate; child tables FK to it. `audit_log`/`activity_log` are append-only. `user_roles` ↔ `admin_users`.
- **Migrations (8, T-SQL):** `000_create_database`, `001_base_schema`, `002_ocr_verification_schema`, `003_seed_admin`, `005_optimized_onboarding`, `006_agreement_automation`, `007_activity_log`, `008_session_columns`. **Note: `004` is absent** — Unknown whether intentionally skipped; requires manual verification.
- **Seed data:** `003_seed_admin.sql` seeds admin users/roles. Local dev also carries test merchants + a `dashboard.test@swich.local` superuser and role-scoped test accounts.
- **Migration strategy:** raw `.sql` files applied manually / via `scripts/*`. There is **no automated migration runner** wired into startup. **Deployment blocker:** migrations are T-SQL; the SQLite shim translates at query time but migrations were authored for SQL Server — a fresh production SQL Server needs these run in order, and a fresh SQLite needs an equivalent path (`clone-prod-to-local.ts` currently seeds local).

**Manual setup steps required:** create DB, run migrations 000→008 in order, seed admin. For local: `scripts/clone-prod-to-local.ts` / `reset-local-data.ts`.

---

## 6. External Integrations

| Integration | Purpose | Status | Auth | Local/Cloud | Sandbox/Prod | Config |
|---|---|---|---|---|---|---|
| **Google Drive** | Per-merchant document mirror (versioned, category subfolders) | ✅ Working (via Apps Script) | Apps Script runs as its owner; backend holds **no** Google creds | Cloud | Sandbox/personal account | `GOOGLE_SCRIPT_URL`, `GOOGLE_SYNC_ENABLED`; `PARENT_FOLDER_ID` Script Property |
| **Google Sheets** | One-row-per-merchant reporting mirror | ✅ Working | Same Web App | Cloud | Sandbox | `SHEET_ID` **baked into `Code.gs`** constant; tab `Applications` |
| **OCR (RapidOCR/ONNX)** | Text extraction from documents | ✅ Working (~80–85% conf) | n/a | Local (Python venv) | n/a | `OCR_PORTABLE_DIR`, `PYTHON_BIN`, `OCR_*` thresholds |
| **Ollama** | LLM host for field extraction | ⚠️ Works but host-dependent | none (open HTTP) | Local **or** remote tunnel | dev | `OLLAMA_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT_MS` |
| **Qwen 3 14B** (`qwen3-fast`) | High-quality extraction model | ⚠️ Runs only on external GPU (Colab) via ephemeral tunnel | none | Cloud (Colab T4) | dev | Colab notebook + cloudflared |
| **PaddleOCR/PP-OCR** | (the OCR models RapidOCR wraps) | ✅ via ONNX | n/a | Local | n/a | bundled in `ocr-portable` |
| **SMTP / Email** (`nodemailer`) | Magic link + notifications | ✅ Configured (dev SMTP) | SMTP user/pass | Cloud SMTP | dev | `SMTP_*`, `FROM_*`, `ADMIN_EMAIL`, `LEGAL_EMAIL` |
| **Apps Script Web App** | The bridge to Drive+Sheets | ✅ Deployed "Anyone" | URL-as-secret (+ optional `SHARED_SECRET`) | Cloud | dev | `/exec` URL in `GOOGLE_SCRIPT_URL` |

---

## 7. Background Services

All background work runs **in-process** inside the single Express process. There is **no external queue, worker, or scheduler.**

| Service | Trigger | Mechanism |
|---|---|---|
| **OCR + AI verification** | On merchant submit, on corrected re-submit, and on admin "Re-run OCR" (`POST /verify`) | `startVerification()` fire-and-forget; OCR = spawned Python; AI = Ollama HTTP; result written async |
| **Google sync (Sheets + Drive)** | Every workflow state change (submit, approve, sales, agreement, dispatch, signed, mark-live, …) | `syncGoogle()` fire-and-forget → POST to Apps Script (never blocks the request; idempotent upsert) |
| **Agreement generation** | Auto on Sales-Head approval; manual via Legal endpoint | `generateAgreementForApp()` (docxtemplater) synchronous within the request |
| **Report generation** | On demand from admin panel | CSV/Excel export (in-process; `uboExcel.ts` for the UBO export) |
| **Scheduled jobs / queues** | **None** | No cron, no queue processing |

**Resilience:** a process-level `uncaughtException`/`unhandledRejection` guard was added so a background socket error (e.g. the Google sync fetch) can't crash the whole server.

---

## 8. Configuration Audit (no secrets shown)

| File | Controls |
|---|---|
| `Backend/.env.example` | Documented template of every variable (safe to commit; `!.env.example` in `.gitignore`) |
| `Backend/.env.local` | Active **dev** config: `DB_ENGINE=sqlite`, `OLLAMA_URL/MODEL`, SMTP, Google sync URL, dev auth helpers |
| `Backend/.env` | Base overrides (loaded after `.env.local` per run command) |
| `Backend/.env.production` | Present but **Unknown contents – requires manual verification** (intended prod values) |
| `Backend/.env.local.serverdb.bak`, `.env.serverdb.bak` | Backups of the SQL-Server-pointed config |
| `Frontend/config.js` | `BACKEND_URL` the frontend calls (currently a cloudflared tunnel host) |
| `apps-script/Code.gs` | `SHEET_ID_DEFAULT` (target sheet), `PARENT_FOLDER_ID`/`SHEET_TAB`/`SHARED_SECRET` Script Properties |
| `.claude/launch.json` | Unknown/optional – requires manual verification |

Secrets present in `.env*` (gitignored): `JWT_SECRET`, `DB_PASSWORD`, `SMTP_PASSWORD`, `GOOGLE_SCRIPT_URL`. **Not exposed here.**

---

## 9. Current Deployment Status (per component)

| Component | Status | Explanation |
|---|---|---|
| Merchant Portal | **Functional, needs improvement** | Full flow works; static, no build/CDN, points at a tunnel URL |
| Ops/Sales/KYC Portal | **Functional, needs improvement** | RBAC works incl. new `kyc` reviewer role; static hosting |
| Auth (JWT) + RBAC | **Functional** | Server-side role checks per route; **passwords stored in plaintext** (see §10) |
| Backend API | **Functional but not production-hardened** | Monolith run via `tsx` (no build, no process manager, no HTTPS) |
| Database | **Partially implemented / Blocked for prod** | Runs only on local SQLite shim; SQL Server target decommissioned |
| OCR (RapidOCR) | **Functional** | Extracts reliably at ~80–85%; local Python dependency |
| AI extraction (engine + wrapper) | **Functional but host-blocked** | Logic works incl. MOA/AOA/incorporation/date-norm/UBO-director + newly added Form 29/Form A; **depends on a stable Ollama host** (see §10) |
| Agreement generation | **Functional** | Auto-gen + versioning + dispatch/signed workflow |
| Google Drive sync | **Functional** | Via Apps Script; documents copy on KYC approval |
| Google Sheets sync | **Functional** | One row per merchant, every step |
| Email (SMTP) | **Functional** | Magic link + notifications |
| Background/queue infra | **Not started** | In-process fire-and-forget only |
| Monitoring / logging aggregation | **Not started** | App logs to stdout; no aggregation/alerting |
| Backups / DR | **Not started** | No automated DB backup or recovery runbook |
| CI/CD / containerization | **Not started** | No Dockerfile, no pipeline, no build artifacts |
| Public hosting | **Not started (dev tunnels only)** | cloudflared quick tunnels, ephemeral |

---

## 10. Known Issues (by severity)

### 🔴 Critical / Deployment blockers
1. **No production database.** Production SQL Server is decommissioned/read-only; the app runs entirely on a local SQLite shim (`db-sqlite.ts`) that translates T-SQL at runtime. A production DB must be provisioned and migrations validated against it. (The shim has already needed fixes — e.g. a `--`-comment bug that made comment-bearing queries return 0 rows.)
2. **Plaintext passwords.** `admin_users.Password` is stored and compared in plaintext (login does `user.Password !== password`). Must be hashed before any real deployment.
3. **AI extraction depends on an external, unstable LLM host.** Locally the 8 GB dev machine can only run a weak 3B model; Qwen 3 14B runs on a **free Colab GPU via an ephemeral cloudflared tunnel** that disconnects (~90 min idle / ~12 h), poisons the Mac DNS cache on early probes, and **404s under VRAM contention** (T4 can't hold `qwen3:14b` + `qwen3-fast` together). No production LLM host exists. When the extractor is unreachable, every application routes to manual review.
4. **Public access via ephemeral tunnels.** No real domain, TLS/reverse proxy, or process manager. Not production-viable as-is.

### 🟠 High
5. **No build/deploy artifact.** Backend runs TypeScript directly via `tsx`; no compile, no `dist`, no container, no process supervisor.
6. **No migration runner.** Migrations are manual `.sql` files (and `004` is missing from the sequence — verify intent).
7. **`SHEET_ID` and `/exec` URL coupling.** Google target is a baked-in constant in `Code.gs` + a `/exec` URL that changes on new (vs. versioned) deployments — an operational footgun.
8. **In-process fire-and-forget background work.** OCR/verification/sync have no durability, retry queue, or backpressure; a crash loses in-flight work.

### 🟡 Medium
9. **macOS-specific run quirk:** backend must be launched from a non-Desktop dir (Desktop sandbox exec restriction). Local-only, but documents a fragile launch path.
10. **Vendored `kyc-engine` is off-limits.** All improvements go in the `kyc-integration` wrapper; the engine's Ollama call has a fixed 6000-char prompt cap and its own timeout.
11. **Address / document-classification edge cases.** Website-address matching was recently fixed; wrong-document detection for the incorporation slot is a known gap (queued). Form 29/Form A extraction was just added and **not yet reliably verified end-to-end** due to the LLM-host instability.

### Technical debt
- Monolithic `send-kyc-email.ts` (all routes in one file). No automated tests observed (**Unknown – requires manual verification**). Multiple `.env` backup files in the repo working tree.

---

## 11. Local Development Process

**Required software:** Node (recent, for `node:sqlite`), `tsx`, Python 3 + OCR venv, Ollama (local model pulled) **or** a reachable `OLLAMA_URL`, and `python3` http server for the frontend. `cloudflared` only for public demo.

**Startup order & commands:**
1. **Ollama** running with a model pulled (`ollama serve`; `OLLAMA_MODEL` present) — or a reachable remote `OLLAMA_URL`.
2. **OCR venv** available (`ocr-portable`), `OCR_PORTABLE_DIR`/`PYTHON_BIN` set.
3. **Backend** (must be started from a scratch dir on this Mac, `.env.local` before `.env`):
   ```bash
   cd <scratch-dir>
   PORT=8000 UPLOADS_BASE_DIR=<repo>/Frontend/uploads \
     <repo>/Backend/node_modules/.bin/tsx \
     --env-file=<repo>/Backend/.env.local --env-file=<repo>/Backend/.env \
     <repo>/Backend/send-kyc-email.ts
   ```
4. **Frontend:** `cd Frontend && python3 -m http.server 5500`
5. (Optional) `cloudflared tunnel --url http://localhost:8000` and `:5500` for public links; repoint `BACKEND_URL` in `Frontend/config.js`.

**Common startup failures:** Ollama down → all verifications go to manual review; wrong DB engine / missing SQLite file → data errors; running backend from Desktop → sandbox exec block; stale tunnel URL in `config.js` → frontend can't reach backend; fresh trycloudflare hostname probed too early → Mac DNS negative-cache (needs `dscacheutil -flushcache`).

---

## 12. Deployment Readiness Checklist

| Item | State | Note |
|---|---|---|
| Database ready | ❌ Not ready | Runs on local SQLite shim; no production DB provisioned |
| Migrations runnable in prod | ⚠️ Needs work | Manual `.sql`, no runner, `004` gap to verify |
| Environment variables configured | ⚠️ Needs work | `.env.production` exists but contents unverified |
| Google Drive integration | ✅ Ready | Working via Apps Script |
| Google Sheets integration | ✅ Ready | Working; `SHEET_ID` baked in |
| OCR working | ✅ Ready | RapidOCR ~80–85% |
| AI extraction working | ⚠️ Needs work | Logic works; **no stable production LLM host** |
| Authentication working | ⚠️ Needs work | JWT works; **plaintext passwords** |
| Role management working | ✅ Ready | RBAC incl. new KYC-reviewer role |
| File storage working | ⚠️ Needs work | Local FS + Drive; no cloud object store / shared FS |
| Logging configured | ⚠️ Needs work | stdout only; no aggregation |
| Error handling | ⚠️ Needs work | Guards + fail-safe manual review; no alerting |
| Monitoring / health checks | ❌ Not ready | None |
| Backups / DR | ❌ Not ready | None |
| HTTPS / reverse proxy / domain | ❌ Not ready | Dev tunnels only |
| Build artifact / container / CI | ❌ Not ready | Runs via `tsx`; no pipeline |
| Secrets management | ❌ Not ready | `.env` files + URL-as-secret |

---

## 13. Risks

| Risk | Type | Impact |
|---|---|---|
| Single Express process = single point of failure | Availability | A crash takes API + all in-process background work down |
| LLM host (Ollama/Colab) unstable & external | Dependency / SPOF | Extraction fails → mass manual review |
| Local-only database (SQLite shim) | Data / scalability | Not a production datastore; no HA, concurrency limits |
| Local filesystem for documents | Storage | Not shareable across instances; no redundancy |
| Manual deploy/migration/Google-config steps | Operational | Error-prone, no reproducibility |
| Plaintext passwords, URL-as-secret, open Ollama | Security | Credential exposure; unauthenticated model access |
| Ephemeral tunnels for public access | Availability/Security | Rotating URLs, no uptime guarantee, Cloudflare ToS |
| No monitoring / backups / alerting | Operability | Failures & data loss go unnoticed/unrecoverable |
| No automated tests observed | Quality | Regressions ship silently (**verify**) |

---

## 14. Recommended Deployment Phases (recommendations only — not implemented)

- **Phase 1 – Local Stabilization.** Hash passwords; pick & provision the production DB (SQL Server or a managed equivalent) and a repeatable migration path; decide the LLM hosting story (dedicated GPU host vs. accept small-model quality vs. managed API); remove `.env` backups from the tree; confirm the `004` migration gap.
- **Phase 2 – Internal Testing.** Containerize the backend (compile or pin `tsx`), add a process manager + health endpoint, move documents to a shared/object store, add structured logging.
- **Phase 3 – Integration Validation.** Harden Google Drive/Sheets (named tunnel/service auth, stable `/exec`), verify OCR+AI end-to-end against the chosen LLM host under load, validate migrations on the real DB.
- **Phase 4 – UAT.** Real domain + TLS + reverse proxy; role-based end-to-end runs with real merchant documents; backups + restore drill.
- **Phase 5 – Production Readiness.** Monitoring/alerting, DR runbook, secrets manager, CI/CD, scaling plan (queue for background work), security review.

---

## 15. Final Summary

**Overall deployment readiness: ≈ 35–40%.**
The *application logic* is broadly complete and demonstrable end-to-end (portals, OCR, AI extraction, agreements, Google sync, RBAC). The *operational and production-infrastructure layer is largely absent*, and the two foundations — a production database and a stable AI/LLM host — are not in place.

**Biggest deployment blockers**
1. No production database (running on a local SQLite shim; SQL Server decommissioned).
2. No stable production LLM host (Qwen only on an ephemeral free Colab GPU tunnel; local model too weak).
3. Plaintext passwords + no secrets management.
4. No build/host/TLS/monitoring/backup infrastructure (dev tunnels only).

**Highest-risk components:** the LLM host, the SQLite shim standing in for SQL Server, and local filesystem document storage.

**Quick wins:** hash passwords; wire an automated migration runner; add a `/health` endpoint + structured logging; remove `.env` backups from the tree; document the exact production `.env` set; pin Node/Python versions in `package.json`/README.

**Recommended next steps:** confirm the target production DB and LLM-hosting decisions (these gate everything else), then proceed to Phase 1 stabilization. This report is the factual baseline for that phased plan and should be reviewed before any deployment work begins.

---

*Prepared as a read-only audit. No code or configuration was modified. Items marked "Unknown – requires manual verification" should be confirmed by the owning engineer.*

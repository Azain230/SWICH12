/**
 * Config shim for the reused KYC-pipeline modules.
 *
 * The pipeline's own config/index.js calls required() at *import* time and throws
 * without SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and DATABASE_URL. Because nearly
 * every pipeline module imports it transitively, nothing can be reused until it is
 * replaced — which is why this file exists and why it is the first piece of the
 * adapter. It exposes the same shape, minus the Supabase and Postgres coupling.
 *
 * The threshold values below are NOT arbitrary defaults to be tuned casually: they
 * are what the pipeline was calibrated against. Changing one silently changes
 * verification outcomes for every merchant. Change them only with fixtures to prove
 * the new behaviour, and change them in the pipeline too so the two do not drift.
 */

import path from 'path';
import { fileURLToPath } from 'url';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// This package is ESM ("type": "module"), so import.meta.url is directly available.
// Deriving the directory from it rather than from process.cwd() matters: the app is
// started by IIS, whose working directory is not the project folder.
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Where the portable OCR bundle lives — `<project root>/ocr-portable`, i.e. two
 * levels up from this file (Backend/kyc-integration -> Backend -> project root).
 *
 * Run its setup script on the target machine (setup.sh on macOS/Linux, setup.ps1 on
 * Windows). Do NOT copy .ocr-venv between machines: it is compiled against a
 * specific OS, CPU architecture and Python version.
 */
const ocrRoot = process.env.OCR_PORTABLE_DIR || path.resolve(moduleDir, '..', '..', 'ocr-portable');

export const config = {
  ocr: {
    /**
     * Interpreter inside the OCR venv. Must be the venv's own python binary, not a
     * system python — that is what makes an unset PYTHONPATH harmless.
     * On Windows this is `<ocr-portable>\.ocr-venv\Scripts\python.exe`.
     */
    pythonBin: process.env.PYTHON_BIN
      || path.join(ocrRoot, '.ocr-venv', process.platform === 'win32' ? 'Scripts' : 'bin',
                   process.platform === 'win32' ? 'python.exe' : 'python'),

    script: process.env.OCR_WORKER_SCRIPT || path.join(ocrRoot, 'ocr_worker.py'),

    /** Accepted by the worker's CLI but never read by it. Kept for signature parity. */
    lang: process.env.OCR_LANG || 'en',

    /**
     * The pipeline spawns the worker with no timeout at all, so a hung OCR process
     * hangs the caller forever. We add one. A faint 15-page PDF can legitimately
     * take a couple of minutes, so do not set this low.
     */
    timeoutMs: num('OCR_TIMEOUT_MS', 600_000),

    /**
     * Concurrent OCR processes. Each loads ONNX models at roughly 1-2 GB RSS, and
     * the pipeline has no cap — it gets away with it only because it serialises
     * within a single merchant. Under real IIS concurrency an uncapped pool will
     * exhaust memory, so keep this small.
     */
    maxConcurrency: num('OCR_MAX_CONCURRENCY', 2),

    /** At or above this confidence an OCR value is trusted and auto-filled. */
    autofillThreshold: num('OCR_AUTOFILL_THRESHOLD', 0.95),

    /** Below this, a value is withheld entirely and the field goes to review. */
    minConfidence: num('OCR_MIN_CONFIDENCE', 0.60),
  },

  ollama: {
    /**
     * Field extraction REQUIRES this. OllamaService.extractFields throws when the
     * model is unreachable, which forces every application to manual_review with
     * confidence 0 — the pipeline never crashes without Ollama, but it can never
     * return `pass` either. Treat it as a hard deployment prerequisite.
     *
     * For Google Colab setup with Qwen 3 VL, set:
     *   OLLAMA_URL=https://your-ngrok-url.ngrok-free.dev
     *   OLLAMA_MODEL=qwen2-vl:11b
     */
    url: process.env.OLLAMA_URL || 'http://localhost:11434',
    model: process.env.OLLAMA_MODEL || 'llama3.2:3b',
    timeoutMs: num('OLLAMA_TIMEOUT_MS', 120_000),
  },

  thresholds: {
    /** Similarity at or above which two company/person names are the same. */
    nameMatch: num('NAME_MATCH_THRESHOLD', 0.85),
    /** Token overlap at or above which two addresses are the same. */
    addressMatch: num('ADDRESS_MATCH_THRESHOLD', 0.50),
  },

  uploads: {
    /**
     * Root of Swich's per-application upload directories. Resolved the same way
     * send-kyc-email.ts resolves UPLOADS_BASE_DIR so both agree on one location;
     * set UPLOADS_BASE_DIR explicitly in production rather than relying on probing.
     */
    baseDir: process.env.UPLOADS_BASE_DIR || '',
  },

  sync: {
    /**
     * Master switch for the Apps Script sync. When false it is a complete no-op —
     * no payload built, no request made — so the app behaves exactly as today.
     */
    enabled: process.env.GOOGLE_SYNC_ENABLED === 'true',

    /**
     * The Google Apps Script web-app /exec URL. The ONLY Google config the backend
     * needs — no credentials, no keys, no OAuth. Folder/sheet targeting lives in
     * the Apps Script itself.
     */
    scriptUrl: process.env.GOOGLE_SCRIPT_URL || '',

    /** Abort the POST after this long. Base64 payloads can be large; be generous. */
    timeoutMs: num('GOOGLE_SYNC_TIMEOUT_MS', 120_000),
  },
} as const;

export type KycConfig = typeof config;

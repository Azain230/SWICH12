/**
 * OCR execution: spawn the Python worker, get JSON back.
 *
 * Ported from the pipeline's OcrService with three deliberate changes, each fixing
 * something that would bite under IIS concurrency:
 *
 *  1. A timeout. The pipeline spawns with none at all, so a hung worker hangs the
 *     caller forever.
 *  2. A concurrency cap. Each worker holds ~1-2 GB RSS while ONNX models are loaded.
 *     The pipeline gets away with no cap only because it serialises within a single
 *     merchant; N concurrent verifications would spawn N workers.
 *  3. Extension by content sniffing rather than filename. ocr_worker.py chooses its
 *     PDF-vs-image path from the file suffix, and saveUploadedFiles() produces
 *     extensionless names for resubmissions whose original had no extension
 *     (`resubmit-${fieldname}-${Date.now()}${ext}` with an empty ext). Those files
 *     would otherwise be handed to PIL as `.bin` and fail.
 *
 * It also surfaces the worker's own error message, which the pipeline discards: the
 * worker writes {ok:false, error} to stdout AND exits non-zero, so rejecting on the
 * exit code before parsing stdout loses the only useful diagnostic.
 */

import { spawn } from 'child_process';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { config } from './config.js';

export interface OcrLine {
  text: string;
  confidence: number | null;
  bbox: [number, number, number, number] | null;
}

export interface OcrPage {
  page: number;
  lines: OcrLine[];
}

export interface OcrResult {
  ok: true;
  engine: string;
  pages: OcrPage[];
  full_text: string;
}

export class OcrError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = 'OcrError';
  }
}

/**
 * Pick the temp-file extension from the bytes, not the name.
 *
 * ocr_worker.py branches on the suffix (`lower.endswith(".pdf")`), so getting this
 * wrong silently routes a PDF into the image path.
 */
export function extensionForBuffer(buffer: Buffer, fallbackName = ''): string {
  if (buffer.length >= 4) {
    if (buffer.subarray(0, 4).toString('latin1') === '%PDF') return '.pdf';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  }
  const ext = path.extname(fallbackName).toLowerCase();
  return ['.pdf', '.png', '.jpg', '.jpeg'].includes(ext) ? ext : '.bin';
}

/**
 * Minimal FIFO semaphore. A queue is the right shape here rather than rejecting
 * over-limit calls: verification is already asynchronous, so waiting is fine and
 * dropping work is not.
 */
class Semaphore {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) { this.active += 1; return; }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
  }

  release(): void {
    this.active -= 1;
    const next = this.waiting.shift();
    if (next) next();
  }

  get stats() { return { active: this.active, queued: this.waiting.length }; }
}

const semaphore = new Semaphore(Math.max(1, config.ocr.maxConcurrency));

export function ocrConcurrencyStats() { return semaphore.stats; }

/** Run the worker against a path already on disk. */
export function runWorker(filePath: string): Promise<OcrResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(config.ocr.pythonBin, [config.ocr.script, filePath, config.ocr.lang]);

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    // setEncoding, not string concatenation of Buffers: OCR text is UTF-8 and a
    // multi-byte sequence split across a chunk boundary would otherwise corrupt.
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, config.ocr.timeoutMs);

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new OcrError(
        `OCR worker failed to start: ${err.message}`,
        `Check PYTHON_BIN (${config.ocr.pythonBin}) — run ocr-portable/setup.sh or setup.ps1.`,
      ));
    });

    proc.on('close', (code) => {
      clearTimeout(timer);

      if (timedOut) {
        return reject(new OcrError(`OCR timed out after ${config.ocr.timeoutMs}ms`, filePath));
      }

      // Parse stdout FIRST. The worker reports its own failures as JSON there while
      // also exiting non-zero, so checking the code first throws away the message.
      let parsed: any = null;
      if (stdout.trim()) {
        try { parsed = JSON.parse(stdout); } catch { /* fall through to code handling */ }
      }

      if (parsed && parsed.ok === false) {
        return reject(new OcrError(`OCR failed: ${parsed.error || 'unknown error'}`, stderr.slice(-500)));
      }
      if (code !== 0) {
        return reject(new OcrError(`OCR worker exited ${code}`, stderr.slice(-500) || '(no stderr)'));
      }
      if (!parsed) {
        return reject(new OcrError('OCR worker returned invalid JSON', stdout.slice(0, 300)));
      }
      resolve(parsed as OcrResult);
    });
  });
}

/**
 * OCR a document's bytes. Concurrency-capped and timed out.
 *
 * Takes a Buffer rather than a path so callers are not forced to expose their
 * storage layout, matching the pipeline's signature.
 */
export async function extract(buffer: Buffer, opts: { fileName?: string } = {}): Promise<OcrResult> {
  await semaphore.acquire();
  let dir: string | null = null;
  try {
    dir = await mkdtemp(path.join(tmpdir(), 'swich-ocr-'));
    const file = path.join(dir, `doc${extensionForBuffer(buffer, opts.fileName)}`);
    await writeFile(file, buffer);
    return await runWorker(file);
  } finally {
    // Remove the whole directory, not just the file — the pipeline unlinks only the
    // file and leaks an empty temp dir per call.
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    semaphore.release();
  }
}

/** Mean per-line confidence as a 0-100 value, or null when the doc yielded no lines. */
export function meanLineConfidence(ocr: OcrResult): number | null {
  const scores = ocr.pages.flatMap((p) => p.lines.map((l) => l.confidence)).filter((c): c is number => typeof c === 'number');
  if (!scores.length) return null;
  return Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10000) / 100;
}

/**
 * Strip bounding boxes before persisting. They are only useful for highlighting in a
 * viewer, and they dominate the payload size of the cached JSON.
 */
export function leanOcr(ocr: OcrResult) {
  return {
    engine: ocr.engine,
    full_text: ocr.full_text,
    pages: ocr.pages.map((p) => ({ page: p.page, lines: p.lines.map((l) => ({ text: l.text, confidence: l.confidence })) })),
  };
}

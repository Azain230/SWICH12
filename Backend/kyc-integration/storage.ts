/**
 * Local-disk storage adapter.
 *
 * Replaces the pipeline's StorageService, which reads from Supabase Storage. Swich
 * already has the bytes on local disk under uploads/<applicationId>/, so this
 * *removes* a network round trip rather than adding one.
 *
 * The naming convention written by saveUploadedFiles() in send-kyc-email.ts is the
 * only source of truth for a document's type:
 *
 *   first submission   `${fieldname}-${safeName}`
 *   resubmission       `resubmit-${fieldname}-${Date.now()}${ext}`
 *
 * so a document's slot — and therefore its pipeline document type — is recoverable
 * from the filename alone, with no database lookup.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { documentTypeFromFileName, slotFromFileName, type PipelineDocumentType } from './documentTypeMap.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the uploads root the same way send-kyc-email.ts does, so both agree on
 * one location. Probing exists to support the differing server and local layouts;
 * set UPLOADS_BASE_DIR explicitly in production rather than relying on it.
 */
export function resolveUploadsBaseDir(): string {
  if (process.env.UPLOADS_BASE_DIR) return process.env.UPLOADS_BASE_DIR;

  const backendDir = path.resolve(moduleDir, '..');
  const serverPath = path.resolve(backendDir, '../SwichKYC/uploads');
  const localPath = path.resolve(backendDir, '../Frontend/uploads');

  if (fs.existsSync(path.resolve(backendDir, '../SwichKYC'))) return serverPath;
  if (fs.existsSync(path.resolve(backendDir, '../Frontend'))) return localPath;
  return path.resolve(backendDir, 'uploads');
}

export interface StoredDocument {
  /** Swich upload slot, e.g. `ntn_company`. */
  slot: string;
  /** Pipeline document type, e.g. `ntn`. */
  documentType: PipelineDocumentType;
  /** Name as stored on disk. */
  fileName: string;
  /** Absolute path. */
  filePath: string;
  /** Path relative to the uploads root — what gets persisted, so the row survives a move. */
  relativePath: string;
  size: number;
  mimeType: string;
  /** 1 for an original upload; incremented for each resubmission of the same slot. */
  version: number;
  /** Milliseconds since epoch parsed from a resubmission filename, else file mtime. */
  uploadedAt: Date;
}

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

/** OCR handles these. Anything else is stored but cannot be read. */
export const OCR_READABLE_EXTENSIONS = Object.freeze(['.pdf', '.jpg', '.jpeg', '.png']);

export function isOcrReadable(fileName: string): boolean {
  return OCR_READABLE_EXTENSIONS.includes(path.extname(fileName).toLowerCase());
}

/** Resubmissions carry their upload time in the filename; originals do not. */
function resubmitTimestamp(fileName: string): number | null {
  const m = fileName.match(/^resubmit-.+-(\d{10,})(?:\.[^.]+)?$/);
  return m ? Number(m[1]) : null;
}

/**
 * Every KYC document for an application, newest version of each slot last.
 *
 * Files that are not merchant uploads — signed agreements, admin-uploaded drafts —
 * return a null slot and are skipped rather than guessed at.
 */
export function listDocuments(applicationId: string, baseDir = resolveUploadsBaseDir()): StoredDocument[] {
  const appDir = path.join(baseDir, applicationId);
  if (!fs.existsSync(appDir)) return [];

  const bySlot = new Map<string, StoredDocument[]>();

  for (const fileName of fs.readdirSync(appDir)) {
    const filePath = path.join(appDir, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue; // vanished between readdir and stat
    }
    if (!stat.isFile()) continue;

    const slot = slotFromFileName(fileName);
    const documentType = documentTypeFromFileName(fileName);
    if (!slot || !documentType) continue; // not a merchant KYC upload

    const ts = resubmitTimestamp(fileName);
    const doc: StoredDocument = {
      slot,
      documentType,
      fileName,
      filePath,
      relativePath: path.join(applicationId, fileName),
      size: stat.size,
      mimeType: MIME_BY_EXT[path.extname(fileName).toLowerCase()] || 'application/octet-stream',
      version: 1,
      uploadedAt: ts ? new Date(ts) : stat.mtime,
    };

    const list = bySlot.get(slot) || [];
    list.push(doc);
    bySlot.set(slot, list);
  }

  // Version within each slot by upload time, so a resubmitted document supersedes
  // the original rather than appearing twice.
  const out: StoredDocument[] = [];
  for (const docs of bySlot.values()) {
    docs.sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime());
    docs.forEach((d, i) => { d.version = i + 1; });
    out.push(...docs);
  }
  return out;
}

/** Only the newest version of each slot — what a verification run should read. */
export function listLatestDocuments(applicationId: string, baseDir = resolveUploadsBaseDir()): StoredDocument[] {
  const latest = new Map<string, StoredDocument>();
  for (const doc of listDocuments(applicationId, baseDir)) {
    const current = latest.get(doc.slot);
    if (!current || doc.version > current.version) latest.set(doc.slot, doc);
  }
  return [...latest.values()];
}

/** Read a document's bytes. Paths are resolved under the uploads root only. */
export function readDocument(relativePath: string, baseDir = resolveUploadsBaseDir()): Buffer {
  const full = path.resolve(baseDir, relativePath);
  // Containment check: a relativePath sourced from user input must never escape the
  // uploads root via `..`. Cheap to enforce, and the failure mode is arbitrary file read.
  const root = path.resolve(baseDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Refusing to read outside the uploads directory: ${relativePath}`);
  }
  return fs.readFileSync(full);
}

/**
 * SHA-256 of the bytes. This is the OCR cache key, not just an integrity check:
 * OCR is deterministic for identical input, so hashing lets the same file uploaded
 * into two slots be read once instead of twice.
 */
export function sha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

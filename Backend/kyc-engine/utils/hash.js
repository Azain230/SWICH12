import { createHash } from 'node:crypto';

/** SHA-256 hex digest of a buffer — stored on each document for dedupe/integrity. */
export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

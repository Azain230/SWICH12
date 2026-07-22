/**
 * Drop-in replacement for the KYC pipeline's config/index.js.
 *
 * The original calls required() at import time and throws without SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY and DATABASE_URL. Every service imports it transitively,
 * so nothing in this engine can load until it is replaced — Swich uses SQL Server
 * and local disk and has none of those variables.
 *
 * This re-exports the Swich config shim in the exact shape the pipeline modules
 * read, so their source stays byte-identical to upstream and can be re-copied when
 * the pipeline changes.
 *
 * Values live in ../../kyc-integration/config.ts — deliberately one definition, so
 * the thresholds the engine uses and the ones the integration reports cannot drift.
 */

import { config as swichConfig } from '../../kyc-integration/config.js';

export const config = {
  ocr: {
    autofillThreshold: swichConfig.ocr.autofillThreshold,
    minConfidence: swichConfig.ocr.minConfidence,
    engineName: 'rapidocr-v4mobile+v5server',
    lang: swichConfig.ocr.lang,
  },
  ollama: {
    url: swichConfig.ollama.url,
    model: swichConfig.ollama.model,
    timeoutMs: swichConfig.ollama.timeoutMs,
  },
  thresholds: {
    nameMatch: swichConfig.thresholds.nameMatch,
    addressMatch: swichConfig.thresholds.addressMatch,
  },
  // Present so any stray reference resolves rather than throwing on undefined.
  // Swich reads documents from local disk; nothing here should reach Supabase.
  supabase: { url: '', serviceRoleKey: '', documentsBucket: '' },
  env: process.env.NODE_ENV || 'development',
};

export default config;

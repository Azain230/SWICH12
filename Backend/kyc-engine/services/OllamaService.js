// Ollama client — the final decision AI. Runs locally over HTTP (no rate limits,
// unlike a hosted API). Given the structured validation summary it returns a
// PASS | MANUAL REVIEW | REJECT with confidence and reason.
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { AppError, ExtractorUnavailableError } from '../middleware/errors.js';

const SYSTEM = `You are a KYC decision engine for a payments company onboarding \
merchants. You receive a STRUCTURED validation summary (document checks, field \
comparisons, website compliance) and must return a final decision. Be strict and \
factual. Never invent findings. Respond with ONLY a JSON object:
{"decision":"PASS"|"MANUAL_REVIEW"|"REJECT","confidence":0-100,"reason":"short explanation"}
Rules: any missing mandatory document, missing website policy, or a company/NTN/\
director/partner mismatch => REJECT. Unreadable or low-confidence OCR => \
MANUAL_REVIEW. Otherwise PASS.`;

export const OllamaService = {
  modelName() { return `ollama:${config.ollama.model}`; },

  async decide(validationSummary) {
    const prompt = `${SYSTEM}\n\nVALIDATION SUMMARY:\n${JSON.stringify(validationSummary, null, 2)}`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), config.ollama.timeoutMs);
    try {
      const res = await fetch(`${config.ollama.url}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          model: config.ollama.model, prompt, stream: false, format: 'json',
          options: { temperature: 0 },
        }),
      });
      if (!res.ok) throw new AppError(`Ollama HTTP ${res.status}`, 502);
      const data = await res.json();
      return normalize(JSON.parse(data.response));
    } catch (err) {
      logger.error({ err }, 'Ollama decision failed');
      // Fail safe: if the model is unreachable, do NOT auto-pass — force review.
      return { decision: 'MANUAL_REVIEW', confidence: 0,
        reason: `AI decision unavailable (${err.message}); routed to manual review.` };
    } finally { clearTimeout(t); }
  },

  /**
   * Extract a set of fields from one document's OCR text. Returns { key: value|null }.
   *
   * THROWS ExtractorUnavailableError when the model could not be reached, timed out,
   * or returned something unparseable. It must never return `{}` for a failure: an
   * empty result is indistinguishable from "this card genuinely has no father name",
   * and that ambiguity is exactly what silently emptied father_name / date_of_birth /
   * issue_date / expiry_date on real merchants while regex- and rule-derived fields
   * kept populating — so the run looked healthy and the merchant was rejected on
   * partial data. Callers must fail SAFE (manual review), as decide() does.
   *
   * One retry, because a cold model load can blow the first timeout; a second failure
   * means the extractor is genuinely unavailable.
   */
  async extractFields(text, fields) {
    const list = fields.map((f) => `- "${f.key}": ${f.desc}`).join('\n');
    const keys = fields.map((f) => f.key).join(', ');
    const prompt = `${EXTRACT_SYSTEM}\n\nExtract these fields:\n${list}\n\n`
      + `Return ONLY a JSON object with exactly these keys: ${keys}. `
      + `Use null for any field not clearly present.\n\nDOCUMENT TEXT (OCR):\n${String(text).slice(0, 6000)}`;

    let lastErr;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), config.ollama.timeoutMs);
      try {
        const url = `${config.ollama.url}/api/generate`;
        console.log(`[DEBUG] Ollama extraction attempt ${attempt}: calling ${url} with model ${config.ollama.model}`);
        const res = await fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
          body: JSON.stringify({ model: config.ollama.model, prompt, stream: false, format: 'json', options: { temperature: 0 } }),
        });
        console.log(`[DEBUG] Ollama response: HTTP ${res.status}`);
        if (!res.ok) throw new AppError(`Ollama HTTP ${res.status}`, 502);
        const data = await res.json();
        const parsed = JSON.parse(data.response);
        // A live model that answered with valid JSON but no object (e.g. `null`) has
        // genuinely found nothing — that is a real, empty result, not an outage.
        return (parsed && typeof parsed === 'object') ? parsed : {};
      } catch (err) {
        lastErr = err;
        logger.warn({ err, attempt }, `Ollama field extraction attempt ${attempt}/2 failed`);
      } finally { clearTimeout(t); }
    }
    logger.error({ err: lastErr }, 'Ollama field extraction unavailable after retry');
    throw new ExtractorUnavailableError(lastErr?.message || 'unknown error');
  },
};

const EXTRACT_SYSTEM = `You extract KYC fields from the OCR text of a Pakistani \
identity or registration document. The text may contain OCR errors. Rules: return \
ONLY a valid JSON object; do NOT invent values; use null when a field is not \
clearly present; NEVER return a field's label (e.g. "Father Name", "CUIN") as its \
value. Copy names, dates, and numbers exactly as printed, fixing only obvious OCR \
artifacts. Do not reformat numbers.`;

function normalize(obj) {
  const d = String(obj.decision || '').toUpperCase().replace(/\s+/g, '_');
  const decision = ['PASS', 'MANUAL_REVIEW', 'REJECT'].includes(d) ? d : 'MANUAL_REVIEW';
  return {
    decision,
    confidence: Math.max(0, Math.min(100, Number(obj.confidence) || 0)),
    reason: String(obj.reason || '').slice(0, 1000),
  };
}

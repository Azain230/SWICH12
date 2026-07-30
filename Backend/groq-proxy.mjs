/**
 * Ollama→Groq adapter.
 *
 * The KYC engine + wrapper call an Ollama server at `${OLLAMA_URL}/api/generate`
 * with { model, prompt, format:'json', options:{temperature} }. This tiny proxy
 * speaks that same Ollama shape but forwards to Groq's OpenAI-compatible API, so
 * NOTHING in the engine has to change — just set OLLAMA_URL to this proxy.
 *
 * Run:  GROQ_API_KEY=... node groq-proxy.mjs
 * Env:
 *   GROQ_API_KEY   (required)
 *   GROQ_MODEL     (default: llama-3.3-70b-versatile)
 *   PROXY_PORT     (default: 11500)
 */
import http from 'node:http';

const PORT = Number(process.env.PROXY_PORT || 11500);
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
const API_KEY = process.env.GROQ_API_KEY;

if (!API_KEY) { console.error('❌ GROQ_API_KEY is required'); process.exit(1); }

function readBody(req) {
  return new Promise((resolve) => {
    let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => resolve(d));
  });
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = req.url || '';

  // Health/inventory endpoints so the app's probes succeed.
  if (req.method === 'GET' && url.startsWith('/api/tags')) {
    return send(res, 200, { models: [{ name: 'qwen-kyc:latest', model: 'qwen-kyc' }] });
  }
  if (req.method === 'GET' && (url.startsWith('/api/version') || url === '/')) {
    return send(res, 200, { version: 'groq-proxy-1.0', backend: GROQ_MODEL });
  }

  // The one that matters: Ollama-style generate → Groq chat completion.
  if (req.method === 'POST' && url.startsWith('/api/generate')) {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const wantJson = body.format === 'json';
      const temperature = body?.options?.temperature ?? 0;

      const messages = [];
      if (wantJson) {
        messages.push({ role: 'system', content: 'You extract fields and reply ONLY with a valid JSON object. No prose, no markdown.' });
      }
      messages.push({ role: 'user', content: String(body.prompt || '') });

      const groqReq = {
        model: GROQ_MODEL,
        messages,
        temperature,
        max_tokens: 2048,
        ...(wantJson ? { response_format: { type: 'json_object' } } : {}),
      };

      const r = await fetch(GROQ_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify(groqReq),
        signal: AbortSignal.timeout(60000),
      });

      if (!r.ok) {
        const errText = await r.text().catch(() => '');
        console.error(`[groq] ${r.status} ${errText.slice(0, 200)}`);
        // Surface as a non-200 so the engine's retry/looks-unavailable path triggers.
        return send(res, r.status === 429 ? 503 : 502, { error: `groq ${r.status}` });
      }

      const data = await r.json();
      const content = data?.choices?.[0]?.message?.content ?? '';
      // Mimic Ollama's /api/generate response shape.
      return send(res, 200, {
        model: body.model || 'qwen-kyc',
        response: content,
        done: true,
      });
    } catch (e) {
      console.error('[groq] proxy error:', e?.message || e);
      return send(res, 502, { error: String(e?.message || e) });
    }
  }

  send(res, 404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`✅ Ollama→Groq proxy on http://localhost:${PORT}  (model: ${GROQ_MODEL})`);
});

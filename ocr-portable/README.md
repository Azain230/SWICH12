# Portable OCR bundle

Local, offline document OCR. Extracted from the SWICH merchant-KYC backend so other
portals can reuse it. Copy this folder into your project, run `setup.sh`, and call the
worker as a subprocess.

Nothing leaves the machine: no cloud API, no keys, no per-page cost, no rate limits.
CPU-only — no GPU required.

---

## Install

**macOS / Linux**
```bash
./setup.sh              # or: ./setup.sh python3.11
```

**Windows** (the Swich KYC deployment target — IIS)
```powershell
.\setup.ps1             # or: .\setup.ps1 python3.11
```
If PowerShell blocks the script, run once in the same session:
`Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`

Both scripts do the same three things: check for poppler, build `.ocr-venv`, and
finish with a real OCR self-test. The only structural difference is that Windows
puts the interpreter in `.ocr-venv\Scripts\` rather than `.ocr-venv/bin/`.

After setup, point the Node backend at the interpreter in `Backend/.env`:
```
PYTHON_BIN=<absolute path printed by the setup script>
```
It is optional — `Backend/kyc-integration/config.ts` derives the same path from
this folder's location — but setting it explicitly avoids surprises if the bundle
is ever moved.

`setup.sh` checks for poppler, builds `.ocr-venv`, installs the pinned requirements, and
finishes by running a **real OCR self-test**. If the self-test fails, do not ship it.

**Do not copy `.ocr-venv` between machines.** It is compiled against a specific OS, CPU
architecture and Python version. Always rebuild on the target — that is what
`requirements.txt` is for.

### System dependency: poppler

`pdf2image` shells out to poppler's `pdftoppm` to rasterise PDFs. It is **not** installed
by pip.

| Platform | Command |
|---|---|
| macOS | `brew install poppler` |
| Debian / Ubuntu | `sudo apt-get install -y poppler-utils` |
| RHEL / Fedora | `sudo dnf install -y poppler-utils` |
| Alpine | `apk add poppler-utils` |

Without it **PDFs fail while images still succeed** — a partial failure that is easy to
misdiagnose, which is why `setup.sh` refuses to continue without it.

---

## Interface

Language-neutral by design: a subprocess with a file path in, JSON on stdout.

```bash
.ocr-venv/bin/python ocr_worker.py <path-to-file> [lang]
```

- `path` — `.pdf`, `.jpg`, `.jpeg`, `.png`
- `lang` — optional, defaults to `en`
- **stdout** — one JSON object, nothing else
- **stderr** — all logging and library chatter
- exit code — `0` success, non-zero failure

> The worker redirects Python's `sys.stdout` to stderr on startup precisely so model and
> ONNX runtime chatter can never corrupt the JSON channel. **Parse stdout only.**

### Response

```jsonc
{
  "ok": true,
  "engine": "rapidocr-v4mobile+v5server",
  "pages": [
    {
      "page": 1,
      "lines": [
        { "text": "PAKISTAN National Identity Card", "confidence": 0.9421, "bbox": [x, y, w, h] }
      ]
    }
  ],
  "full_text": "every line, newline-joined"
}
```

On failure: `{ "ok": false, "error": "..." }` with a non-zero exit code.

`confidence` is the model's per-line recognition score, `0..1` (may be `null` if the
model returns none). `bbox` is `[x, y, width, height]` in pixels, or `null`.

**Check `ok` — do not rely on the exit code alone**, and treat a non-zero exit, invalid
JSON, and `ok:false` as three distinct failures worth logging differently.

---

## Integration

### Any language (the contract)

Spawn the process, capture stdout, parse JSON. Give it a **timeout** — a faint 15-page
PDF can take a couple of minutes.

### Node.js

```js
import { spawn } from 'node:child_process';

function ocr(filePath, { python, worker, lang = 'en', timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(python, [worker, filePath, lang]);
    let out = '', err = '';
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('OCR timed out')); }, timeoutMs);
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });     // logs only — never parsed
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`OCR exit ${code}: ${err.slice(0, 500)}`));
      try {
        const json = JSON.parse(out);
        return json.ok ? resolve(json) : reject(new Error(json.error || 'OCR reported failure'));
      } catch { reject(new Error('OCR returned invalid JSON')); }
    });
  });
}
```

### Python

Import it directly and skip the subprocess boundary:

```python
import sys; sys.path.insert(0, '/path/to/ocr-portable')
import ocr_worker                      # then call its helpers
```
Simpler is to keep the subprocess call — it isolates OCR crashes and native-library
segfaults from your application process, which is why the KYC backend does it that way.

### PHP / shell / anything else

```bash
.ocr-venv/bin/python ocr_worker.py invoice.pdf | jq -r '.full_text'
```

---

## How it works

**Adaptive two-tier**, chosen per page:

1. **Primary — PP-OCRv4 mobile** (`rapidocr_onnxruntime`). ~1–2 s/page, and in testing the
   most accurate on clean printed digits, which matters most for ID and tax numbers.
2. **Fallback — PP-OCRv5 server** (`rapidocr`). ~6–9 s/page. Runs **only** when the primary
   pass returns fewer than `FAINT_BOX_THRESHOLD` (6) text boxes — the signature of a faint
   photocopy the mobile model reads almost nothing on. Whichever pass reads more text wins.

So ordinary documents stay fast, and degraded scans still get read. The fallback is
best-effort: if it throws, the primary result is kept rather than failing the page.

### Tuning (top of `ocr_worker.py`)

| Constant | Default | Effect |
|---|---|---|
| `RASTER_DPI` | `300` | PDF rasterisation. Lower is faster and less accurate; 300 suits ID cards and stamped documents. |
| `MAX_PAGES` | `15` | Hard cap per document. Guards against a 200-page PDF hanging a request. |
| `FAINT_BOX_THRESHOLD` | `6` | Below this many boxes, retry the page with the heavy model. Raise it to catch more faint pages at the cost of speed. |

---

## Operational notes

- **Memory** — the server fallback model is the heavy one. Budget ~1–2 GB RSS per
  concurrent worker; do not run unbounded parallel OCR on a small instance.
- **Concurrency** — one process per document. Use a queue with a small worker pool
  rather than spawning per request.
- **Cold start** — the first call in a process loads models (a few seconds). The KYC
  backend spawns per document and accepts that; a long-lived service should keep the
  process warm.
- **Cache by file hash.** OCR is deterministic for identical bytes, so hashing the file
  and caching the JSON avoids re-processing entirely. In the KYC backend this turned
  re-verification from multi-second into instant.
- **Disk** — ~550 MB for the venv, of which ~250 MB is ONNX model weights (bundled, so
  it runs air-gapped).

## Licences

`onnxruntime` MIT · `rapidocr-onnxruntime` Apache-2.0 · `opencv-python` Apache-2.0 ·
`pdf2image` MIT · models derive from PaddleOCR (Apache-2.0).

⚠ The `rapidocr` 3.9.1 package declares **no licence** in its metadata. Verify it
directly before commercial deployment rather than assuming it matches its sibling.

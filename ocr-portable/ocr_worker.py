#!/usr/bin/env python3
"""
RapidOCR worker — ADAPTIVE two-tier. Emits the same JSON contract as the other
workers, so the Node OcrService is unchanged; PADDLE_OCR_SCRIPT in .env points here.

Two engines, chosen per page:
  • PRIMARY — PP-OCRv4 MOBILE (rapidocr_onnxruntime). Fast (~1–2s/page) and, on
    tests, the MOST ACCURATE on clean CNIC digits (the critical field for matching).
  • FALLBACK — PP-OCRv5 SERVER (rapidocr). Heavier (~6–9s/page) but reads FAINT
    photocopies the mobile model returns almost nothing on. Used ONLY when the
    primary pass finds very little text (the tell-tale of a faint/degraded page),
    so normal documents stay fast + accurate and faint ones still get read.

Confidence is the model's per-line recognition score (0..1), matching the contract.
"""

import sys
import json

RASTER_DPI = 300
MAX_PAGES = 15
FAINT_BOX_THRESHOLD = 6   # a real CNIC page yields ~10–25 boxes; fewer ⇒ faint ⇒ retry

# Library chatter (model download / onnxruntime logs) must stay OFF the JSON
# channel: everything writes to stderr; only _emit() writes JSON to real stdout.
_REAL_STDOUT = sys.stdout
sys.stdout = sys.stderr

_primary = None
_fallback = None


def _primary_engine():
    """PP-OCRv4 mobile — accurate on clean digits, fast."""
    global _primary
    if _primary is None:
        from rapidocr_onnxruntime import RapidOCR
        _primary = RapidOCR()
    return _primary


def _fallback_engine():
    """PP-OCRv5 server — reads faint scans the mobile model misses."""
    global _fallback
    if _fallback is None:
        from rapidocr import RapidOCR, OCRVersion, ModelType
        _fallback = RapidOCR(params={
            "Det.ocr_version": OCRVersion.PPOCRV5, "Det.model_type": ModelType.SERVER,
            "Rec.ocr_version": OCRVersion.PPOCRV5, "Rec.model_type": ModelType.SERVER,
        })
    return _fallback


def _emit(obj, code=0):
    _REAL_STDOUT.write(json.dumps(obj))
    _REAL_STDOUT.flush()
    sys.exit(code)


def _bbox(pts):
    try:
        xs = [float(p[0]) for p in pts]
        ys = [float(p[1]) for p in pts]
        return [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)]
    except Exception:  # noqa: BLE001
        return None


def _lines_v4(result):
    """rapidocr_onnxruntime result -> lines. result: [[box, text, score], ...]."""
    lines = []
    for item in (result or []):
        box, text, conf = item[0], item[1], item[2]
        t = (text or "").strip()
        if not t:
            continue
        try:
            c = round(float(conf), 4)
        except (TypeError, ValueError):
            c = None
        lines.append({"text": t, "confidence": c, "bbox": _bbox(box)})
    return lines


def _lines_v5(res):
    """rapidocr (v3 API) result object -> lines."""
    txts = list(res.txts) if res.txts is not None else []
    scores = list(res.scores) if res.scores is not None else []
    boxes = res.boxes if res.boxes is not None else []
    lines = []
    for i, text in enumerate(txts):
        t = (text or "").strip()
        if not t:
            continue
        try:
            c = round(float(scores[i]), 4)
        except (TypeError, ValueError, IndexError):
            c = None
        bb = None
        try:
            bb = _bbox(boxes[i])
        except Exception:  # noqa: BLE001
            bb = None
        lines.append({"text": t, "confidence": c, "bbox": bb})
    return lines


def _ocr_image(np_img):
    """Primary (v4 mobile) pass; if it looks faint (few boxes), retry the page with
    the v5 server models and keep whichever read more text."""
    result, _ = _primary_engine()(np_img)
    lines = _lines_v4(result)
    if len(lines) < FAINT_BOX_THRESHOLD:
        try:
            lines5 = _lines_v5(_fallback_engine()(np_img))
            if len(lines5) > len(lines):
                lines = lines5
        except Exception:  # noqa: BLE001 — fallback is best-effort
            pass
    return lines


def main():
    if len(sys.argv) < 2:
        _emit({"ok": False, "error": "usage: rapidocr_worker.py <path> [lang]"}, 2)
    path = sys.argv[1]
    lower = path.lower()
    try:
        import numpy as np
        pages = []
        if lower.endswith(".pdf"):
            from pdf2image import convert_from_path
            imgs = convert_from_path(path, dpi=RASTER_DPI)
            for i, im in enumerate(imgs[:MAX_PAGES], 1):
                pages.append({"page": i, "lines": _ocr_image(np.array(im.convert("RGB")))})
        else:
            from PIL import Image
            pages = [{"page": 1, "lines": _ocr_image(np.array(Image.open(path).convert("RGB")))}]
    except Exception as e:  # noqa: BLE001
        _emit({"ok": False, "error": f"ocr failed: {e}"}, 4)

    full = "\n".join(ln["text"] for pg in pages for ln in pg["lines"])
    _emit({"ok": True, "engine": "rapidocr-v4mobile+v5server", "pages": pages, "full_text": full})


if __name__ == "__main__":
    main()

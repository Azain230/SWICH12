#!/usr/bin/env python3
"""
Prove the OCR bundle actually reads text — not merely that the packages import.

An install that imports cleanly but cannot OCR is worse than one that fails outright,
because it fails later and far from the cause. This generates an image containing known
text, runs the REAL worker on it as a subprocess (the same way a host application will),
and checks both the JSON contract and that the text came back.

Usage:  python selftest.py <python-binary> <path-to-ocr_worker.py>
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

EXPECT = "SWICH OCR 12345"


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: selftest.py <python-binary> <ocr_worker.py>", file=sys.stderr)
        return 2
    pybin, worker = sys.argv[1], sys.argv[2]

    try:
        from PIL import Image, ImageDraw
    except ImportError as e:
        print(f"FAIL: Pillow not importable ({e})", file=sys.stderr)
        return 1

    with tempfile.TemporaryDirectory() as td:
        img_path = Path(td) / "selftest.png"
        # Large, high-contrast text: this checks the plumbing, not the model's limits.
        img = Image.new("RGB", (900, 220), "white")
        ImageDraw.Draw(img).text((40, 80), EXPECT, fill="black")
        img = img.resize((1800, 440), Image.LANCZOS)
        img.save(img_path)

        proc = subprocess.run([pybin, worker, str(img_path), "en"],
                              capture_output=True, text=True, timeout=300)

    if proc.returncode != 0:
        print(f"FAIL: worker exited {proc.returncode}\n{proc.stderr[-600:]}", file=sys.stderr)
        return 1
    try:
        out = json.loads(proc.stdout)
    except json.JSONDecodeError:
        print(f"FAIL: worker did not emit valid JSON on stdout.\n"
              f"stdout[:400]={proc.stdout[:400]!r}", file=sys.stderr)
        return 1

    # Contract check — a host application depends on exactly these keys.
    for key in ("ok", "engine", "pages", "full_text"):
        if key not in out:
            print(f"FAIL: JSON is missing the '{key}' key (contract broken)", file=sys.stderr)
            return 1
    if not out["ok"]:
        print(f"FAIL: worker reported ok=false: {out.get('error')}", file=sys.stderr)
        return 1

    text = (out.get("full_text") or "").upper().replace(" ", "")
    # Digits are the strictest part of the CNIC/NTN use case, so require those.
    if "12345" not in text:
        print("FAIL: OCR ran and returned valid JSON, but did not read the test digits.\n"
              f"      expected to contain '12345', got: {out.get('full_text')!r}", file=sys.stderr)
        return 1

    lines = sum(len(p.get("lines", [])) for p in out["pages"])
    print(f"    self-test OK — engine={out['engine']}, pages={len(out['pages'])}, "
          f"lines={lines}, read={out['full_text']!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

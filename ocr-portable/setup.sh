#!/usr/bin/env bash
# Build the OCR virtualenv for this bundle.
#
# The venv is NOT copyable between machines — it is compiled against a specific OS,
# CPU architecture and Python version (the source build here is macOS arm64 /
# Python 3.14.6). Always rebuild on the target with this script rather than copying
# a `.ocr-venv` folder across.
#
# Usage:  ./setup.sh [python-binary]      e.g.  ./setup.sh python3.11
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYBIN="${1:-python3}"
VENV="$HERE/.ocr-venv"

echo "==> OCR bundle setup"
echo "    location : $HERE"
echo "    python   : $PYBIN ($($PYBIN --version 2>&1))"

# ── 1. poppler ────────────────────────────────────────────────────────────────
# pdf2image shells out to poppler's `pdftoppm` to rasterise PDFs. It is a SYSTEM
# binary and is NOT installed by pip, so without it every PDF fails while images
# still succeed — a confusing partial failure. Fail loudly here instead.
if ! command -v pdftoppm >/dev/null 2>&1; then
  echo
  echo "!!  MISSING SYSTEM DEPENDENCY: poppler (provides pdftoppm)"
  echo "    PDFs will NOT work until it is installed. Images would still work,"
  echo "    which is why this is checked up front rather than discovered later."
  echo
  echo "      macOS          brew install poppler"
  echo "      Debian/Ubuntu  sudo apt-get install -y poppler-utils"
  echo "      RHEL/Fedora    sudo dnf install -y poppler-utils"
  echo "      Alpine         apk add poppler-utils"
  echo
  exit 1
fi
echo "    poppler  : $(command -v pdftoppm) ✓"

# ── 2. virtualenv ─────────────────────────────────────────────────────────────
if [ -d "$VENV" ]; then
  echo "==> Reusing existing venv at $VENV (delete it to rebuild from scratch)"
else
  echo "==> Creating venv at $VENV"
  "$PYBIN" -m venv "$VENV"
fi

echo "==> Installing pinned dependencies (this downloads ~250MB of ONNX models once)"
"$VENV/bin/pip" install --quiet --upgrade pip
"$VENV/bin/pip" install --quiet -r "$HERE/requirements.txt"

# ── 3. prove it actually works ────────────────────────────────────────────────
# An install that imports but cannot OCR is worse than a failed install, because it
# fails later and further from the cause. Run the real worker on a generated image.
echo "==> Verifying with a real OCR run"
if "$VENV/bin/python" "$HERE/selftest.py" "$VENV/bin/python" "$HERE/ocr_worker.py"; then
  echo
  echo "==> READY"
  echo "    Run OCR:  $VENV/bin/python $HERE/ocr_worker.py <file.pdf|file.jpg> [lang]"
  echo "    Output:   JSON on stdout (see README.md for the contract)"
else
  echo
  echo "!!  Install completed but the self-test FAILED — do not ship this." >&2
  exit 1
fi

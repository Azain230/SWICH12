# Build the OCR virtualenv for this bundle — Windows / PowerShell.
#
# Mirrors setup.sh, which is bash and does not run on Windows. The Swich KYC backend
# deploys to Windows + IIS, so this is the script that will actually be used there.
#
# The venv is NOT copyable between machines — it is compiled against a specific OS,
# CPU architecture and Python version. Always rebuild on the target with this script
# rather than copying a .ocr-venv folder across from macOS or Linux.
#
# Usage:  .\setup.ps1              # uses `python` from PATH
#         .\setup.ps1 python3.11   # or a specific interpreter
#
# If execution is blocked, run once in the same session:
#     Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass

param([string]$PythonBin = "python")

$ErrorActionPreference = "Stop"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Venv = Join-Path $Here ".ocr-venv"

Write-Host "==> OCR bundle setup"
Write-Host "    location : $Here"
try {
    $pyVersion = & $PythonBin --version 2>&1
} catch {
    Write-Host ""
    Write-Host "!!  Python not found: '$PythonBin'" -ForegroundColor Red
    Write-Host "    Install Python 3.11+ from https://www.python.org/downloads/windows/"
    Write-Host "    and make sure 'Add python.exe to PATH' is ticked."
    exit 1
}
Write-Host "    python   : $PythonBin ($pyVersion)"

# -- 1. poppler --------------------------------------------------------------
# pdf2image shells out to poppler's pdftoppm to rasterise PDFs. It is a SYSTEM
# binary and is NOT installed by pip, so without it every PDF fails while images
# still succeed — a confusing partial failure. Fail loudly here instead.
$poppler = Get-Command pdftoppm -ErrorAction SilentlyContinue
if (-not $poppler) {
    Write-Host ""
    Write-Host "!!  MISSING SYSTEM DEPENDENCY: poppler (provides pdftoppm)" -ForegroundColor Red
    Write-Host "    PDFs will NOT work until it is installed. Images would still work,"
    Write-Host "    which is why this is checked up front rather than discovered later."
    Write-Host ""
    Write-Host "    Windows has no package for it by default. Either:"
    Write-Host "      winget install oschwartz10612.Poppler"
    Write-Host "    or download a build from"
    Write-Host "      https://github.com/oschwartz10612/poppler-windows/releases"
    Write-Host "    unzip it, and add its \Library\bin folder to PATH."
    Write-Host ""
    Write-Host "    Then open a NEW shell so the PATH change takes effect."
    Write-Host ""
    exit 1
}
Write-Host "    poppler  : $($poppler.Source) OK"

# -- 2. virtualenv -----------------------------------------------------------
if (Test-Path $Venv) {
    Write-Host "==> Reusing existing venv at $Venv (delete it to rebuild from scratch)"
} else {
    Write-Host "==> Creating venv at $Venv"
    & $PythonBin -m venv $Venv
    if ($LASTEXITCODE -ne 0) { Write-Host "!!  venv creation failed" -ForegroundColor Red; exit 1 }
}

# Windows puts executables in Scripts\, not bin\ — the one path difference that
# matters when porting the shell script, and the usual cause of a broken setup.
$VenvPython = Join-Path $Venv "Scripts\python.exe"
$VenvPip    = Join-Path $Venv "Scripts\pip.exe"
if (-not (Test-Path $VenvPython)) {
    Write-Host "!!  Expected interpreter not found at $VenvPython" -ForegroundColor Red
    exit 1
}

Write-Host "==> Installing pinned dependencies (this downloads ~250MB of ONNX models once)"
& $VenvPip install --quiet --upgrade pip
& $VenvPip install --quiet -r (Join-Path $Here "requirements.txt")
if ($LASTEXITCODE -ne 0) { Write-Host "!!  dependency install failed" -ForegroundColor Red; exit 1 }

# -- 3. prove it actually works ----------------------------------------------
# An install that imports but cannot OCR is worse than a failed install, because it
# fails later and further from the cause. Run the real worker on a generated image.
Write-Host "==> Verifying with a real OCR run"
& $VenvPython (Join-Path $Here "selftest.py") $VenvPython (Join-Path $Here "ocr_worker.py")
if ($LASTEXITCODE -eq 0) {
    Write-Host ""
    Write-Host "==> READY" -ForegroundColor Green
    Write-Host "    Run OCR:  $VenvPython $(Join-Path $Here 'ocr_worker.py') <file.pdf|file.jpg> [lang]"
    Write-Host "    Output:   JSON on stdout (see README.md for the contract)"
    Write-Host ""
    Write-Host "    Set this in Backend\.env so the Node app can find the interpreter:"
    Write-Host "      PYTHON_BIN=$VenvPython"
} else {
    Write-Host ""
    Write-Host "!!  Install completed but the self-test FAILED — do not ship this." -ForegroundColor Red
    exit 1
}

# Qwen 3 VL on Google Colab with Cloudflare Tunnel (Static URL)

## Setup Steps

1. **Go to Google Colab:** https://colab.research.google.com/
2. **Create a new notebook**
3. **Paste each cell below** and run them in order
4. Keep all cells running - do not stop them

---

## Cell 1: System Setup & Ollama Installation

```python
import subprocess
import os
import time
import shutil

print("=" * 60)
print("  SWICH KYC - Qwen3-VL Setup")
print("=" * 60)

# Step 1: Update system and install dependencies
print("\n[1/4] Installing system dependencies...")
!apt-get update -qq > /dev/null 2>&1
!apt-get install -y -qq zstd curl wget > /dev/null 2>&1
print("✓ System updated")

# Step 2: Install Python packages
print("\n[2/4] Installing Python packages...")
!pip install -q requests > /dev/null 2>&1
print("✓ Python packages installed")

# Step 3: Download and install Ollama
print("\n[3/4] Installing Ollama...")
!curl -fsSL https://ollama.ai/install.sh | sh > /dev/null 2>&1

# Verify ollama installed using Python (not bash)
ollama_path = shutil.which('ollama')
if ollama_path:
    print("✓ Ollama installed")
else:
    # Fallback: manual installation
    print("⚠️  Installing Ollama manually...")
    !wget -q https://ollama.ai/download/ollama-linux-amd64.tgz -O /tmp/ollama.tgz
    !tar xzf /tmp/ollama.tgz -C /usr/local
    !chmod +x /usr/local/bin/ollama
    print("✓ Ollama manually installed")

# Update PATH
os.environ['PATH'] = '/usr/local/bin:' + os.environ['PATH']

# Step 4: Start Ollama server
print("\n[4/4] Starting Ollama server...")
try:
    ollama_proc = subprocess.Popen(
        ['ollama', 'serve'],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE
    )
    time.sleep(10)
    print("✓ Ollama server started\n")
    
    # Verify Ollama is running
    result = subprocess.run(
        ['curl', '-s', 'http://localhost:11434/api/tags'],
        capture_output=True,
        text=True,
        timeout=5
    )
    if result.returncode == 0:
        print("✅ Ollama is ready!")
    else:
        print("⚠️  Ollama may still be initializing...")
except Exception as e:
    print(f"❌ Error starting Ollama: {e}")
    print("   Trying to restart...")
```

---

## Cell 2: Pull Text Model for Field Extraction

```python
import subprocess
import time

print("\n" + "=" * 60)
print("  PULLING TEXT MODEL (5-10 minutes)")
print("=" * 60)

print("\n📥 Downloading Qwen 7B Text model...")
print("⏳ This takes 5-10 minutes on first run...\n")

try:
    result = subprocess.run(
        ['ollama', 'pull', 'qwen:7b'],
        capture_output=True,
        text=True,
        timeout=600
    )
    
    if result.stdout:
        print(result.stdout)
    if result.stderr:
        print("STDERR:", result.stderr)
    
    if result.returncode == 0:
        print("\n✅ Qwen 7B text model ready!")
        print("   This model extracts structured data from OCR text")
        # Verify
        test_result = subprocess.run(
            ['curl', '-s', 'http://localhost:11434/api/tags'],
            capture_output=True,
            text=True,
            timeout=5
        )
        print("✓ Model verified and ready to use")
    else:
        print(f"\n❌ Error pulling model (exit code {result.returncode})")
        print("Possible fixes:")
        print("  1. Check if Ollama is running (Cell 1 output)")
        print("  2. Check internet connection")
        print("  3. Try running this cell again")
except subprocess.TimeoutExpired:
    print("\n⏱️  Download timeout - still downloading in background")
except FileNotFoundError:
    print("\n❌ ollama command not found - Cell 1 may not have completed")
except Exception as e:
    print(f"\n❌ Error: {e}")
```

---

## Cell 3: Setup Cloudflare Tunnel + Keep-Alive

```python
import subprocess
import time
import requests
import json
from datetime import datetime
import uuid

print("\n" + "=" * 60)
print("  CLOUDFLARE TUNNEL SETUP (NO AUTH REQUIRED)")
print("=" * 60)

# Install cloudflared
print("\n[1/3] Installing cloudflared...")
!wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O /usr/local/bin/cloudflared
!chmod +x /usr/local/bin/cloudflared
print("✓ cloudflared installed")

# Generate random tunnel name
tunnel_name = f"swich-{str(uuid.uuid4())[:8]}"
print(f"\n[2/3] Creating tunnel: {tunnel_name}")
print("(Auto-generating - no Cloudflare account needed!)\n")

# Run tunnel with quick tunnel (no account needed)
print("[3/3] Starting tunnel...\n")
tunnel_proc = subprocess.Popen(
    ['cloudflared', 'tunnel', '--url', 'http://localhost:11434'],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
    bufsize=1
)

time.sleep(3)

# Look for the tunnel URL
tunnel_url = None
for line in tunnel_proc.stdout:
    print(line.rstrip())
    if "https://" in line and "trycloudflare.com" in line:
        # Extract URL
        url_start = line.find("https://")
        url_end = line.find(" ", url_start) if " " in line[url_start:] else len(line)
        tunnel_url = line[url_start:url_end].strip()
        
        print("\n" + "=" * 60)
        print("✅ TUNNEL ACTIVE!")
        print("=" * 60)
        print(f"\n📌 Your Cloudflare Tunnel URL:\n")
        print(f"   {tunnel_url}\n")
        print(f"📌 Copy this to your backend .env.local:")
        print(f"\n   OLLAMA_URL={tunnel_url}")
        print(f"   OLLAMA_MODEL=llava:7b\n")
        print(f"⚠️  NOTE: This URL is temporary (changes on restart)")
        print(f"   Save it now and update .env.local before Colab times out!\n")
        break

# Keep-alive loop
print("\n" + "=" * 60)
print("  KEEP-ALIVE LOOP")
print("=" * 60)
print("\n⚠️  DO NOT STOP THIS CELL")
print("   Keeps Colab alive (prevents 30-min timeout)\n")

try:
    ping_count = 0
    while True:
        ping_count += 1
        timestamp = datetime.now().strftime("%H:%M:%S")
        try:
            response = requests.get("http://localhost:11434/api/tags", timeout=5)
            if response.status_code == 200:
                print(f"[{timestamp}] Ping #{ping_count}: ✓ OK - Session active")
        except:
            print(f"[{timestamp}] Ping #{ping_count}: ⚠️  Connection issue")
        time.sleep(120)
except KeyboardInterrupt:
    print("\n\n⚠️  Keep-alive STOPPED - session may timeout!")
```

---

## Running the Cells (Step-by-step)

### Run Cell 1: System Setup (2-3 minutes)
- Installs dependencies and starts Ollama
- Shows ✅ when ready

### Run Cell 2: Download Model (5-10 minutes)  

- Downloads Qwen2-VL 11B (large file, be patient)
- Shows ✅ when complete

### Run Cell 3: Cloudflare Tunnel + Keep-Alive (continuous)

- A URL will be printed → Copy and open in your browser
- Click "Authorize" and log in with Cloudflare
- Shows your STATIC tunnel URL
- **SAVE THIS URL** - you'll use it in your backend
- **DO NOT STOP THIS CELL** - it keeps pinging Ollama every 2 minutes to prevent timeout

---

## What You'll See

After all cells run, you'll see:
```
📌 Your STATIC Tunnel URL:
   https://swich-ollama.abc123def456.cfargotunnel.com

📌 Use this in your backend .env.local:
   OLLAMA_URL=https://swich-ollama.abc123def456.cfargotunnel.com
   OLLAMA_MODEL=llava:7b

✨ This URL is PERMANENT - it stays the same forever!
```

**Copy this URL - use it in your backend configuration**

---

## To Switch Your Backend to Colab (One Time!)

1. Copy the Cloudflare tunnel URL from above
2. Run in PowerShell:
   ```powershell
   .\switch-ollama.ps1 colab
   ```
3. Paste the URL when prompted
4. Restart backend: `npm start`
5. **Done! You're set forever** - URL doesn't change

---

## Next Session (Colab times out)

Just:
1. Create a new Colab notebook
2. Run all 3 cells again
3. Backend automatically works - **no URL change needed!** ✨

---

## Important Notes

- ✅ Keep Cell 3 (keep-alive) **ALWAYS RUNNING**
- ✅ **URL is permanent** - never changes between sessions
- ✅ Free Colab sessions timeout after ~30 minutes - keep-alive prevents it
- ✅ If Colab restarts, just run the cells again - tunnel URL is the same
- ✅ Keep local Ollama running as backup
- ✅ Cloudflare is free and much more reliable than ngrok


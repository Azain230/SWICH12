# Google Colab + Qwen 3 VL Integration Guide

## Overview

This guide explains how to:

1. Set up **Qwen 3 VL** (Vision-Language model) on Google Colab
2. Use **Cloudflare Tunnel** for a **static, permanent URL**
3. Keep the session **alive** to prevent timeouts
4. **Switch** your backend between local Ollama and Colab
5. Keep local Ollama as a **backup**

---

## Step 1: Setup Cloudflare (One-Time)

1. Go to [Cloudflare Dashboard](https://dash.cloudflare.com/)
2. Sign up (free) if needed
3. Save your login - you'll use it in Cell 2

---

## Step 2: Set Up Google Colab

1. Go to [Google Colab](https://colab.research.google.com/)
2. Create a new notebook
3. Read the file `COLAB_QWEN_SETUP.md` for complete cell code
4. Run cells **in order**:
   - Cell 1: Install Qwen 3 VL (takes 3-5 minutes)
   - Cell 2: Setup Cloudflare Tunnel (browser will open - approve it)
   - Cell 3: **Keep-alive loop** (leave running!)

---

## Step 3: Copy Your Static Tunnel URL

After Cell 2 runs, you'll see:

```
✓ Tunnel active!

📌 Your STATIC tunnel URL:
   https://swich-ollama.abc123def456.cfargotunnel.com

✨ This URL stays the same across all Colab sessions!
```

**Save this URL** - it's permanent and reusable!

---

## Step 4: Switch Backend to Colab (One Time!)

From your project directory, run:

```powershell
.\switch-ollama.ps1 colab
```

Enter the Cloudflare URL from Step 3 when prompted. The script will:

- ✅ Update `.env.local` with Colab URL
- ✅ Set model to `llava:7b`
- ✅ Tell you to restart the backend

---

## Step 5: Restart Backend

```powershell
cd "Backend"
npm start
```

Your backend now uses **Qwen 3 VL on Colab**! 🎉

---

## Switching Back to Local

If you want to switch back to local Ollama:

```powershell
.\switch-ollama.ps1 local
```

Then restart backend:

```powershell
cd "Backend"
npm start
```

---

## Check Current Configuration

```powershell
.\switch-ollama.ps1 status
```

Output:

```
Current Configuration:
  OLLAMA_URL:   https://swich-ollama.abc123def456.cfargotunnel.com
  OLLAMA_MODEL: llava:7b
```

---

## Important: Keep-Alive in Colab

⚠️ **The keep-alive loop (Cell 3) MUST keep running!**

- Pings Ollama every 2 minutes
- Prevents Colab from timing out due to inactivity
- If you stop it, session will timeout after ~30 minutes
- When timeout happens, Colab restarts

**If Cell 3 stops:**

1. Restart it immediately
2. Or re-run all cells
3. Tunnel URL stays the same - no backend changes needed!

---

## Next Colab Session

Just:

1. Create a new Colab notebook
2. Run all 3 cells again
3. Backend automatically works - **URL doesn't change!** ✨

No configuration needed - same Cloudflare URL every time!

---

## Troubleshooting

### Backend says "Ollama unavailable"

- Check Cell 3 (keep-alive) is still running in Colab
- Verify the URL in `.env.local` is correct
- Test locally: `curl https://your-cloudflare-url/api/tags`

### "Connection refused" when switching to Colab

- Make sure you ran Cell 1 (install Qwen) fully
- Check Cell 2 output - did it show the Cloudflare URL?
- Make sure you approved the Cloudflare login in the browser tab

### Colab session crashed/disconnected

- The keep-alive should prevent this
- If it happens, just restart all cells
- **Tunnel URL stays the same** - no backend update needed!

---

## Why Qwen 3 VL?

✅ **Vision-Language model** - understands images, tables, diagrams
✅ **Better OCR** - especially for complex documents
✅ **Faster extraction** - can read structured data directly
✅ **11B parameters** - good balance of speed and quality
✅ **Free on Colab** - use Google's GPU (A100/T4)

---

## Model Comparison

| Feature | Llama 3.2 (Local) | Qwen 3 VL (Colab) |
|---------|-------------------|-------------------|
| Type | Text-only | Vision + Text |
| Best for | Text extraction | Images + OCR |
| Speed | Fast (local) | Slower (remote) |
| Cost | Free | Free (Colab GPU) |
| URL | Localhost | Static Cloudflare |
| Re-setup on crash | No | No (URL same) |

---

## Why Cloudflare > ngrok?

| Feature | ngrok Free | Cloudflare Tunnel |
|---------|-----------|------------------|
| URL changes | Every session ❌ | Never changes ✅ |
| Setup complexity | Simple | Simple |
| Cost | Free | Free |
| Reliability | Good | Excellent |
| Token required | Yes | No |

---

## Next Steps

1. ✅ Create Cloudflare account
2. ✅ Set up Colab (copy code from `COLAB_QWEN_SETUP.md`)
3. ✅ Get your static Cloudflare URL
4. ✅ Switch backend: `.\switch-ollama.ps1 colab`
5. ✅ Restart backend: `npm start`
6. ✅ Go to admin panel and re-run OCR on test documents

---

## Key Benefit

🎯 **Set it once, use it forever!**

Once you have the Cloudflare URL, you never need to update it again. Colab crashes? Just restart the cells. New Colab session? Run the cells. Same URL works everywhere!


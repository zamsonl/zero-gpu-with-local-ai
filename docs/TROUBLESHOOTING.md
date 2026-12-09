# Troubleshooting

## Quick Start

Use [the three-step guide](QUICKSTART.md). If **Offline** appears, run the Colab notebook and paste its newest whole link. If the key is rejected, use the newest notebook output. Downloading model files again on fresh VMs and the absence of compaction, image generation, and coding tools are expected in Quick Start. Use [Advanced Setup](SETUP.md) for persistent Google Drive caching and the full workspace.

## Advanced Setup

| Symptom | Action |
| --- | --- |
| Setup package is not linked to a deployment | Download a configured ZIP from your own server; administrators run `npm run configure -- https://YOUR-WORKER.workers.dev` and redeploy. |
| Colab is downloading the model again on a fresh VM | Run `heretic-qwen-colab-cache.ipynb` once on a **free CPU runtime** with your target profile(s) (`"qwen4-q5"`, `"qwen4-q6"`, `"qwen4-q4"`, `"9b-q6"`, `"27b-q4"`, `"27b-q5"`), confirm Google Drive is mounted (`USE_DRIVE_CACHE = True`), and verify `/content/drive/MyDrive/heretic-qwen-cache` has matching `cache.json` and `runtime/runtime.json` (Ollama `0.40.21` is required for Qwen4). |
| Where do I get `RELAY_KEY`? | You create it yourself — generate any random 32+ character string (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`), save it with `npx wrangler secret put RELAY_KEY`, and paste that exact same key into Colab Secrets (`QWEN_RELAY_KEY`), `/connect.html`, and the local OpenCode helper. |
| Not enough Google Drive space for Qwen4 or Images cache | Free Google Drive (15 GB) fits the shared runtime (~3.7 GB) + `"9b-q6"` (~8.3 GB). For **Qwen4 35B-A3B** (`"qwen4-q5"`, 39.6 GB) or optional Qwen-Image 2.1 (~18.2 GB) — and faster **A100 40 GB / L4** GPUs — **Google AI Pro** (~RM 24/month student price in Malaysia; varies by region) includes extra Drive storage and better Colab GPUs. |
| Model does not fit on the selected GPU | Leave `PROFILE = "auto"` so Colab picks `qwen4-q5` (Qwen4 35B-A3B `Q5_K_M`) on A100 40 GB, `qwen4-q6` on A100 80 GB, `27b-q4` on L4 (24 GB), or `9b-q6` on free T4 (16 GB). |
| Colab asks for `RELAY` or `QWEN_RELAY_KEY` every run | Download the configured `heretic-qwen-colab.ipynb` from your own deployed Worker (so `RELAY` is prefilled), and save your workspace key in Colab **Secrets** (key icon in the left sidebar) as `QWEN_RELAY_KEY` with **Notebook access** enabled. |
| Website **Start server** opens an older notebook | Update your saved notebook in Google Drive (Manage versions → Upload new version with the latest `heretic-qwen-colab.ipynb`), or upload the new file and update `COLAB_URL` in `worker/wrangler.toml` and redeploy. |
| Local OpenCode helper says the server is offline | Start and run `heretic-qwen-colab.ipynb` on a Colab GPU runtime first and wait until it registers with your Worker relay; then click retry in the local helper. |
| Thinking repeats after a tool | Use the current relay/connector. Historical working notes and tool IDs/results are preserved. Compaction remains finite; inspect saved history when an important detail is missing. |
| Memory or model runner error | Errors have separate safe reason codes. One known recoverable model error can be retried automatically; persistent failures, unknown streams and memory exhaustion stop explicitly. Check the website's live **Server log** drawer or Colab cell output. |
| Long context stalls | Native automatic compaction uses the same model. Repeated failures are bounded. Huge latest prompts/tool results may need splitting or a smaller targeted read; cloud storage cannot enlarge one model context. |
| Updated web chat asks to restart the notebook | Restart using the latest `heretic-qwen-colab.ipynb`. Old notebooks reject newer transport features; the relay does not restart inference silently. Reopen the local helper after updating it. |
| A long request reaches its limit | Advanced model jobs allow up to two hours per generation, with finite context and connection budgets. On a paid Workers plan, uncomment `[limits]` (`cpu_ms = 300000`, `subrequests = 100000`) in `worker/wrangler.toml` so replies are not cut at ~68 minutes. See [long sessions](ARCHITECTURE.md#long-sessions). |
| Colab disconnects or runs out of free T4 availability | Check available hardware, runtime limits, and permitted use in Colab's [official FAQ](https://research.google.com/colaboratory/faq.html). Keep the Colab tab open while running; consider Google AI Pro for more compute units and L4/A100 access. |
| Browser closed but Colab GPU might still be running | Enable **Settings → Server → Disconnect Colab when browser closes** so closing all site tabs stops and unassigns the Colab GPU automatically (~20 s grace window). You can also open Colab and choose **Runtime → Disconnect and delete runtime** (or click **Shut down** from the website). |

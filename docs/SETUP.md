# Advanced Setup — full workspace, Drive cache & local coding agent

For simple browser chat, use [Quick Start](QUICKSTART.md). It needs no website deployment. This optional advanced setup adds **persistent Google Drive model & runtime caching**, automatic/manual compaction, **Qwen-Image 2.1** generation, web search, live server logs, and **OpenCode** local coding agent integration. Download **DOWNLOAD ME.zip**, extract it, then follow the steps below.

**You will need:** a Cloudflare account (Workers, D1, R2), your own Google account with Google Colab & Google Drive, and a computer with Node.js 20+ (plus Python 3.11+ if rebuilding packages or running tests). Model inference runs on your Google Colab GPU. Follow one section at a time and keep credentials private.

> **Tip — Google AI Pro (student pricing ~RM 24/month):** Free Google Colab (T4 16 GB) works cleanly with the automatic **Qwen3.5 9B Q6_K** profile (fits inside a free 15 GB Google Drive along with the cached runtime). If you want **better GPUs** (**A100 40 GB** for **Orcarouter Qwen4 35B-A3B `Mix-31G`** up to **256K context**, or **L4 24 GB** for Qwen3.8 27B `Q4_K_P` up to 65K context), more compute units, and 2 TB Google Drive storage for caching the larger models, **Google AI Pro** is available around **RM 24/month with student pricing** in Malaysia (pricing and student eligibility vary by region).

## 1. Create Cloudflare resources

From `worker/`:

```sh
npm ci
npx wrangler login
npx wrangler d1 create qwen-chats
npx wrangler r2 bucket create qwen-images
```

Edit `worker/wrangler.toml`: choose a unique Worker name, put the database ID returned by **your** create command into `database_id`, and use **your** bucket/database names. No maintainer resources are configured.

### How to create your `RELAY_KEY`

You create your own `RELAY_KEY` — it is **not** issued by Cloudflare or Google. Generate any random 32+ character string once and keep it in your password manager:

```sh
# Node.js (Windows PowerShell, macOS, or Linux)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Then save that exact string in Cloudflare:

```sh
npx wrangler d1 migrations apply qwen-chats --remote
npx wrangler secret put RELAY_KEY
```

Paste the generated key when Wrangler prompts `Enter a secret value:`. You will use this **same** `RELAY_KEY` in three places:
1. **Cloudflare Worker secret** (`npx wrangler secret put RELAY_KEY` above)
2. **Google Colab Secrets** (named `QWEN_RELAY_KEY`, with **Notebook access** enabled)
3. **Opening the website** (`/connect.html` when `AUTH_MODE="key"`) and the **local OpenCode helper**

Do not put `RELAY_KEY` in source files, command arguments, screenshots, or Git. `AUTH_MODE="key"` protects website API access by default (or switch to `AUTH_MODE="login"` with `OWNER_USERNAME` and `npx wrangler secret put OWNER_PASSWORD`; see `worker/README.md`).

If you are on a paid Cloudflare Workers plan and want uninterrupted 2-hour streaming replies, uncomment `[limits]` (`cpu_ms = 300000`, `subrequests = 100000`) in `worker/wrangler.toml`.

## 2. Deploy and configure downloads

```sh
npx wrangler deploy
```

Copy your own deployment origin from Wrangler, then:

```sh
npm run configure -- https://YOUR-WORKER.workers.dev
npx wrangler deploy
```

The configure command writes ignored `client/agent/deployment.local.json`, rebuilds the configured agent ZIP and Colab notebooks (`heretic-qwen-colab.ipynb` and `heretic-qwen-colab-cache.ipynb`), and leaves the public `deployment.json` template blank. The second deploy publishes those configured assets. Source ZIPs in this repository stay unconfigured; download configured artifacts from your own deployed website.

For local development, copy `worker/.dev.vars.example` to `worker/.dev.vars` and use only your own development secrets. That file is ignored and should never be committed.

*(Optional)* Web search works keyless out of the box (falling back through DuckDuckGo, Bing RSS, Google News RSS, and Wikipedia), and if search engines rate-limit shared cloud IPs you can set any one of `TAVILY_API_KEY`, `BRAVE_SEARCH_KEY`, or `SERPER_API_KEY` via `npx wrangler secret put` for full-web search results.

## Open your advanced workspace

Open `https://YOUR-WORKER.workers.dev/connect.html` on your own deployment (when using `AUTH_MODE="key"`). Enter the **RELAY_KEY** you created in section 1. The page checks the key, saves it in this browser and opens your workspace.

## 3. Build your persistent Google Drive cache (once, free CPU)

To avoid redownloading Ollama, `cloudflared`, and multi-gigabyte model files every time Google Colab gives you a fresh VM:

1. Upload `notebooks/advanced/colab-cache.ipynb` (or download it from `/notebooks/heretic-qwen-colab-cache.ipynb` on your deployment) into Google Colab.
2. Select a **free CPU runtime** (`Runtime → Change runtime type → CPU` — no GPU compute units needed).
3. In `CACHE_CONFIG`, pick the profile(s) you plan to use:
   - `"openuncensored-q8"` (+60.3 GB, **automatic on G4 96 GB**) — OpenUncensored Qwen4 35B-A3B `Q8_0` + BF16 vision (up to **256K context**, Ollama `0.40.22` / `>= 0.40.21`, ungated)
   - `"openuncensored-q6"` (+51.9 GB, **automatic on A100/H100 80 GB**) — OpenUncensored Qwen4 35B-A3B `Q6_K` + BF16 vision (up to **256K context**, ungated)
   - `"orcarouter-31g"` (+30.9 GB, **automatic on Google AI Pro A100 40 GB**) — Orcarouter Qwen4 35B-A3B Abliterated `Mix-31G` (up to **256K context**, Ollama `0.40.22` / `>= 0.40.21`; requires clicking **Agree** once on `huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF` and adding a read `HF_TOKEN` in Colab Secrets)
   - `"orcarouter-33g"` (+33.1 GB) — Orcarouter Qwen4 35B-A3B Abliterated `Mix-33G` override (up to **256K context**, requires `HF_TOKEN`)
   - `"qwen4-q5"` (+39.6 GB) — ungated synthetic0x Qwen4 35B-A3B `Q5_K_M` override for A100 40 GB (no `HF_TOKEN` needed)
   - `"qwen4-q6"` (+51.0 GB) — ungated synthetic0x Qwen4 35B-A3B `Q6_K` override for A100 80 GB
   - `"qwen4-q4"` (+36.0 GB) — ungated synthetic0x Qwen4 35B-A3B `Q4_K_M` override for A100 40 GB / L4 24 GB
   - `"9b-q6"` (+8.3 GB, fits free 15 GB Google Drive with the ~3.7 GB shared runtime) — for free T4 (16 GB)
   - `"27b-q4"` (+18.9 GB) — HauhauCS Qwen3.8 27B `Q4_K_P` for L4 (24 GB)
   - `"27b-q5"` (+21.2 GB) — HauhauCS Qwen3.8 27B `Q5_K_P` override for A100
   - Set `"INCLUDE_IMAGES": True` (+18.2 GB) if you also want to cache official **Qwen-Image 2.1** for Images mode.
4. Run all cells and authorize Google Drive access. The notebook downloads, SHA256-verifies, and saves everything under `/content/drive/MyDrive/heretic-qwen-cache`. Re-running is safe and skips already-verified files. Once cached in Drive, future GPU runs read straight from Drive and need no `HF_TOKEN`.

See `worker/COLAB_CACHE.md` for full cache layout details.

## 4. Run the Google Colab server notebook

1. Download the configured `heretic-qwen-colab.ipynb` from your deployment (or upload `notebooks/advanced/colab.ipynb` and set `RELAY` in `COLAB_CONFIG`).
2. *(Optional)* Put your private Google Drive link for that Colab notebook in `COLAB_URL` inside `worker/wrangler.toml` and redeploy, so the website's **Start server** / **Open Colab** button jumps straight to your notebook.
3. Choose an NVIDIA **GPU runtime** (`Runtime → Change runtime type → G4, A100, L4, or T4 GPU` — v5e-1 / v6e-1 TPUs are not supported). With `PROFILE = "auto"`, the server automatically picks the right model and context cap for your GPU VRAM and shows the connected GPU, model name, author, and quantization on the website.
4. In Colab **Secrets** (the key icon in the left sidebar), add **`QWEN_RELAY_KEY`** with your `RELAY_KEY` and enable **Notebook access** (otherwise the notebook prompts in a hidden input). If running `orcarouter-31g` / `orcarouter-33g` without an existing Drive cache, also add **`HF_TOKEN`** (after clicking **Agree** once on the Hugging Face repo page).
5. Choose **Runtime → Run all** (`Ctrl+F9`) and keep the tab open. When Drive cache is present (`USE_DRIVE_CACHE = True`), it copies verified weights directly onto local Colab SSD and starts serving within minutes without redownloading.
6. **Auto-disconnect when you close Chrome:** In the website, open **Settings → Server** and enable **Disconnect Colab when browser closes**. Around 20 seconds after all open tabs of your site close (while no reply or OpenCode task is active), Colab stops cleanly and automatically calls `google.colab.runtime.unassign()` (`UNASSIGN_ON_STOP = True`) to release your GPU runtime and stop using compute units. You can also click **Shut down** in the website at any time.

## 5. Set up the local OpenCode coding agent

Open `/agent/` on your deployed website and download the configured `qwen-local-agent.zip`. Extract it; on Windows double-click `Start Qwen OpenCode.cmd` (on macOS/Linux run `node opencode.mjs --setup` inside `app/`).

1. Install Node.js if needed, select a project folder, and allow missing reviewed tools (OpenCode CLI and optional Playwright browser tools).
2. Enter your deployment's **workspace relay key** (saved securely with Windows DPAPI CurrentUser if you choose to remember it).
3. Make sure your Colab server notebook is running and registered with your relay — the helper checks your live Colab server status and launches OpenCode connected directly through your relay.

Read the bundled `README.md` and `OPENCODE.md` for approvals, history, browser isolation, continuing sessions, and shutdown.

## If you are unsure which download to use

Start with [Quick Start](QUICKSTART.md) to try browser chat immediately. Return here when you want persistent Google Drive caching, compaction, image generation, or the local coding agent. Quick Start notebooks connect directly to the supplied chat app; the `notebooks/advanced/` files connect to the Cloudflare Worker you deploy above.

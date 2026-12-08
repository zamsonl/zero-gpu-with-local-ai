# Advanced Setup — DOWNLOAD ME.zip

This is the complete source bundle for the advanced Google Colab workspace.

**Just want to try chatting?** Download **Quick Start.zip** from the repository and open its **START HERE.html**. You do not need to deploy a website for Quick Start.

**Better Colab GPUs tip:** Free Google Colab (T4 16 GB) runs the 9B Q6_K profile cleanly, and **Google AI Pro** (around **RM 24/month with student pricing** in Malaysia; regional pricing and eligibility apply) gives you **L4 (24 GB)** and **A100 (40–80 GB)** GPUs for the full 27B model, more compute units, and extra Google Drive storage for the persistent model cache.

For persistent Google Drive caching, compaction, image generation, and the local OpenCode coding agent, follow **docs/SETUP.md** in this folder, or the online [Advanced Setup guide](https://github.com/zamsonl/zero-gpu-with-local-ai/blob/main/docs/SETUP.md).

1. Create your own Cloudflare resources (D1, R2, and `RELAY_KEY`) using section 1.
2. Deploy and configure your Worker using section 2.
3. *(Optional, recommended)* Upload `notebooks/advanced/colab-cache.ipynb` to Google Colab and run it once on a **free CPU runtime** to build your persistent Google Drive cache (so future GPU sessions skip redownloading).
4. Upload `notebooks/advanced/colab.ipynb` (or the configured copy from your deployed site) to Google Colab, choose a GPU runtime, set `QWEN_RELAY_KEY` in Colab Secrets, and run all cells.
5. For local coding, download the configured helper from `/agent/` on your own deployment and open `Start Qwen OpenCode.cmd`. Follow section 4 for the project picker, relay connection, and browser tools.

The source helper and notebooks in this ZIP are unconfigured templates. They are not connected to any maintainer service. Keep your keys and notebook outputs private. Model weights are not included in this ZIP.

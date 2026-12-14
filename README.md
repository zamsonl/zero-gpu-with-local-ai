# Zero GPU with Local AI

![Your AI. No local GPU.](docs/media/hero.svg)

Run Qwen on a **Google Colab GPU** and chat in your browser — with **persistent Google Drive caching** in Advanced Setup so fresh VMs skip redownloading models and Ollama. **The chat app is already provided.** Start with the small Quick Start download; choose Advanced Setup when you need persistent Drive caching, compaction, image generation, and local coding tools.

> **Google AI Pro tip (student price ~RM 24/month):** Free Google Colab (T4 16 GB) works out of the box, and if you want **better GPUs** (**A100 40 GB** for **Orcarouter Qwen4 35B-A3B `Mix-31G`** up to **256K context**, or **L4 24 GB** for Qwen3.8 27B `Q4_K_P` up to 65K context), more compute units, and 2 TB Google Drive storage for caching the larger models, **Google AI Pro** is available at around **RM 24/month with student pricing** (Malaysia pricing; regional pricing and student eligibility vary).

## Quick Start — recommended for beginners

**[Download Quick Start.zip](https://github.com/zamsonl/zero-gpu-with-local-ai/raw/main/Quick%20Start.zip)** · [Three-step guide](docs/QUICKSTART.md)

> **Caution:** Quick Start has **no compaction, no persistent Google Drive caching, no image generation, and no local coding agent**. For these features, use **[Advanced Setup](docs/SETUP.md)** and the **[DOWNLOAD ME.zip](https://github.com/zamsonl/zero-gpu-with-local-ai/raw/main/DOWNLOAD%20ME.zip)** download.

1. Extract the ZIP and double-click **START HERE.html**. Click its Google Colab notebook button.
2. In Colab, choose **Runtime → Change runtime type → T4 GPU** (free tier) or **L4 / A100 GPU** (Google AI Pro / Colab Pro), then choose **Runtime → Run all** and keep the tab open.
3. Wait for **READY**, then click **Open the chat**. The supplied app connects automatically.

**No website to create. No Cloudflare account. No local model installation.** Quick Start runs on your own Google Colab GPU and generates a private per-session connection key automatically.

[Open the Colab notebook directly](https://colab.research.google.com/github/zamsonl/zero-gpu-with-local-ai/blob/main/notebooks/colab.ipynb) · [Open the supplied chat app](https://zamsonl.github.io/zero-gpu-with-local-ai/web/)

![Quick Start chat app with example conversation data](docs/media/quick-start.png)

*Actual Quick Start interface with example data. If the supplied page cannot load, open the included `web/index.html` and paste the whole connection link from your notebook.*

Chat, stream thinking, attach documents and pictures when the model supports vision, and export/import chats. History stays in that browser. Quick Start leaves older messages out of the active prompt when needed; it does not summarize them. Fresh Colab sessions download the runtime and model again.

## Google Colab GPU profiles & Google AI Pro

Both Quick Start and Advanced Setup auto-detect your Colab GPU VRAM and pick a matching Qwen build:

| Colab GPU | Plan | Advanced Setup (`PROFILE="auto"`) | Context |
| --- | --- | --- | --- |
| **G4 (96 GB)** | Colab Pro+ / AI Pro | **OpenUncensored Qwen4 35B-A3B `Q8_0`** (+ vision, ungated) | **Up to 256K** |
| **A100 / H100 (80 GB)** | Colab Pro+ / Enterprise | **OpenUncensored Qwen4 35B-A3B `Q6_K`** (+ vision, ungated) | **Up to 256K** |
| **A100 (40 GB)** | Google AI Pro / Colab Pro | **Orcarouter Qwen4 35B-A3B `Mix-31G`** (Ollama 0.40.21) | **Up to 256K** |
| **L4 (24 GB)** | Google AI Pro / Colab Pro | HauhauCS Qwen3.8 27B `Q4_K_P` (+ vision) | Up to 65K |
| **T4 (16 GB)** | Free tier | HauhauCS Qwen3.5 9B `Q6_K` (+ vision) | Up to 32K |
| **v5e-1 / v6e-1 TPU** | TPU runtime | Not supported (Ollama/GGUF require NVIDIA CUDA GPU) | — |

Advanced Setup displays your connected GPU, model name, author, and quantization directly in the website status pill and details panel. If you are a student, **Google AI Pro** (~**RM 24/month** student price in Malaysia; check local pricing and eligibility) is a strong upgrade over free T4: you get **G4 / A100 / L4** GPUs for **Qwen4 35B-A3B** (up to **256K context**), more Colab compute units, and 2 TB Google Drive space to keep models and Qwen-Image 2.1 cached persistently. *(Orcarouter's repo is gated on Hugging Face — click **Agree** once and save a free read `HF_TOKEN` in Colab Secrets for the first cache build; ungated G4/A100-80G `openuncensored-q8` / `openuncensored-q6` plus `qwen4-q5` / `27b-q4` / `9b-q6` profiles need no `HF_TOKEN`.)*

## Advanced Setup — full workspace, Drive cache & local coding

**[Download Advanced Setup — DOWNLOAD ME.zip](https://github.com/zamsonl/zero-gpu-with-local-ai/raw/main/DOWNLOAD%20ME.zip)** · **[Follow the Advanced Setup guide](docs/SETUP.md)**

Use this optional path for **persistent Google Drive caching** (build once on a free CPU Colab runtime so every future GPU VM skips Hugging Face and Ollama downloads), automatic/manual compaction, **Qwen-Image 2.1** generation, live server logs, web search, and the local **OpenCode** coding agent with project files, terminal commands, and Playwright browser tools. It requires your own Cloudflare Worker/D1/R2 setup; follow the linked guide one section at a time.

| What you need | Quick Start.zip | DOWNLOAD ME.zip — Advanced |
| --- | --- | --- |
| Browser chat, streaming thinking, attachments | Yes | Yes |
| Where chats are saved | This browser | Your D1/R2 workspace; local coding history stays on your PC |
| Manual/automatic compaction | No | Yes, using your hosted model |
| Persistent Google Drive model & runtime cache | No | Yes (built once on a free CPU Colab runtime) |
| Local coding agent, terminal and browser tools | No | Yes, through OpenCode |
| Qwen-Image 2.1 generation & web search | No | Yes |
| Website deployment required | No | Yes; setup guide included |

<details>
<summary><strong>Preview the advanced workspace and guided coding setup</strong></summary>

<picture>
  <source media="(max-width: 600px)" srcset="docs/media/chat-mobile.png">
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/chat-dark.png">
  <img src="docs/media/chat.png" alt="Advanced workspace with context controls, reasoning and readable code; example data">
</picture>

![Advanced local coding setup with example project](docs/media/local-setup.png)

These are actual advanced interfaces with example data. Run the included `colab-cache.ipynb` notebook once on a free CPU Colab runtime to store verified Ollama, `cloudflared`, and model files in your Google Drive (`/content/drive/MyDrive/heretic-qwen-cache`). Every later GPU run mounts Drive and copies cached weights directly onto local Colab SSD instead of redownloading.

Compaction retains useful working notes and full history, but summaries can lose details and model context remains finite. Recovery is bounded. The connector uses OpenCode 1.19.5 CLI; the separate Desktop GUI is not configured.

</details>

## Before you start

- Keep your Colab notebooks **private**. Never share your connection link, `RELAY_KEY`, or populated notebook outputs.
- GPU availability, compute units, quotas and session lifetimes depend on Google Colab. Check Colab's [official FAQ](https://research.google.com/colaboratory/faq.html) for current runtime limits and permitted uses.
- When finished, choose **Shut the server down** in the chat — or enable **Settings → Server → Disconnect Colab when browser closes** in Advanced Setup — and Colab releases the GPU runtime automatically (`google.colab.runtime.unassign()`) so it stops using compute units.
- In Quick Start, back up browser chats with **Settings → Your chats → Export all**. Browser data does not automatically follow you to another device.

## How it works

**Quick Start:** your browser connects directly to your Google Colab notebook through its authenticated tunnel. The supplied chat page is static and does not use a maintainer model, private service or GPU account.

**Advanced Setup:** your web workspace and local OpenCode coding agent connect through your own Cloudflare Worker relay to your private Google Colab GPU notebook. D1/R2 store website history and generated images; Google Drive stores your persistent model and runtime cache.

![Advanced architecture: computer, relay and cloud GPU](docs/media/how-it-works.svg)

[Quick Start guide](docs/QUICKSTART.md) · [Advanced Setup](docs/SETUP.md) · [Architecture](docs/ARCHITECTURE.md) · [Privacy](docs/PRIVACY.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Contributing](CONTRIBUTING.md)

Project code is [MIT](LICENSE). Model weights are downloaded upstream, not bundled in either ZIP; see [third-party notices](THIRD_PARTY.md). Provider limits and optional cloud charges still apply; unlimited or permanently free hosting is not guaranteed.

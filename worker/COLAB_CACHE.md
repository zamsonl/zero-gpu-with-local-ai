# Persistent Google Drive Cache for Colab

The Colab server (`heretic-qwen-colab.ipynb`) supports a persistent, SHA256-verified cache stored in Google Drive, built once on a free CPU Colab runtime using `heretic-qwen-colab-cache.ipynb`.

> **Tip — Google AI Pro (student pricing ~RM 24/month):** Free Google Drive (15 GB) fits the shared runtime (~3.7 GB) + `"9b-q6"` (~8.3 GB) for free T4 GPUs. For caching **Qwen4 35B-A3B (`qwen4-q5`, 39.6 GB)** or optional Qwen-Image 2.1 and running on an **A100 40 GB** GPU, **Google AI Pro** (~RM 24/month student price in Malaysia; pricing and eligibility vary by region) provides extra Drive space, better Colab GPUs, and more compute units.

## Layout

```text
/content/drive/MyDrive/heretic-qwen-cache/
  runtime/
    runtime.json              # schema 1 runtime manifest
    ollama-linux-amd64.tar    # uncompressed Ollama 0.40.21 CPU/CUDA distribution (Qwen4 support)
    cloudflared               # pinned cloudflared 2026.10.3 binary
  models/
    qwen4-q5/
      cache.json              # schema 1 model cache manifest (Qwen4 35B-A3B Q5_K_M, ~39.6 GB)
      chat-model.gguf         # Qwen4-35B-A3B-Heretic-Q5_K_M.gguf (core GPU layers + Host-RAM Engram)
      config.json             # Ollama native qwen4 renderer/parser config
      params.json             # Ollama native qwen4 sampling/MTP params
      manifest.json           # Ollama manifest v2
    qwen4-q6/                 # Qwen4 35B-A3B Q6_K (~51.0 GB, A100 80 GB)
    qwen4-q4/                 # Qwen4 35B-A3B Q4_K_M (~36.0 GB, A100 40 GB / L4 24 GB)
    9b-q6/                    # Qwen3.5 9B Q6_K (~8.3 GB, Free T4 16 GB)
    27b-q4/                   # Qwen3.8 27B Q4_K_P (~18.9 GB, L4 24 GB)
    27b-q5/                   # Qwen3.8 27B Q5_K_P (~21.2 GB, A100)
  images/                     # optional (INCLUDE_IMAGES = True, ~18.2 GB)
    images.json               # official Comfy-Org Qwen-Image 2.1 manifest
    diffusion_models/...
    text_encoders/...
    vae/...
    loras/...
```

## How GPU startup uses it

1. `colab-server.py` inspects GPU VRAM via `nvidia-smi` and picks a profile (`PROFILE = "auto"`):
   - **A100 (40 GB)**: `qwen4-q5` — Qwen4 35B-A3B `Q5_K_M` (up to 98K context, batch 256, Ollama `0.40.21`)
   - **A100 / H100 (80 GB)**: `qwen4-q6` — Qwen4 35B-A3B `Q6_K` (up to 131K context, batch 256)
   - **L4 (24 GB)**: `27b-q4` — Qwen3.8 27B `Q4_K_P` (up to 65K context, batch 256; or set `PROFILE = "qwen4-q4"`)
   - **Free T4 (16 GB)**: `9b-q6` — Qwen3.5 9B `Q6_K` (up to 32K context, batch 128)
2. When `USE_DRIVE_CACHE = True`, it mounts Google Drive at `/content/drive` and discovers the matching `models/<profile>/cache.json`, shared `runtime/runtime.json` (matching Ollama `0.40.21` for Qwen4), and optional `images/images.json`.
3. `CACHE_MODE = "auto"` streams large model blobs from Google Drive FUSE onto local Colab SSD using bounded chunks + `posix_fadvise(POSIX_FADV_DONTNEED)` so container RAM stays low and Ollama loads via local NVMe instead of slow FUSE `mmap`. Reruns in the same VM skip blobs that already match in size.
4. Runtime extraction (`ollama` + `cloudflared`) runs in parallel with model staging. Missing or mismatched caches fall back cleanly to parallel Hugging Face / GitHub downloads.
5. When stopped cleanly (website **Shut down**, idle timer, or **Disconnect Colab when browser closes**), `UNASSIGN_ON_STOP = True` automatically calls `google.colab.runtime.unassign()` to release the GPU VM.

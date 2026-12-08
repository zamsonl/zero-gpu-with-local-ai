# Persistent Google Drive Cache for Colab

The Colab server (`heretic-qwen-colab.ipynb`) supports a persistent, SHA256-verified cache stored in Google Drive, built once on a free CPU Colab runtime using `heretic-qwen-colab-cache.ipynb`.

> **Tip — Google AI Pro (student pricing ~RM 24/month):** Free Google Drive (15 GB) fits the shared runtime (~3.5 GB) + `"9b-q6"` (~8.3 GB) for free T4 GPUs. For caching the larger 27B profiles (`"27b-q4"`, `"27b-q5"`) or optional Qwen-Image 2.1 and running on **L4 (24 GB)** or **A100 (40–80 GB)** GPUs, **Google AI Pro** (~RM 24/month student price in Malaysia; pricing and eligibility vary by region) provides extra Drive space, better Colab GPUs, and more compute units.

## Layout

```text
/content/drive/MyDrive/heretic-qwen-cache/
  runtime/
    runtime.json              # schema 1 runtime manifest
    ollama-linux-amd64.tar    # uncompressed Ollama 0.40.11 CPU/CUDA distribution
    cloudflared               # pinned cloudflared 2026.10.3 binary
  models/
    9b-q6/
      cache.json              # schema 1 model cache manifest
      chat-model.gguf         # Qwen3.5 9B Q6_K (~7.36 GB)
      chat-projector.gguf     # BF16 vision projector (~0.92 GB)
      config.json             # Ollama image config
      manifest.json           # Ollama manifest v2
    27b-q4/                   # Qwen3.8 27B Q4_K_P (~18.85 GB)
    27b-q5/                   # Qwen3.8 27B Q5_K_P (~21.15 GB)
    27b-iq3/                  # Qwen3.8 27B IQ3_M (~13.72 GB)
  images/                     # optional (INCLUDE_IMAGES = True, ~18.2 GB)
    images.json               # official Comfy-Org Qwen-Image 2.1 manifest
    diffusion_models/...
    text_encoders/...
    vae/...
    loras/...
```

## How GPU startup uses it

1. `colab-server.py` inspects GPU VRAM via `nvidia-smi` and picks a profile (`PROFILE = "auto"`):
   - T4 (16 GB): `9b-q6` (up to 32K context, batch 128)
   - L4 (24 GB): `27b-q4` (up to 65K context, batch 256)
   - A100/H100 (40–80 GB): `27b-q5` (up to 98K–131K context, batch 256)
2. When `USE_DRIVE_CACHE = True`, it mounts Google Drive at `/content/drive` and discovers the matching `models/<profile>/cache.json`, shared `runtime/runtime.json`, and optional `images/images.json`.
3. `CACHE_MODE = "auto"` streams large model blobs from Google Drive FUSE onto local Colab SSD using bounded chunks + `posix_fadvise(POSIX_FADV_DONTNEED)` so container RAM stays low and Ollama loads via local NVMe instead of slow FUSE `mmap`. Reruns in the same VM skip blobs that already match in size.
4. Runtime extraction (`ollama` + `cloudflared`) runs in parallel with model staging. Missing or mismatched caches fall back cleanly to parallel Hugging Face / GitHub downloads.

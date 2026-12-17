# Persistent Google Drive Cache for Colab

The Colab server (`heretic-qwen-colab.ipynb`) supports a persistent, SHA256-verified cache stored in Google Drive, built once on a free CPU Colab runtime using `heretic-qwen-colab-cache.ipynb`.

## Layout

```text
/content/drive/MyDrive/heretic-qwen-cache/
  runtime/
    runtime.json              # schema 1 runtime manifest
    ollama-linux-amd64.tar    # uncompressed Ollama 0.40.22 CPU/CUDA distribution (>= 0.40.21 for Qwen4)
    cloudflared               # pinned cloudflared 2026.10.3 binary
  models/
    openuncensored-q8/        # OpenUncensored Qwen4 35B-A3B Q8_0 + BF16 vision (~60.3 GB, G4 96 GB · up to 256K ctx)
    openuncensored-q6/        # OpenUncensored Qwen4 35B-A3B Q6_K + BF16 vision (~51.9 GB, A100 80 GB · up to 256K ctx)
    orcarouter-31g/
      cache.json              # schema 1 model cache manifest (Orcarouter Qwen4 35B-A3B Mix-31G, ~30.9 GB)
      chat-model.gguf         # Qwen4-35B-A3B-abliterated-Mix-31G.gguf (core GPU layers + Host-RAM Engram, up to 256K ctx)
      config.json             # Ollama native qwen4 renderer/parser config
      params.json             # Ollama native qwen4 sampling/MTP params
      manifest.json           # Ollama manifest v2
    orcarouter-33g/           # Orcarouter Qwen4 35B-A3B Mix-33G (~33.1 GB, override · up to 256K ctx)
    qwen4-q5/                 # Ungated synthetic0x Qwen4 35B-A3B Q5_K_M (~39.6 GB, A100 40 GB override)
    qwen4-q6/                 # Ungated synthetic0x Qwen4 35B-A3B Q6_K (~51.0 GB, A100 80 GB override)
    qwen4-q4/                 # Ungated synthetic0x Qwen4 35B-A3B Q4_K_M (~36.0 GB, L4/A100 override)
    9b-q6/                    # Qwen3.5 9B Q6_K (~8.3 GB, Free T4 16 GB)
    27b-q4/                   # Qwen3.8 27B Q4_K_P (~18.9 GB, L4 24 GB)
    27b-q5/                   # Qwen3.8 27B Q5_K_P (~21.2 GB, A100 override)
  images/                     # optional (INCLUDE_IMAGES = True, ~18.2 GB)
    images.json               # official Comfy-Org Qwen-Image 2.1 manifest
    diffusion_models/...
    text_encoders/...
    vae/...
    loras/...
```

## How GPU startup uses it

1. `colab-server.py` inspects GPU VRAM via `nvidia-smi` (and detects TPUs to fail fast with a clear GPU prompt) and picks a profile (`PROFILE = "auto"`):
   - **G4 (96 GB — RTX PRO 6000 Blackwell)**: `openuncensored-q8` — OpenUncensored Qwen4 35B-A3B Uncensored `Q8_0` + vision (~60.3 GB, **up to 262,144 / 256K context**, batch 512, Ollama `>= 0.40.21`)
   - **A100 / H100 (80 GB)**: `openuncensored-q6` — OpenUncensored Qwen4 35B-A3B Uncensored `Q6_K` + vision (~51.9 GB, **up to 262,144 / 256K context**, batch 256)
   - **A100 (40 GB)**: `orcarouter-31g` — Orcarouter Qwen4 35B-A3B Abliterated `Mix-31G` (~30.9 GB, **up to 262,144 / 256K context**, batch 256, Ollama `>= 0.40.21`)
   - **L4 (24 GB)**: `27b-q4` — HauhauCS Qwen3.8 27B `Q4_K_P` (up to 65K context, batch 256; or set `PROFILE = "qwen4-q4"`)
   - **Free T4 (16 GB)**: `9b-q6` — HauhauCS Qwen3.5 9B `Q6_K` (up to 32K context, batch 128)
   - **v5e-1 / v6e-1 TPU**: Detected and rejected cleanly — Ollama/GGUF require an NVIDIA CUDA GPU (`G4`, `A100`, `L4`, or `T4`).
   - **Gated repo note (`orcarouter`)**: Click **Agree** once on `huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF` and store your read token as `HF_TOKEN` in Colab Secrets (key icon on the left) for the first download or cache build. Once cached in Google Drive, subsequent GPU starts read purely from Drive and need no Hugging Face login.
2. When `USE_DRIVE_CACHE = True`, it mounts Google Drive at `/content/drive` and discovers the matching `models/<profile>/cache.json`, shared `runtime/runtime.json` (Ollama `>= 0.40.21` for Qwen4), and optional `images/images.json`.
3. `CACHE_MODE = "auto"` streams large model blobs from Google Drive FUSE onto local Colab SSD using bounded chunks + `posix_fadvise(POSIX_FADV_DONTNEED)` so container RAM stays low and Ollama loads via local NVMe instead of slow FUSE `mmap`. Reruns in the same VM skip blobs that already match in size.
4. Runtime extraction (`ollama` + `cloudflared`) runs in parallel with model staging. Missing or mismatched caches fall back cleanly to parallel Hugging Face / GitHub downloads.
5. When stopped cleanly (website **Shut down**, idle timer, or **Disconnect Colab when browser closes**), `UNASSIGN_ON_STOP = True` automatically calls `google.colab.runtime.unassign()` to release the GPU VM.

> **Google AI Pro tip (~RM 24/month student price):** Free Google Drive (15 GB) fits the shared runtime (~3.7 GB) + `9b-q6` (~8.3 GB). For **Qwen4 35B-A3B** (`orcarouter-31g`, `openuncensored-q6`, `openuncensored-q8`) or optional Qwen-Image 2.1 (~18.2 GB) — plus **G4 / A100 / L4** GPUs — **Google AI Pro** (~RM 24/month student price in Malaysia; regional pricing and eligibility vary) includes 2 TB Google Drive storage and better GPUs.

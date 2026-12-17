"""Rebuild the credential-free Colab server and Google Drive cache-builder notebooks."""
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
PARTS = ("notebook-log.py", "colab-cache.py", "colab-stream-proxy.py", "colab-jobs.py", "colab-web.py", "colab-runtime.py")


def deployment_origin():
    if "--public" in sys.argv:
        return ""
    for name in ("deployment.local.json", "deployment.json"):
        file = ROOT.parent / "client" / "agent" / name
        if file.exists():
            value = json.loads(file.read_text(encoding="utf-8")).get("relay_origin", "")
            if not value:
                return ""
            parsed = urlsplit(value)
            if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/"):
                raise ValueError("Invalid configured relay origin")
            return parsed.scheme + "://" + parsed.netloc
    return ""


def shared_runtime_source():
    source = "\n\n".join((ROOT / "src" / name).read_text(encoding="utf-8") for name in PARTS)
    replacements = {
        "__RELAY__": repr(deployment_origin()),
        "__LAUNCH_TOKEN__": repr(""),
        "__QUANT__": repr("Q6_K"),
        "__CACHE_ID__": repr(""),
        "__BATCH_SIZE__": "128",
        "__PROFILE_ID__": repr("colab:9b-q6:kv-q8_0:b128"),
        "__CONTEXTS__": "[32768, 24576, 16384, 8192]",
        "__VISION__": "None",
    }
    for marker, value in replacements.items():
        source = source.replace(marker, value)
    compile(source, "<shared-colab-runtime>", "exec")
    return source


def _cell(kind, source):
    return {
        "cell_type": kind,
        "metadata": {},
        "source": source.splitlines(keepends=True),
        **({"execution_count": None, "outputs": []} if kind == "code" else {}),
    }


def notebook():
    introduction = """# Heretic Qwen — Google Colab Server

Runs **Heretic Qwen** on Google Colab with persistent **Google Drive caching** (no redownloading models or Ollama on every new VM), automatic GPU profile selection, vision, web search, **Qwen-Image 2.1 Images mode**, live operational logs, website shutdown controls, and **local OpenCode coding agent** support.

### Automatic GPU profiles (`PROFILE = "auto"`)
- **G4 (96 GB VRAM — NVIDIA RTX PRO 6000 Blackwell)** → **OpenUncensored Qwen4 35B-A3B Uncensored `Q8_0`** (+ vision), **up to 262,144 / 256K context**, batch 512, q8_0 KV, ungated
- **A100 / H100 (80 GB VRAM)** → **OpenUncensored Qwen4 35B-A3B Uncensored `Q6_K`** (+ vision), **up to 262,144 / 256K context**, batch 256, q8_0 KV, ungated
- **A100 (40 GB VRAM, Google AI Pro / Colab Pro)** → **Orcarouter Qwen4 35B-A3B Abliterated `Mix-31G`** (~30.9 GB), **up to 262,144 / 256K context**, batch 256, q8_0 KV (core MoE layers 100% on GPU, Engram lookup in Host RAM)
- **L4 (24 GB VRAM)** → **HauhauCS Qwen3.8 27B `Q4_K_P`** (+ vision), up to 65K context, batch 256, q8_0 KV (or set `PROFILE = "qwen4-q4"` for ungated Qwen4 35B-A3B `Q4_K_M`)
- **T4 (16 GB VRAM, free tier)** → **HauhauCS Qwen3.5 9B `Q6_K`** (+ vision), up to 32K context, batch 128, q8_0 KV
- **v5e-1 / v6e-1 TPU** → Not supported (Ollama and GGUF require NVIDIA CUDA GPUs; detected cleanly with a prompt to switch to G4, A100, L4, or T4).
- You can also set `PROFILE` explicitly (`"openuncensored-q8"`, `"openuncensored-q6"`, `"orcarouter-31g"`, `"orcarouter-33g"`, `"qwen4-q5"`, `"qwen4-q6"`, `"qwen4-q4"`, `"27b-q5"`, `"27b-q4"`, `"27b-iq3"`, or `"9b-q6"`).

> **Tip — Google AI Pro (student pricing ~RM 24/month):** Students can get **Google AI Pro** at student pricing (around **RM 24/month** in Malaysia; regional pricing and eligibility apply), unlocking **G4 / A100 / L4** GPUs for **Qwen4 35B-A3B** (up to 256K context), more compute units, and 2 TB Google Drive storage for caching models persistently.

### First-time setup
1. **For Orcarouter Qwen4 (`orcarouter-31g`, A100 40 GB default):** Open `huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF`, click **Agree** once, then add your Hugging Face read token as **`HF_TOKEN`** in Colab **Secrets** (key icon on the left) and turn on **Notebook access**. *(Only needed on the first download or cache build — once cached in Drive, or when using ungated G4 / A100-80G / L4 / T4 profiles, future runs need no HF login.)*
2. *(Optional, recommended)* Run **`heretic-qwen-colab-cache.ipynb`** once on a **free CPU runtime** to save Ollama `0.40.22`, `cloudflared`, and your chosen model(s) into Google Drive (`/content/drive/MyDrive/heretic-qwen-cache`). Every future GPU run reuses that cache automatically.
3. Select an NVIDIA **GPU runtime** (`Runtime → Change runtime type → G4, A100, L4, or T4 GPU`).
4. In Colab **Secrets** (the key icon in the left sidebar), add **`QWEN_RELAY_KEY`** with the same random `RELAY_KEY` you created in Cloudflare (`npx wrangler secret put RELAY_KEY`) and turn on **Notebook access**. Otherwise the server cell prompts in a hidden input.
5. Choose **Runtime → Run all** (`Ctrl+F9`) and keep the tab open. Return to the website (or start the local OpenCode helper).

On clean shutdown (website **Shut down**, idle timeout, or optional **Disconnect when browser closes** in Settings), the notebook automatically releases the Colab GPU runtime (`UNASSIGN_ON_STOP = True`) so it stops using compute units.
"""
    configuration = """# Configure profile, context cap and Google Drive cache.
COLAB_CONFIG = {
    "RELAY": __DEPLOYMENT_ORIGIN__,  # Your relay URL; asked interactively if blank.
    "PROFILE": "auto",               # "auto" | "openuncensored-q8" | "openuncensored-q6" | "orcarouter-31g" | "orcarouter-33g" | "qwen4-q5" | "qwen4-q6" | "qwen4-q4" | "9b-q6" | "27b-q4" | "27b-q5"
    "CONTEXT": None,                 # None = profile default max (up to 262144 on A100/G4); or e.g. 65536, 131072, 196608, 262144
    "USE_DRIVE_CACHE": True,         # Mount Google Drive and reuse cached runtime/models if present.
    "CACHE_DIR": "/content/drive/MyDrive/heretic-qwen-cache",
    "CACHE_MODE": "auto",            # "auto" copies Drive files to local SSD for fast loading; or "symlink".
    "MODEL_DIR": "/content/ollama-models",  # Reused by reruns in this VM.
    "UNASSIGN_ON_STOP": True,        # Automatically release the Colab GPU runtime when stopped.
}
"""
    configuration = configuration.replace("__DEPLOYMENT_ORIGIN__", repr(deployment_origin()))
    runner = (
        "#@title Start Heretic Qwen server (chat, vision, web search, Images & OpenCode)\n"
        "COLAB_RUNTIME_SOURCE = " + repr(shared_runtime_source()) + "\n\n"
        + (ROOT / "src/colab-server.py").read_text(encoding="utf-8")
    )
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "colab": {"name": "Heretic Qwen Colab.ipynb", "provenance": []},
            "accelerator": "GPU",
            "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        },
        "cells": [_cell("markdown", introduction), _cell("code", configuration), _cell("code", runner)],
    }


def cache_builder_notebook():
    introduction = """# Heretic Qwen — Google Drive Cache Builder (CPU Only)

Run this notebook **once** on a **free CPU runtime** (`Runtime → Change runtime type → CPU`, no GPU needed) to populate a verified, persistent cache in your Google Drive.

When you later start **`heretic-qwen-colab.ipynb`** on a GPU runtime, it mounts Google Drive and reuses your saved Ollama runtime, `cloudflared`, and model files — skipping Hugging Face and GitHub downloads on every fresh Colab VM.

### Storage sizes
- **Shared runtime** (Ollama `0.40.22` + `cloudflared`, stored once): **~3.7 GB**
- **`"openuncensored-q8"`** (G4 96 GB default — OpenUncensored Qwen4 35B-A3B `Q8_0` + vision, up to 256K context; ungated): **+60.3 GB**
- **`"openuncensored-q6"`** (A100 80 GB default — OpenUncensored Qwen4 35B-A3B `Q6_K` + vision, up to 256K context; ungated): **+51.9 GB**
- **`"orcarouter-31g"`** (A100 40 GB default — Orcarouter Qwen4 35B-A3B Abliterated `Mix-31G`, up to 256K context; requires `HF_TOKEN`): **+30.9 GB**
- **`"orcarouter-33g"`** (Orcarouter Qwen4 35B-A3B Abliterated `Mix-33G`, up to 256K context; requires `HF_TOKEN`): **+33.1 GB**
- **`"qwen4-q5"`** (Ungated A100 40 GB override — synthetic0x Qwen4 35B-A3B Q5_K_M): **+39.6 GB**
- **`"qwen4-q6"`** (Ungated A100 80 GB override — synthetic0x Qwen4 35B-A3B Q6_K): **+51.0 GB**
- **`"qwen4-q4"`** (Ungated A100/L4 override — synthetic0x Qwen4 35B-A3B Q4_K_M): **+36.0 GB**
- **`"9b-q6"`** (Free T4 16 GB — Qwen3.5 9B Q6_K, fits free 15 GB Drive): **+8.3 GB**
- **`"27b-q4"`** (L4 24 GB — Qwen3.8 27B Q4_K_P): **+18.9 GB**
- **`"27b-q5"`** (A100 override — Qwen3.8 27B Q5_K_P): **+21.2 GB**
- **`INCLUDE_IMAGES = True`** (optional official Qwen-Image 2.1, shared): **+18.2 GB**

> **Gated model note (`orcarouter-31g` / `orcarouter-33g`):** Click **Agree** once on `huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF` and add your Hugging Face read token as **`HF_TOKEN`** in Colab **Secrets** (key icon on the left, turn on **Notebook access**). Once saved into Drive here, future GPU sessions need no `HF_TOKEN` at all.

> **Tip — Google AI Pro (student pricing ~RM 24/month):** Free Google Drive (15 GB) fits the shared runtime + `"9b-q6"`. To cache **Orcarouter Qwen4 35B-A3B (`orcarouter-31g`, 30.9 GB)** or **OpenUncensored `Q6_K`/`Q8_0`** and run them on **G4 / A100 / L4** GPUs with up to **256K context**, **Google AI Pro** (~RM 24/month student price in Malaysia; regional pricing and eligibility vary) includes 2 TB Google Drive storage alongside better GPUs and more compute units.

Re-running this notebook is safe and idempotent: already-verified files in Drive are skipped automatically, so you can add more profiles or image models later.
"""
    configuration = """# Choose which model profiles to save in Google Drive.
CACHE_CONFIG = {
    "PROFILES": ["orcarouter-31g"], # Any subset of: "openuncensored-q8", "openuncensored-q6", "orcarouter-31g", "orcarouter-33g", "qwen4-q5", "qwen4-q6", "qwen4-q4", "9b-q6", "27b-q4", "27b-q5", "27b-iq3"
    "INCLUDE_IMAGES": False,  # Set True to also cache official Qwen-Image 2.1 (~18.2 GB)
    "CACHE_DIR": "/content/drive/MyDrive/heretic-qwen-cache",
}
"""
    builder_source = (
        "#@title Build & verify persistent Google Drive cache (CPU runtime)\n"
        + (ROOT / "src/colab-cache.py").read_text(encoding="utf-8")
        + "\n\n"
        + (ROOT / "src/colab-cache-builder.py").read_text(encoding="utf-8")
    )
    compile(builder_source, "<colab-cache-builder>", "exec")
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "colab": {"name": "Heretic Qwen Colab Cache Builder.ipynb", "provenance": []},
            "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        },
        "cells": [_cell("markdown", introduction), _cell("code", configuration), _cell("code", builder_source)],
    }


if __name__ == "__main__":
    notebooks_dir = ROOT / "public/notebooks"
    notebooks_dir.mkdir(parents=True, exist_ok=True)
    server_nb = notebooks_dir / "heretic-qwen-colab.ipynb"
    cache_nb = notebooks_dir / "heretic-qwen-colab-cache.ipynb"
    server_nb.write_text(json.dumps(notebook(), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    cache_nb.write_text(json.dumps(cache_builder_notebook(), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print("Built", server_nb.name, "and", cache_nb.name)

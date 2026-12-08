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
- **T4 (16 GB VRAM, Colab free tier)** → **Qwen3.5 9B Q6_K**, up to 32K context, batch 128, q8_0 KV
- **L4 (24 GB VRAM, Google AI Pro / Colab Pro)** → **Qwen3.8 27B Q4_K_P**, up to 65K context, batch 256, q8_0 KV
- **A100 / H100 (40–80 GB VRAM, Google AI Pro / Colab Pro)** → **Qwen3.8 27B Q5_K_P**, up to 98K–131K context, batch 256, q8_0 KV
- You can also set `PROFILE` explicitly (`"9b-q6"`, `"27b-iq3"`, `"27b-q4"`, or `"27b-q5"`).

> **Tip — Google AI Pro (student pricing ~RM 24/month):** Students can get **Google AI Pro** at student pricing (around **RM 24/month** in Malaysia; regional pricing and eligibility apply), which unlocks better Colab GPUs (**L4 24 GB** and **A100 40–80 GB**), more compute units, and extra Google Drive storage for caching the larger 27B models. Free Colab T4 still works for the 9B profile.

### First-time setup
1. *(Optional, recommended)* Run **`heretic-qwen-colab-cache.ipynb`** once on a **free CPU runtime** to save Ollama, cloudflared, and your chosen model(s) into Google Drive (`/content/drive/MyDrive/heretic-qwen-cache`). Every future GPU run reuses that cache automatically.
2. Select a **GPU runtime** (`Runtime → Change runtime type`).
3. In Colab **Secrets** (the key icon in the left sidebar), add **`QWEN_RELAY_KEY`** with your relay key and turn on notebook access. Otherwise the server cell prompts in a hidden input.
4. Choose **Runtime → Run all** (`Ctrl+F9`) and keep the tab open. Return to the website (or start the local OpenCode helper).

Stop the cell and disconnect the Colab runtime when finished to stop using Colab compute units.
"""
    configuration = """# Configure profile, context cap and Google Drive cache.
COLAB_CONFIG = {
    "RELAY": __DEPLOYMENT_ORIGIN__,  # Your relay URL; asked interactively if blank.
    "PROFILE": "auto",               # "auto" | "9b-q6" | "27b-iq3" | "27b-q4" | "27b-q5"
    "CONTEXT": None,                 # None = profile default max; or e.g. 32768, 65536, 98304, 131072
    "USE_DRIVE_CACHE": True,         # Mount Google Drive and reuse cached runtime/models if present.
    "CACHE_DIR": "/content/drive/MyDrive/heretic-qwen-cache",
    "CACHE_MODE": "auto",            # "auto" copies Drive files to local SSD for fast loading; or "symlink".
    "MODEL_DIR": "/content/ollama-models",  # Reused by reruns in this VM.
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
- **Shared runtime** (Ollama + cloudflared, stored once): **~3.5 GB**
- **`"9b-q6"`** (Colab Free T4 16 GB): **+8.3 GB** (fits on free 15 GB Google Drive with runtime)
- **`"27b-iq3"`** (T4/L4 manual override): **+13.7 GB**
- **`"27b-q4"`** (Google AI Pro / Colab Pro L4 24 GB): **+18.9 GB**
- **`"27b-q5"`** (Google AI Pro / Colab Pro A100 40–80 GB): **+21.2 GB**
- **`INCLUDE_IMAGES = True`** (optional official Qwen-Image 2.1, shared): **+18.2 GB**

> **Tip:** Free Google Drive (15 GB) fits the shared runtime + `"9b-q6"`. If you want to cache the larger 27B profiles or image model and run them on **L4** or **A100** GPUs, **Google AI Pro** (around **RM 24/month with student pricing** in Malaysia; regional pricing and eligibility vary) includes extra Google Drive storage alongside better Colab GPUs and more compute units.

Re-running this notebook is safe and idempotent: already-verified files in Drive are skipped automatically, so you can add more profiles or image models later.
"""
    configuration = """# Choose which model profiles to save in Google Drive.
CACHE_CONFIG = {
    "PROFILES": ["9b-q6"],   # Any subset of: "9b-q6", "27b-iq3", "27b-q4", "27b-q5"
    "INCLUDE_IMAGES": False, # Set True to also cache official Qwen-Image 2.1 (~18.2 GB)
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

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
- **G4 (96 GB VRAM — NVIDIA RTX PRO 6000 Blackwell)** & **A100 / H100 (80 GB VRAM)** → **AtomicChat Muse Glimmer 1.5 30B Uncensored `Q8_0`** (29.6 GB + 3.9 GB BF16 vision), **up to 256K context**, batch 512, q8_0 KV, ungated (74.1% DeepSWE v1.1, 0.0077 KL, 0% refusals)
- **A100 (40 GB VRAM, Google AI Pro / Colab Pro)** → **AtomicChat Muse Glimmer 1.5 30B Uncensored `Q6_K`** (22.9 GB + 3.9 GB BF16 vision), **up to 256K context**, batch 256, q8_0 KV, ungated (96.85% BF16 top-1)
- **L4 (24 GB VRAM)** → **AtomicChat Muse Glimmer 1.5 30B Uncensored `IQ4_XS`** (15.2 GB + 3.9 GB BF16 vision), **up to 128K context**, batch 256, q8_0 KV, ungated (94.91% BF16 top-1)
- **T4 (16 GB VRAM, free tier)** → **HauhauCS Qwen3.5 9B `Q6_K`** (+ vision), up to 32K context, batch 128, q8_0 KV *(optional text-only coding override: `"muse-rco"`, 10.65 GB)*
- **v5e-1 / v6e-1 TPU** → Not supported (Ollama and GGUF require NVIDIA CUDA GPUs; the notebook detects TPUs cleanly and prompts to switch to G4, A100, L4, or T4).
- Explicit `PROFILE` overrides (also hot-switchable live from the website's **Model** picker without disconnecting!): `"muse-q8"`, `"muse-q6"`, `"muse-q5"`, `"muse-iq4"`, `"muse-rco"`, `"hauhau-q8"`, `"hauhau-q6"`, `"hauhau-q5"`, `"hauhau-q4"`, `"openuncensored-q8"`, `"openuncensored-q6"`, `"orcarouter-31g"`, `"orcarouter-33g"`, `"qwen4-q5"`, `"qwen4-q6"`, `"qwen4-q4"`, `"27b-q5"`, `"27b-q4"`, `"27b-iq3"`, or `"9b-q6"`.

### First-time setup
1. *(Optional, only for gated Orcarouter profiles)* Accept the model license at `huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF` and add **`HF_TOKEN`** in Colab **Secrets** with **Notebook access**. The default **Muse Glimmer 1.5** profiles (`muse-q8/q6/q5/iq4/rco`) and **HauhauCS Qwen4 Balanced** profiles (`hauhau-q8/q6/q5/q4`) are ungated and need **no** HF token.
2. *(Recommended)* Run **`heretic-qwen-colab-cache.ipynb`** once on a **free CPU runtime** to save Ollama `0.40.25`, `cloudflared`, and your target profile(s) into Google Drive (`/content/drive/MyDrive/heretic-qwen-cache`). Every future GPU run reuses that cache automatically.
3. Select an NVIDIA **GPU runtime** (`Runtime → Change runtime type → G4, A100, L4, or T4 GPU`).
4. In Colab **Secrets**, add **`QWEN_RELAY_KEY`** with your relay key and turn on **Notebook access**. Otherwise the server cell prompts in a hidden input.
5. Choose **Runtime → Run all** (`Ctrl+F9`) and keep the tab open. Return to the website to chat, hot-switch Colab models, or select a Cloud API model (such as DeepSeek-V4.1-Flash-1214 Uncensored).

On clean shutdown (website **Shut down**, idle timeout, or optional **Disconnect when browser closes** in Settings), the notebook automatically releases the Colab GPU runtime (`UNASSIGN_ON_STOP = True`) so it stops using compute units.
"""
    configuration = """# Configure profile, context cap and Google Drive cache.
COLAB_CONFIG = {
    "RELAY": __DEPLOYMENT_ORIGIN__,  # Your relay URL; asked interactively if blank.
    "PROFILE": "auto",               # "auto" | "muse-q8" | "muse-q6" | "muse-q5" | "muse-iq4" | "muse-rco" | "hauhau-q8" | "hauhau-q6" | "hauhau-q5" | "hauhau-q4" | "openuncensored-q8" | "openuncensored-q6" | "orcarouter-31g" | "orcarouter-33g" | "9b-q6" | "27b-q4" | "27b-q5"
    "CONTEXT": None,                 # None = up to 262144 (256K) on A100/G4; or e.g. 65536, 131072, 196608, 262144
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
            "colab": {"name": "Heretic Qwen Colab.ipynb", "gpuType": "A100", "provenance": []},
            "accelerator": "GPU",
            "gpuClass": "premium",
            "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        },
        "cells": [_cell("markdown", introduction), _cell("code", configuration), _cell("code", runner)],
    }


def cache_builder_notebook():
    introduction = """# Heretic Qwen — Google Drive Cache Builder (CPU Only)

Run this notebook **once** on a **free CPU runtime** (`Runtime → Change runtime type → CPU`, no GPU needed) to populate a verified, persistent cache in your Google Drive.

When you later start **`heretic-qwen-colab.ipynb`** on a GPU runtime, it mounts Google Drive and reuses your saved Ollama runtime, `cloudflared`, and model files — skipping Hugging Face and GitHub downloads on every fresh Colab VM.

### Storage sizes
- **Shared runtime** (Ollama `0.40.25` + `cloudflared`, stored once): **~3.8 GB**
- **`"muse-q8"`** (G4 96 GB & A100 80 GB default — AtomicChat Muse Glimmer 1.5 30B `Q8_0` + BF16 vision, up to **256K ctx**, ungated): **+33.5 GB**
- **`"muse-q6"`** (A100 40 GB default — AtomicChat Muse Glimmer 1.5 30B `Q6_K` + BF16 vision, up to **256K ctx**, ungated): **+26.7 GB**
- **`"muse-q5"`** (AtomicChat Muse Glimmer 1.5 30B `Q5_K_M` + BF16 vision, up to **256K ctx**, ungated): **+23.7 GB**
- **`"muse-iq4"`** (L4 24 GB default — AtomicChat Muse Glimmer 1.5 30B `IQ4_XS` + BF16 vision, up to **128K ctx**, ungated): **+19.1 GB**
- **`"muse-rco"`** (T4 16 GB coding option — AtomicChat Muse Glimmer 1.5 30B `IQ3_S_RCO`, text-only, ungated): **+10.7 GB**
- **`"hauhau-q8"`** (HauhauCS Qwen4 35B-A3B Balanced `Q8_K_P` + F16 vision, up to **256K ctx**, ungated): **+61.4 GB**
- **`"hauhau-q6"`** (HauhauCS Qwen4 35B-A3B Balanced `Q6_K_P` + F16 vision, up to **256K ctx**, ungated): **+52.7 GB**
- **`"hauhau-q5"`** (HauhauCS Qwen4 35B-A3B Balanced `Q5_K_P` + F16 vision, up to **256K ctx**, ungated): **+49.0 GB**
- **`"hauhau-q4"`** (HauhauCS Qwen4 35B-A3B Balanced `Q4_K_P` + F16 vision, 24–30 GB override, ungated): **+45.1 GB**
- **`"openuncensored-q8"`** (OpenUncensored Qwen4 35B-A3B `Q8_0` + BF16 vision, ungated): **+60.3 GB**
- **`"openuncensored-q6"`** (OpenUncensored Qwen4 35B-A3B `Q6_K` + BF16 vision, ungated): **+51.9 GB**
- **`"orcarouter-31g"`** (Orcarouter Qwen4 35B-A3B `Mix-31G`, text-only, requires `HF_TOKEN` secret): **+30.9 GB**
- **`"orcarouter-33g"`** (Orcarouter Qwen4 35B-A3B `Mix-33G`, text-only, requires `HF_TOKEN` secret): **+33.1 GB**
- **`"9b-q6"`** (Free T4 16 GB — Qwen3.5 9B `Q6_K`, fits free 15 GB Drive): **+8.3 GB**
- **`"27b-q4"`** (L4 24 GB — Qwen3.8 27B `Q4_K_P`): **+18.9 GB**
- **`"27b-q5"`** (Dense 27B `Q5_K_P`): **+21.1 GB**
- **`INCLUDE_IMAGES = True`** (optional official Qwen-Image 2.1, shared): **+18.2 GB**

The default Muse Glimmer 1.5 and HauhauCS Balanced profiles are ungated. For optional gated Orcarouter profiles, accept the license once on `huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF` and add **`HF_TOKEN`** in Colab **Secrets** (key icon in the left sidebar) with **Notebook access** enabled.

Re-running this notebook is safe and idempotent: already-verified files in Drive are skipped automatically, so you can add more profiles or image models later.
"""
    configuration = """# Choose which model profiles to save in Google Drive.
CACHE_CONFIG = {
    "PROFILES": ["muse-q6"], # Any subset of: "muse-q8", "muse-q6", "muse-q5", "muse-iq4", "muse-rco", "hauhau-q8", "hauhau-q6", "hauhau-q5", "hauhau-q4", "openuncensored-q8", "openuncensored-q6", "orcarouter-31g", "orcarouter-33g", "9b-q6", "27b-q4", "27b-q5"
    "INCLUDE_IMAGES": False,        # Set True to also cache official Qwen-Image 2.1 (~18.2 GB)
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

"""One-time CPU Google Colab cache builder for Google Drive.

Builds a verified persistent cache in Google Drive (Colab's equivalent of a Kaggle Dataset),
using the same schema-1 cache format validated by colab-cache.py:
  <CACHE_DIR>/runtime/runtime.json        (shared Ollama 0.40.25 tar + cloudflared 2026.10.3)
  <CACHE_DIR>/models/<profile>/cache.json (per-profile GGUF + optional projector/params + Ollama manifest)
  <CACHE_DIR>/images/images.json          (optional official Comfy-Org Qwen-Image 2.1 files)

Run on a FREE CPU Colab runtime (no GPU needed). Re-running is idempotent: verified files
already present in Drive are skipped immediately.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import getpass
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request

USER_AGENT = "heretic-qwen-colab-cache-builder/1"
BLOCK = 4 * 1024 * 1024
RANGE_CHUNK_BYTES = 128 * 1024 * 1024
RANGE_WORKERS = 8
RELEASE_BYTES = 32 * 1024 * 1024
MODEL_NAME = "qwen3.8-hauhau"

OLLAMA_VERSION = "0.40.25"
OLLAMA_URL = "https://github.com/ollama/ollama/releases/download/v0.40.25/ollama-linux-amd64.tar.zst"
OLLAMA_SIZE = 1756992961
OLLAMA_SHA = "48dae470e2cf4a5d42d36dcf8a9364facef4bd277bf2a7a5e7518a9991d4ef99"

CLOUDFLARED_VERSION = "2026.10.3"
CLOUDFLARED_URL = "https://github.com/cloudflare/cloudflared/releases/download/2026.10.3/cloudflared-linux-amd64"
CLOUDFLARED_SIZE = 40227721
CLOUDFLARED_SHA = "053b80b0a23031a038fdbf3c073f59f82b8f1f152aa67971d7383ffafc0dbab0"

IMAGE_REPO = "Comfy-Org/Qwen-Image-2.1"
IMAGE_REVISION = "0217efd1d9c9452e84f6448903d6e21bfa171ffd"
IMAGE_FILES = [
    ("diffusion_models", "diffusion_models/qwen_image_2.1_int8_convrot.safetensors",
     7256783064, "cb74113cb03faecd79611b01fd7fd642f0aa60d6f0b95086abee214d75eaa57d"),
    ("text_encoders", "text_encoders/qwen3vl_8b_int8_convrot.safetensors",
     9350798360, "8bfd0f6e12abf2d2d697ecc888e5e90b0d6741d6708f05799f53afa560452e8f"),
    ("vae", "vae/qwen_image_2.1_vae_bf16.safetensors",
     675509688, "bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9"),
    ("loras", "loras/qwen_image_2.1_turbo_lora_avg_rank_178_bf16.safetensors",
     913314512, "208dd43250e1e01467ba190572ae2e7107a7870ec1ff026bc65f791fa1e80e95"),
]

QWEN4_DEFAULT_PARAMS = {
    "draft_num_predict": 4,
    "min_p": 0,
    "presence_penalty": 0,
    "repeat_penalty": 1,
    "temperature": 1,
    "top_k": 20,
    "top_p": 0.95,
}
MUSE_GLIMMER_DEFAULT_PARAMS = {
    "temperature": 1,
    "top_k": 64,
    "top_p": 0.95,
}

# Exact pinned profiles matching colab-server.py.
PROFILES = {
    "muse-q8": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Uncensored Q8_0 (Colab A100 80 GB / G4 96 GB · up to 256K ctx + vision)",
        "family": "muse-glimmer",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "Q8_0",
        "cache_id": "colab-cache-v4-muse-q8-e7a89419e5ef",
        "files": [
            ("model", "Muse-Glimmer-1.5-30B-Uncensored-Q8_0.gguf", "chat-model.gguf",
             29612982752, "804a11de4dda3d941ff43a3e3fb279288d0d5cf27a92a1e0624ec807b3dd20d7"),
            ("projector", "mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "chat-projector.gguf",
             3852786720, "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057"),
        ],
    },
    "muse-q6": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Uncensored Q6_K (Colab A100 40 GB · up to 256K ctx + vision)",
        "family": "muse-glimmer",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "Q6_K",
        "cache_id": "colab-cache-v4-muse-q6-e7a89419e5ef",
        "files": [
            ("model", "Muse-Glimmer-1.5-30B-Uncensored-Q6_K.gguf", "chat-model.gguf",
             22867239904, "090ef24490baf0a13ce916e9e9f0144fe0bd451981b9f0e3cb3a27e76b498ef4"),
            ("projector", "mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "chat-projector.gguf",
             3852786720, "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057"),
        ],
    },
    "muse-q5": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Uncensored Q5_K_M (24–30 GB GPU · up to 256K ctx + vision)",
        "family": "muse-glimmer",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "Q5_K_M",
        "cache_id": "colab-cache-v4-muse-q5-e7a89419e5ef",
        "files": [
            ("model", "Muse-Glimmer-1.5-30B-Uncensored-Q5_K_M.gguf", "chat-model.gguf",
             19811400416, "5a2784cd68d257d42f2507a78ca6da02e13106ccd9dd054e3f64fc8d730878a1"),
            ("projector", "mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "chat-projector.gguf",
             3852786720, "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057"),
        ],
    },
    "muse-iq4": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Uncensored IQ4_XS (Colab L4 24 GB · up to 128K ctx + vision)",
        "family": "muse-glimmer",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "IQ4_XS",
        "cache_id": "colab-cache-v4-muse-iq4-e7a89419e5ef",
        "files": [
            ("model", "Muse-Glimmer-1.5-30B-Uncensored-IQ4_XS.gguf", "chat-model.gguf",
             15218454464, "be1dfc821e7e89b16e372dff19dd22302385d3dde77ecf9c0e4290695734f9c7"),
            ("projector", "mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "chat-projector.gguf",
             3852786720, "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057"),
        ],
    },
    "muse-rco": {
        "label": "AtomicChat Muse Glimmer 1.5 30B RCO IQ3_S_RCO (Colab T4 16 GB coding option · text-only)",
        "family": "muse-glimmer",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "IQ3_S_RCO",
        "cache_id": "colab-cache-v4-muse-rco-e7a89419e5ef",
        "files": [
            ("model", "Muse-Glimmer-1.5-30B-Uncensored-RCO-10650M-IQ3_S_RCO.gguf", "chat-model.gguf",
             10649952448, "4f6695bf45e374ca2115ba8c8c2989314474f6d72f16bd2af273a53f2ddf69f8"),
        ],
    },
    "hauhau-q8": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q8_K_P (Colab A100 80 GB / G4 96 GB · up to 256K ctx + vision)",
        "family": "qwen4exp",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q8_K_P",
        "cache_id": "colab-cache-v3-hauhau-q8-075040658881",
        "files": [
            ("model", "Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q8_K_P.gguf", "chat-model.gguf",
             60488807232, "aec30ecdf08532442fd510875f99c6ee14bcad8a257643f883b14087475d5ef4"),
            ("projector", "mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "chat-projector.gguf",
             899283872, "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be"),
        ],
    },
    "hauhau-q6": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q6_K_P (Colab A100 80 GB / G4 96 GB · up to 256K ctx + vision)",
        "family": "qwen4exp",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q6_K_P",
        "cache_id": "colab-cache-v3-hauhau-q6-075040658881",
        "files": [
            ("model", "Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q6_K_P.gguf", "chat-model.gguf",
             51773567808, "b1707d793e1b8eb43253f585b2461dd130c3cfe64b04128ac3d08ca60cfdbdd1"),
            ("projector", "mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "chat-projector.gguf",
             899283872, "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be"),
        ],
    },
    "hauhau-q5": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q5_K_P (Colab A100 40 GB · up to 256K ctx + vision)",
        "family": "qwen4exp",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q5_K_P",
        "cache_id": "colab-cache-v3-hauhau-q5-075040658881",
        "files": [
            ("model", "Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q5_K_P.gguf", "chat-model.gguf",
             48097146176, "df554e19064fa476d3e38a1026f10448a533ef7ce3a800df1fbc33a57ff6221b"),
            ("projector", "mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "chat-projector.gguf",
             899283872, "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be"),
        ],
    },
    "hauhau-q4": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q4_K_P (24–30 GB GPU override · up to 256K ctx + vision)",
        "family": "qwen4exp",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q4_K_P",
        "cache_id": "colab-cache-v3-hauhau-q4-075040658881",
        "files": [
            ("model", "Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q4_K_P.gguf", "chat-model.gguf",
             44172173120, "7587cadd6b8fe3947d47dc351578f9dc35c7c48646054283d18456dd32d398fd"),
            ("projector", "mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "chat-projector.gguf",
             899283872, "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be"),
        ],
    },
    "openuncensored-q8": {
        "label": "OpenUncensored Qwen4 35B-A3B Uncensored Q8_0 (Colab G4 96 GB · up to 256K ctx + vision)",
        "family": "qwen4exp",
        "repo": "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF",
        "revision": "81a0b3d826fcfb27cdc3a04ee91df94218a451d7",
        "quant": "Q8_0",
        "cache_id": "colab-cache-v2-openuncensored-q8-81a0b3d826fc",
        "files": [
            ("model", "Qwen4-35B-A3B-Uncensored-Q8_0.gguf", "chat-model.gguf",
             59402710592, "5bfd1e957ebb901c1737ba6253f1fa1aa4bf1047355a06c4903d48028eb3580f"),
            ("projector", "mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf", "chat-projector.gguf",
             902822528, "b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead"),
        ],
    },
    "openuncensored-q6": {
        "label": "OpenUncensored Qwen4 35B-A3B Uncensored Q6_K (Colab A100 80 GB · up to 256K ctx + vision)",
        "family": "qwen4exp",
        "repo": "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF",
        "revision": "81a0b3d826fcfb27cdc3a04ee91df94218a451d7",
        "quant": "Q6_K",
        "cache_id": "colab-cache-v2-openuncensored-q6-81a0b3d826fc",
        "files": [
            ("model", "Qwen4-35B-A3B-Uncensored-Q6_K.gguf", "chat-model.gguf",
             51009596992, "ec86bd1014fd5b7fa216a745a90ccc67b9151f9e6be1cf022e2aa286f2e2db12"),
            ("projector", "mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf", "chat-projector.gguf",
             902822528, "b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead"),
        ],
    },
    "orcarouter-31g": {
        "label": "Orcarouter Qwen4 35B-A3B Abliterated Mix-31G (Colab A100 40 GB · up to 256K ctx)",
        "family": "qwen4exp",
        "repo": "orcarouter/Qwen4-35B-A3B-abliterated-GGUF",
        "revision": "5096b5c5e4365edd6c1e93947c01273948280a37",
        "quant": "Mix-31G",
        "gated": True,
        "cache_id": "colab-cache-v2-orcarouter-31g-5096b5c5e436",
        "files": [
            ("model", "Qwen4-35B-A3B-abliterated-Mix-31G.gguf", "chat-model.gguf",
             30881001728, None),
        ],
    },
    "orcarouter-33g": {
        "label": "Orcarouter Qwen4 35B-A3B Abliterated Mix-33G (Colab A100 80 GB · up to 256K ctx)",
        "family": "qwen4exp",
        "repo": "orcarouter/Qwen4-35B-A3B-abliterated-GGUF",
        "revision": "5096b5c5e4365edd6c1e93947c01273948280a37",
        "quant": "Mix-33G",
        "gated": True,
        "cache_id": "colab-cache-v2-orcarouter-33g-5096b5c5e436",
        "files": [
            ("model", "Qwen4-35B-A3B-abliterated-Mix-33G.gguf", "chat-model.gguf",
             33102024960, None),
        ],
    },
    "qwen4-q5": {
        "label": "Qwen4 35B-A3B Q5_K_M (Colab A100 40 GB)",
        "family": "qwen4exp",
        "repo": "synthetic0x/Qwen4-35B-A3B-Heretic-GGUF",
        "revision": "92d5a6c6dd014ae2b13dfb5a29a1e192dcf483f5",
        "quant": "Q5_K_M",
        "cache_id": "colab-cache-v2-qwen4-q5-92d5a6c6dd01",
        "files": [
            ("model", "Qwen4-35B-A3B-Heretic-Q5_K_M.gguf", "chat-model.gguf",
             39557738208, "71b6b7ec78be533acae3a724298c07ade0d27ac3194b1c3c92a45e8659887cd2"),
        ],
    },
    "qwen4-q6": {
        "label": "Qwen4 35B-A3B Q6_K (Colab A100 80 GB)",
        "family": "qwen4exp",
        "repo": "synthetic0x/Qwen4-35B-A3B-Heretic-GGUF",
        "revision": "92d5a6c6dd014ae2b13dfb5a29a1e192dcf483f5",
        "quant": "Q6_K",
        "cache_id": "colab-cache-v2-qwen4-q6-92d5a6c6dd01",
        "files": [
            ("model", "Qwen4-35B-A3B-Heretic-Q6_K.gguf", "chat-model.gguf",
             51009597152, "9d289449d1b341f4863915445f3bc568593beefb156f49e8134e2a6f84e94812"),
        ],
    },
    "qwen4-q4": {
        "label": "Qwen4 35B-A3B Q4_K_M (Colab A100 40 GB / L4 24 GB)",
        "family": "qwen4exp",
        "repo": "synthetic0x/Qwen4-35B-A3B-Heretic-GGUF",
        "revision": "92d5a6c6dd014ae2b13dfb5a29a1e192dcf483f5",
        "quant": "Q4_K_M",
        "cache_id": "colab-cache-v2-qwen4-q4-92d5a6c6dd01",
        "files": [
            ("model", "Qwen4-35B-A3B-Heretic-Q4_K_M.gguf", "chat-model.gguf",
             36007915232, "412000bbbca3f164ba0912a88ee0b6e24758221f40274ca7c73871738c2276d5"),
        ],
    },
    "9b-q6": {
        "label": "Qwen 9B Q6_K (Colab Free T4 16 GB)",
        "repo": "HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive",
        "revision": "0a41c68809d375475f954be12ba7c40efa56c2a9",
        "quant": "Q6_K",
        "cache_id": "colab-cache-v1-9b-q6-0a41c68809d3",
        "files": [
            ("model", "Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q6_K.gguf", "chat-model.gguf",
             7359259008, "c0ba7beb68fd3fe47891bd549486d38dcf62d00817296ea314ad37017f5a4986"),
            ("projector", "mmproj-Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "chat-projector.gguf",
             921704448, "05f662501f8bd45607b079723a3e238a4e888fd085a10a53f4057a0e250f6934"),
        ],
    },
    "27b-iq3": {
        "label": "Qwen 27B IQ3_M (T4/L4 override)",
        "repo": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
        "revision": "993a5971fda8f30dd1b7eb2654792ba4415c7460",
        "quant": "IQ3_M",
        "cache_id": "colab-cache-v1-27b-iq3-993a5971fda8",
        "files": [
            ("model", "Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-IQ3_M.gguf", "chat-model.gguf",
             12789303424, "3cc4a8a9e1903c12e1b5c25df8921e7989a425a4998d2bc7ab9a9f303cebb2fa"),
            ("projector", "mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "chat-projector.gguf",
             931146624, "5681b690bcb8eb10cd28d62d078cb4e01521a3ea4880a3fc7d54de72de2dd142"),
        ],
    },
    "27b-q4": {
        "label": "Qwen 27B Q4_K_P (Colab L4 24 GB)",
        "repo": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
        "revision": "993a5971fda8f30dd1b7eb2654792ba4415c7460",
        "quant": "Q4_K_P",
        "cache_id": "colab-cache-v1-27b-q4-993a5971fda8",
        "files": [
            ("model", "Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q4_K_P.gguf", "chat-model.gguf",
             17923393664, "ba36dc3c2b2ff5e0aa5d71092a8894546996a6a119ae391803dda07cdc08516d"),
            ("projector", "mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "chat-projector.gguf",
             931146624, "5681b690bcb8eb10cd28d62d078cb4e01521a3ea4880a3fc7d54de72de2dd142"),
        ],
    },
    "27b-q5": {
        "label": "Qwen 27B Q5_K_P (Colab A100 40/80 GB)",
        "repo": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
        "revision": "993a5971fda8f30dd1b7eb2654792ba4415c7460",
        "quant": "Q5_K_P",
        "cache_id": "colab-cache-v1-27b-q5-993a5971fda8",
        "files": [
            ("model", "Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q5_K_P.gguf", "chat-model.gguf",
             20218177664, "a21e22af885bd2f7c430a72b550a78f5445966e6a72d3143b0950baa0bd6d411"),
            ("projector", "mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "chat-projector.gguf",
             931146624, "5681b690bcb8eb10cd28d62d078cb4e01521a3ea4880a3fc7d54de72de2dd142"),
        ],
    },
}


class CacheBuildError(RuntimeError):
    pass


def log(message):
    print(time.strftime("%H:%M:%S"), message, flush=True)


def release_written(handle, offset, length):
    if length <= 0:
        return
    try:
        handle.flush()
        os.fdatasync(handle.fileno())
        os.posix_fadvise(handle.fileno(), offset, length, os.POSIX_FADV_DONTNEED)
    except (AttributeError, OSError):
        pass


def file_hash(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(BLOCK), b""):
            digest.update(block)
    return digest.hexdigest()


def write_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def copy_streaming(source, destination, expected_size=None):
    """Copy a large file to Drive in bounded chunks without filling container RAM."""
    source, destination = Path(source), Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(destination.name + ".tmp")
    written = released = 0
    try:
        with source.open("rb") as src, temporary.open("wb") as dst:
            while True:
                block = src.read(BLOCK)
                if not block:
                    break
                dst.write(block)
                written += len(block)
                if written - released >= RELEASE_BYTES:
                    release_written(dst, released, written - released)
                    released = written
            release_written(dst, released, written - released)
        if expected_size is not None and written != expected_size:
            raise CacheBuildError(f"Copy size mismatch for {destination.name}: {written} != {expected_size}")
        temporary.replace(destination)
    finally:
        if temporary.exists():
            temporary.unlink()


def hf_url(repo, revision, name):
    return f"https://huggingface.co/{repo}/resolve/{revision}/{name}"


def hf_token(required=False):
    value = ""
    try:
        from google.colab import userdata
        value = userdata.get("HF_TOKEN") or ""
    except Exception:
        pass
    if not value:
        value = os.environ.get("HF_TOKEN", "")
    if not value and required:
        value = getpass.getpass("Hugging Face token for gated repo (add HF_TOKEN in Colab Secrets to remember it): ")
    value = value.strip() if isinstance(value, str) else ""
    if required and not value:
        raise CacheBuildError(
            "This model is gated on Hugging Face. Click Agree on its Hugging Face page, "
            "then add HF_TOKEN in Colab Secrets (key icon on the left) and turn on Notebook access."
        )
    return value


def resolve_hf_lfs(repo, revision, filename, token):
    req = urllib.request.Request(
        f"https://huggingface.co/api/models/{repo}/tree/{revision}?recursive=1",
        headers={"User-Agent": USER_AGENT},
    )
    if token:
        req.add_unredirected_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=60) as resp:
        tree = json.loads(resp.read())
    entry = next((item for item in tree if item.get("path") == filename and item.get("lfs")), None)
    if not entry or not entry["lfs"].get("oid") or "*" in entry["lfs"]["oid"]:
        raise CacheBuildError(
            f"Hugging Face masked metadata for gated repo {repo}. "
            "Click Agree on its Hugging Face page and add HF_TOKEN in Colab Secrets."
        )
    return int(entry["lfs"]["size"]), entry["lfs"]["oid"]


def _fresh_range_url(origin, expected_size, auth_token=""):
    fresh = origin + ("&" if "?" in origin else "?") + "cachebust=" + str(time.time_ns())
    request = urllib.request.Request(fresh, headers={
        "User-Agent": USER_AGENT,
        "Accept-Encoding": "identity",
        "Range": "bytes=0-0",
        "Cache-Control": "no-cache",
    })
    if auth_token and origin.startswith("https://huggingface.co/"):
        request.add_unredirected_header("Authorization", f"Bearer {auth_token}")
    with urllib.request.urlopen(request, timeout=120) as response:
        if response.status != 206 or response.headers.get("Content-Range") != f"bytes 0-0/{expected_size}":
            raise CacheBuildError("Upstream source did not honor byte ranges")
        if len(response.read(2)) != 1:
            raise CacheBuildError("Invalid byte-range probe body")
        return response.geturl()


def download_verified(url, destination, expected_size, expected_sha, scratch_dir, auth_token=""):
    """Download into local scratch in parallel ranges, verify SHA256, then stream-copy to destination."""
    destination = Path(destination)
    if destination.exists() and destination.stat().st_size == expected_size:
        log(f"Checking existing cached file {destination.name} ({expected_size / 1e9:.2f} GB)...")
        if file_hash(destination) == expected_sha:
            log(f"Reusing verified {destination.name}")
            return destination
        log(f"Existing {destination.name} failed SHA256 check; redownloading.")

    scratch_dir = Path(scratch_dir)
    scratch_dir.mkdir(parents=True, exist_ok=True)
    local = scratch_dir / (destination.name + ".part")
    log(f"Downloading {destination.name} ({expected_size / 1e9:.2f} GB)...")

    if expected_size <= RANGE_CHUNK_BYTES:
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "identity"})
        if auth_token and url.startswith("https://huggingface.co/"):
            request.add_unredirected_header("Authorization", f"Bearer {auth_token}")
        with urllib.request.urlopen(request, timeout=300) as response, local.open("wb") as dst:
            written = released = 0
            while block := response.read(BLOCK):
                dst.write(block)
                written += len(block)
                if written - released >= RELEASE_BYTES:
                    release_written(dst, released, written - released)
                    released = written
            release_written(dst, released, written - released)
    elif family == "muse-glimmer":
        caps = ["completion", "tools", "thinking"]
        if projector_sha:
            caps.insert(1, "vision")
        config = {
            "model_format": "gguf",
            "model_family": "muse-glimmer",
            "model_families": ["muse-glimmer"],
            "model_type": "27.9B",
            "file_type": quant,
            "renderer": "glimmer-1.5",
            "parser": "glimmer",
            "requires": OLLAMA_VERSION,
            "capabilities": caps,
            "architecture": "amd64",
            "os": "linux",
        }
    else:
        with local.open("wb") as f:
            f.truncate(expected_size)
        ranges = [(start, min(start + RANGE_CHUNK_BYTES, expected_size) - 1) for start in range(0, expected_size, RANGE_CHUNK_BYTES)]
        lock = threading.Lock()
        url_box = [_fresh_range_url(url, expected_size, auth_token=auth_token)]
        finished = [0]
        last_log = [time.monotonic()]
        errors = []

        def worker():
            while True:
                with lock:
                    if not ranges or errors:
                        return
                    start, end = ranges.pop()
                for attempt in range(6):
                    try:
                        req = urllib.request.Request(url_box[0], headers={"Range": f"bytes={start}-{end}", "User-Agent": USER_AGENT, "Accept-Encoding": "identity"})
                        with urllib.request.urlopen(req, timeout=180) as response, local.open("r+b") as f:
                            f.seek(start)
                            written = released = 0
                            while chunk := response.read(1 << 20):
                                f.write(chunk)
                                written += len(chunk)
                                if written - released >= RELEASE_BYTES:
                                    release_written(f, start + released, written - released)
                                    released = written
                            release_written(f, start + released, written - released)
                        if written != end - start + 1:
                            raise IOError(f"short read ({written} of {end - start + 1})")
                        with lock:
                            finished[0] += written
                            now = time.monotonic()
                            if now - last_log[0] >= 15:
                                last_log[0] = now
                                log(f"  {destination.name}: {finished[0] / 1e9:.2f} / {expected_size / 1e9:.2f} GB")
                        break
                    except Exception as err:
                        if isinstance(err, urllib.error.HTTPError) and err.code in (401, 403):
                            with lock:
                                url_box[0] = _fresh_range_url(url, expected_size, auth_token=auth_token)
                        if attempt == 5:
                            with lock:
                                errors.append(f"Range {start}-{end} failed: {err}")
                            return
                        time.sleep(min(20, 2 ** attempt))

        with ThreadPoolExecutor(max_workers=RANGE_WORKERS) as pool:
            futures = [pool.submit(worker) for _ in range(RANGE_WORKERS)]
            for future in futures:
                future.result()
        if errors:
            local.unlink(missing_ok=True)
            raise CacheBuildError(errors[0])

    if not local.exists() or local.stat().st_size != expected_size:
        local.unlink(missing_ok=True)
        raise CacheBuildError(f"Downloaded size mismatch for {destination.name}")
    log(f"Verifying SHA256 for {destination.name}...")
    actual = file_hash(local)
    if actual != expected_sha:
        local.unlink(missing_ok=True)
        raise CacheBuildError(f"SHA256 mismatch for {destination.name}: expected {expected_sha}, got {actual}")
    log(f"Saving verified {destination.name} to cache...")
    copy_streaming(local, destination, expected_size=expected_size)
    local.unlink(missing_ok=True)
    log(f"Cached {destination.name} ({expected_size / 1e9:.2f} GB)")
    return destination


def ollama_config_bytes(repo, quant, model_sha, projector_sha=None, *, family="qwen35", params_sha=None):
    if family == "qwen4exp":
        config = {
            "model_format": "gguf",
            "model_family": "qwen4exp",
            "model_families": ["qwen4exp"],
            "model_type": "56.4B",
            "file_type": quant,
            "renderer": "qwen4",
            "parser": "qwen4",
            "requires": "0.40.21",
            "architecture": "amd64",
            "os": "linux",
        }
    elif family == "muse-glimmer":
        caps = ["completion", "tools", "thinking"]
        if projector_sha:
            caps.insert(1, "vision")
        config = {
            "model_format": "gguf",
            "model_family": "muse-glimmer",
            "model_families": ["muse-glimmer"],
            "model_type": "27.9B",
            "file_type": quant,
            "renderer": "glimmer-1.5",
            "parser": "glimmer",
            "requires": OLLAMA_VERSION,
            "capabilities": caps,
            "architecture": "amd64",
            "os": "linux",
        }
    else:
        config = {"model_format": "gguf", "model_family": "qwen35", "model_families": ["qwen35"], "architecture": "amd64", "os": "linux"}
        try:
            req = urllib.request.Request(
                f"https://huggingface.co/v2/{repo}/manifests/{quant}",
                headers={"accept": "application/vnd.docker.distribution.manifest.v2+json", "user-agent": USER_AGENT},
            )
            with urllib.request.urlopen(req, timeout=30) as r:
                manifest = json.loads(r.read())
            blob_req = urllib.request.Request(
                f"https://huggingface.co/v2/{repo}/blobs/{manifest['config']['digest']}",
                headers={"user-agent": USER_AGENT},
            )
            with urllib.request.urlopen(blob_req, timeout=30) as r:
                fetched = json.loads(r.read())
            if isinstance(fetched, dict):
                config = fetched
        except Exception:
            pass
    diff_ids = [f"sha256:{model_sha}"]
    if projector_sha:
        diff_ids.append(f"sha256:{projector_sha}")
    if params_sha:
        diff_ids.append(f"sha256:{params_sha}")
    config["file_type"] = quant
    config["rootfs"] = {"type": "layers", "diff_ids": diff_ids}
    return json.dumps(config, separators=(",", ":")).encode("utf-8")


def build_runtime_cache(cache_root, scratch_dir):
    runtime_dir = Path(cache_root) / "runtime"
    runtime_dir.mkdir(parents=True, exist_ok=True)
    runtime_json = runtime_dir / "runtime.json"

    if runtime_json.exists() and "discover_runtime_cache" in globals():
        try:
            existing = discover_runtime_cache(str(runtime_dir), ollama_version=OLLAMA_VERSION, cloudflared_version=CLOUDFLARED_VERSION, max_depth=0)
            if existing:
                log(f"Runtime cache already ready (Ollama {OLLAMA_VERSION}, cloudflared {CLOUDFLARED_VERSION}); skipping.")
                return existing
        except Exception:
            pass

    ollama_tar = runtime_dir / "ollama-linux-amd64.tar"
    if ollama_tar.exists():
        log(f"Replacing outdated or unverified {ollama_tar.name} with Ollama {OLLAMA_VERSION}...")
    zst = Path(scratch_dir) / "ollama-linux-amd64.tar.zst"
    download_verified(OLLAMA_URL, zst, OLLAMA_SIZE, OLLAMA_SHA, scratch_dir)
    if not shutil.which("zstd"):
        log("Installing zstd to unpack Ollama tarball...")
        subprocess.run("apt-get -qq update && apt-get -qq install -y zstd", shell=True, check=True)
    local_tar = Path(scratch_dir) / "ollama-linux-amd64.tar"
    log("Decompressing Ollama archive to uncompressed tar (for fast GPU startup)...")
    subprocess.run(["zstd", "-d", "-f", "-o", str(local_tar), str(zst)], check=True)
    zst.unlink(missing_ok=True)
    copy_streaming(local_tar, ollama_tar)
    local_tar.unlink(missing_ok=True)

    with tarfile.open(ollama_tar, "r:") as archive:
        names = [m.name.lstrip("./") for m in archive.getmembers()]
    executable = "bin/ollama" if "bin/ollama" in names else next((n for n in names if n.endswith("/ollama") or n == "ollama"), "bin/ollama")
    ollama_sha = file_hash(ollama_tar)
    ollama_size = ollama_tar.stat().st_size

    cloudflared_dest = runtime_dir / "cloudflared"
    download_verified(CLOUDFLARED_URL, cloudflared_dest, CLOUDFLARED_SIZE, CLOUDFLARED_SHA, scratch_dir)

    manifest = {
        "schema": 1,
        "runtime_id": f"colab-runtime-ollama-{OLLAMA_VERSION}-cf-{CLOUDFLARED_VERSION}",
        "built_at": datetime.now(timezone.utc).isoformat(),
        "runtime": {
            "platform": "linux-amd64",
            "ollama": {
                "version": OLLAMA_VERSION,
                "path": "ollama-linux-amd64.tar",
                "size": ollama_size,
                "sha256": ollama_sha,
                "executable": executable,
                "source_url": OLLAMA_URL,
            },
            "cloudflared": {
                "version": CLOUDFLARED_VERSION,
                "path": "cloudflared",
                "size": CLOUDFLARED_SIZE,
                "sha256": CLOUDFLARED_SHA,
                "source_url": CLOUDFLARED_URL,
            },
        },
    }
    write_json(runtime_json, manifest)
    if "validate_runtime_cache" in globals():
        validate_runtime_cache({"root": str(runtime_dir), "manifest": manifest}, ollama_version=OLLAMA_VERSION, cloudflared_version=CLOUDFLARED_VERSION)
    log(f"Runtime cache verified at {runtime_dir}")
    return manifest


def build_model_cache(cache_root, profile_key, scratch_dir):
    if profile_key not in PROFILES:
        raise ValueError(f"Unknown profile {profile_key!r}. Choose from: {', '.join(PROFILES)}")
    profile = PROFILES[profile_key]
    model_dir = Path(cache_root) / "models" / profile_key
    model_dir.mkdir(parents=True, exist_ok=True)

    if (model_dir / "cache.json").exists() and "validate_cache" in globals():
        try:
            validate_cache(str(model_dir), repo=profile["repo"], quant=profile["quant"], model_name=MODEL_NAME)
            log(f"Model cache for {profile_key} ({profile['label']}) already verified; skipping.")
            return
        except Exception:
            pass

    log(f"Building model cache for {profile_key}: {profile['label']}")
    token = hf_token(required=True) if profile.get("gated") else hf_token(required=False)
    entries = []
    by_role = {}
    for role, upstream_path, cached_name, expected_size, expected_sha in profile["files"]:
        if expected_sha is None:
            expected_size, expected_sha = resolve_hf_lfs(profile["repo"], profile["revision"], upstream_path, token)
        dest = model_dir / cached_name
        download_verified(hf_url(profile["repo"], profile["revision"], upstream_path), dest, expected_size, expected_sha, scratch_dir, auth_token=token)
        entry = {"role": role, "path": cached_name, "source_path": upstream_path, "size": expected_size, "sha256": expected_sha}
        entries.append(entry)
        by_role[role] = entry

    family = profile.get("family", "qwen35")
    params_entry = None
    if family == "qwen4exp":
        params_bytes = json.dumps(QWEN4_DEFAULT_PARAMS, separators=(",", ":")).encode("utf-8")
        params_sha = hashlib.sha256(params_bytes).hexdigest()
        (model_dir / "params.json").write_bytes(params_bytes)
        params_entry = {"role": "params", "path": "params.json", "size": len(params_bytes), "sha256": params_sha}
        entries.append(params_entry)
    elif family == "muse-glimmer":
        params_bytes = json.dumps(MUSE_GLIMMER_DEFAULT_PARAMS, separators=(",", ":")).encode("utf-8")
        params_sha = hashlib.sha256(params_bytes).hexdigest()
        (model_dir / "params.json").write_bytes(params_bytes)
        params_entry = {"role": "params", "path": "params.json", "size": len(params_bytes), "sha256": params_sha}
        entries.append(params_entry)

    projector_sha = by_role["projector"]["sha256"] if "projector" in by_role else None
    cfg_bytes = ollama_config_bytes(
        profile["repo"], profile["quant"], by_role["model"]["sha256"], projector_sha,
        family=family, params_sha=params_entry["sha256"] if params_entry else None,
    )
    cfg_sha = hashlib.sha256(cfg_bytes).hexdigest()
    cfg_path = model_dir / "config.json"
    cfg_path.write_bytes(cfg_bytes)
    entries.append({"role": "config", "path": "config.json", "size": len(cfg_bytes), "sha256": cfg_sha})

    layers = [
        {"mediaType": "application/vnd.ollama.image.model", "digest": f"sha256:{by_role['model']['sha256']}", "size": by_role["model"]["size"]},
    ]
    if "projector" in by_role:
        layers.append({"mediaType": "application/vnd.ollama.image.projector", "digest": f"sha256:{by_role['projector']['sha256']}", "size": by_role["projector"]["size"]})
    if params_entry:
        layers.append({"mediaType": "application/vnd.ollama.image.params", "digest": f"sha256:{params_entry['sha256']}", "size": params_entry["size"]})

    ollama_manifest = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.docker.distribution.manifest.v2+json",
        "config": {"mediaType": "application/vnd.docker.container.image.v1+json", "digest": f"sha256:{cfg_sha}", "size": len(cfg_bytes)},
        "layers": layers,
    }
    manifest_bytes = (json.dumps(ollama_manifest, indent=2) + "\n").encode("utf-8")
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    (model_dir / "manifest.json").write_bytes(manifest_bytes)

    cache_doc = {
        "schema": 1,
        "cache_id": profile["cache_id"],
        "built_at": datetime.now(timezone.utc).isoformat(),
        "model": {
            "name": MODEL_NAME,
            "repo": profile["repo"],
            "revision": profile["revision"],
            "quant": profile["quant"],
            "manifest": "manifest.json",
            "manifest_sha256": manifest_sha,
            "files": entries,
        },
    }
    write_json(model_dir / "cache.json", cache_doc)
    if "validate_cache" in globals():
        validate_cache(str(model_dir), repo=profile["repo"], quant=profile["quant"], model_name=MODEL_NAME)
    log(f"Model cache for {profile_key} verified at {model_dir}")


def build_image_cache(cache_root, scratch_dir):
    images_dir = Path(cache_root) / "images"
    images_dir.mkdir(parents=True, exist_ok=True)
    if (images_dir / "images.json").exists() and "discover_image_cache" in globals():
        try:
            existing = discover_image_cache(str(images_dir), repo=IMAGE_REPO, revision=IMAGE_REVISION, max_depth=0)
            if existing:
                log("Official Qwen-Image 2.1 cache already verified; skipping.")
                return
        except Exception:
            pass

    log("Building optional official Qwen-Image 2.1 cache (~18.2 GB)...")
    files = []
    for folder, source_path, expected_size, expected_sha in IMAGE_FILES:
        rel = f"{folder}/{os.path.basename(source_path)}"
        dest = images_dir / rel
        download_verified(hf_url(IMAGE_REPO, IMAGE_REVISION, source_path), dest, expected_size, expected_sha, scratch_dir)
        files.append({"folder": folder, "source_path": source_path, "path": rel, "size": expected_size, "sha256": expected_sha})

    doc = {
        "schema": 1,
        "built_at": datetime.now(timezone.utc).isoformat(),
        "images": {"repo": IMAGE_REPO, "revision": IMAGE_REVISION, "files": files},
    }
    write_json(images_dir / "images.json", doc)
    if "validate_image_cache" in globals():
        validate_image_cache({"root": str(images_dir), "manifest": doc}, repo=IMAGE_REPO, revision=IMAGE_REVISION)
    log(f"Image cache verified at {images_dir}")


def estimate_bytes(profiles, include_images=False):
    total = OLLAMA_SIZE * 2 + CLOUDFLARED_SIZE  # uncompressed tar is larger than .tar.zst
    for key in profiles:
        total += sum(size for _r, _u, _c, size, _s in PROFILES[key]["files"])
    if include_images:
        total += sum(size for _f, _p, size, _s in IMAGE_FILES)
    return total


def build_cache(config=None):
    cfg = {
        "PROFILES": ["muse-q6"],
        "INCLUDE_IMAGES": False,
        "CACHE_DIR": "/content/drive/MyDrive/heretic-qwen-cache",
        **(config or {}),
    }
    profiles = cfg["PROFILES"]
    if isinstance(profiles, str):
        profiles = [profiles]
    if not isinstance(profiles, (list, tuple)) or not profiles:
        raise ValueError("Set PROFILES to a non-empty list, e.g. ['muse-q6'], ['muse-q8'], ['hauhau-q5'], or ['9b-q6'].")
    for key in profiles:
        if key not in PROFILES:
            raise ValueError(f"Unknown profile {key!r}. Choose from: {', '.join(PROFILES)}")

    cache_dir = Path(cfg["CACHE_DIR"])
    if str(cache_dir).startswith("/content/drive") and not Path("/content/drive/MyDrive").is_dir():
        from google.colab import drive
        log("Mounting Google Drive...")
        drive.mount("/content/drive", force_remount=False)

    cache_dir.mkdir(parents=True, exist_ok=True)
    needed = estimate_bytes(profiles, bool(cfg.get("INCLUDE_IMAGES")))
    free = shutil.disk_usage(cache_dir).free
    log(f"Target cache folder: {cache_dir}")
    log(f"Estimated total size (if empty): {needed / 1e9:.1f} GB; Drive free space: {free / 1e9:.1f} GB")

    scratch_dir = Path(tempfile.mkdtemp(prefix="heretic-colab-cache-"))
    try:
        build_runtime_cache(cache_dir, scratch_dir)
        for key in profiles:
            build_model_cache(cache_dir, key, scratch_dir)
        if cfg.get("INCLUDE_IMAGES"):
            build_image_cache(cache_dir, scratch_dir)
    finally:
        shutil.rmtree(scratch_dir, ignore_errors=True)

    log("All selected Colab caches are built and verified in Google Drive!")
    log("You can now switch to heretic-qwen-colab.ipynb on a GPU runtime and press Runtime → Run all.")


if __name__ == "__main__":
    build_cache(globals().get("CACHE_CONFIG"))

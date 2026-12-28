"""Colab adapter for Heretic Qwen: auto-selects model profile by GPU VRAM, mounts Google Drive cache."""
import getpass
import json
import os
import re
import shutil
import subprocess
import time
import types
import urllib.error
import urllib.request
from urllib.parse import urlsplit

RELAY = ""
RELAY_KEY = ""
ALLOWED_CONTEXTS = (8192, 16384, 24576, 32768, 49152, 65536, 81920, 98304, 131072, 163840, 196608, 262144)
DEFAULT_CACHE_DIR = "/content/drive/MyDrive/heretic-qwen-cache"

# Pinned model profiles matching the Colab CPU cache builder (colab-cache-builder.py).
PROFILES = {
    "muse-q8": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Q8_0",
        "display_name": "Muse Glimmer 1.5 30B Uncensored",
        "author": "AtomicChat",
        "model_size": "30B",
        "family": "muse-glimmer",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": False,
        "min_vram_gib": 36,
        "min_ollama_version": "0.40.25",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "Q8_0",
        "batch_size": 512,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Muse-Glimmer-1.5-30B-Uncensored-Q8_0.gguf", "804a11de4dda3d941ff43a3e3fb279288d0d5cf27a92a1e0624ec807b3dd20d7", 29612982752),
            ("mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057", 3852786720),
        ],
    },
    "muse-q6": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Q6_K",
        "display_name": "Muse Glimmer 1.5 30B Uncensored",
        "author": "AtomicChat",
        "model_size": "30B",
        "family": "muse-glimmer",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": False,
        "min_vram_gib": 28,
        "min_ollama_version": "0.40.25",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "Q6_K",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Muse-Glimmer-1.5-30B-Uncensored-Q6_K.gguf", "090ef24490baf0a13ce916e9e9f0144fe0bd451981b9f0e3cb3a27e76b498ef4", 22867239904),
            ("mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057", 3852786720),
        ],
    },
    "muse-q5": {
        "label": "AtomicChat Muse Glimmer 1.5 30B Q5_K_M",
        "display_name": "Muse Glimmer 1.5 30B Uncensored",
        "author": "AtomicChat",
        "model_size": "30B",
        "family": "muse-glimmer",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": False,
        "min_vram_gib": 24,
        "min_ollama_version": "0.40.25",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "Q5_K_M",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Muse-Glimmer-1.5-30B-Uncensored-Q5_K_M.gguf", "5a2784cd68d257d42f2507a78ca6da02e13106ccd9dd054e3f64fc8d730878a1", 19811400416),
            ("mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057", 3852786720),
        ],
    },
    "muse-iq4": {
        "label": "AtomicChat Muse Glimmer 1.5 30B IQ4_XS",
        "display_name": "Muse Glimmer 1.5 30B Uncensored",
        "author": "AtomicChat",
        "model_size": "30B",
        "family": "muse-glimmer",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": False,
        "min_vram_gib": 19,
        "min_ollama_version": "0.40.25",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "IQ4_XS",
        "batch_size": 256,
        "contexts": [131072, 98304, 81920, 65536, 49152, 32768, 24576, 16384],
        "default_context": 131072,
        "files": [
            ("Muse-Glimmer-1.5-30B-Uncensored-IQ4_XS.gguf", "be1dfc821e7e89b16e372dff19dd22302385d3dde77ecf9c0e4290695734f9c7", 15218454464),
            ("mmproj-Muse-Glimmer-1.5-30B-Uncensored-BF16.gguf", "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057", 3852786720),
        ],
    },
    "muse-rco": {
        "label": "AtomicChat Muse Glimmer 1.5 30B RCO IQ3_S",
        "display_name": "Muse Glimmer 1.5 30B Uncensored",
        "author": "AtomicChat",
        "model_size": "30B",
        "family": "muse-glimmer",
        "gated": False,
        "has_projector": False,
        "allow_host_engram": False,
        "min_vram_gib": 12,
        "min_ollama_version": "0.40.25",
        "repo": "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
        "revision": "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2",
        "quant": "IQ3_S_RCO",
        "batch_size": 128,
        "contexts": [65536, 49152, 32768, 24576, 16384, 8192],
        "default_context": 32768,
        "files": [
            ("Muse-Glimmer-1.5-30B-Uncensored-RCO-10650M-IQ3_S_RCO.gguf", "4f6695bf45e374ca2115ba8c8c2989314474f6d72f16bd2af273a53f2ddf69f8", 10649952448),
        ],
    },
    "hauhau-q8": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q8_K_P",
        "display_name": "Qwen4 35B-A3B Uncensored Balanced",
        "author": "HauhauCS",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": True,
        "min_vram_gib": 55,
        "min_ollama_version": "0.40.21",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q8_K_P",
        "batch_size": 512,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q8_K_P.gguf", "aec30ecdf08532442fd510875f99c6ee14bcad8a257643f883b14087475d5ef4", 60488807232),
            ("mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be", 899283872),
        ],
    },
    "hauhau-q6": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q6_K_P",
        "display_name": "Qwen4 35B-A3B Uncensored Balanced",
        "author": "HauhauCS",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": True,
        "min_vram_gib": 42,
        "min_ollama_version": "0.40.21",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q6_K_P",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q6_K_P.gguf", "b1707d793e1b8eb43253f585b2461dd130c3cfe64b04128ac3d08ca60cfdbdd1", 51773567808),
            ("mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be", 899283872),
        ],
    },
    "hauhau-q5": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q5_K_P",
        "display_name": "Qwen4 35B-A3B Uncensored Balanced",
        "author": "HauhauCS",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": True,
        "min_vram_gib": 30,
        "min_ollama_version": "0.40.21",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q5_K_P",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q5_K_P.gguf", "df554e19064fa476d3e38a1026f10448a533ef7ce3a800df1fbc33a57ff6221b", 48097146176),
            ("mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be", 899283872),
        ],
    },
    "hauhau-q4": {
        "label": "HauhauCS Qwen4 35B-A3B Balanced Q4_K_P",
        "display_name": "Qwen4 35B-A3B Uncensored Balanced",
        "author": "HauhauCS",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": True,
        "min_vram_gib": 24,
        "min_ollama_version": "0.40.21",
        "repo": "HauhauCS/Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced",
        "revision": "0750406588815b19857082c9c05c7ba4ba05ce21",
        "quant": "Q4_K_P",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-Q4_K_P.gguf", "7587cadd6b8fe3947d47dc351578f9dc35c7c48646054283d18456dd32d398fd", 44172173120),
            ("mmproj-Qwen4-35B-A3B-Uncensored-HauhauCS-Balanced-f16.gguf", "99133a13e70696c8af52d3bddc33436b49898b3c4bd44b3923a95f91d90a44be", 899283872),
        ],
    },
    "openuncensored-q8": {
        "label": "OpenUncensored Qwen4 35B-A3B Q8_0",
        "display_name": "Qwen4 35B-A3B Uncensored",
        "author": "OpenUncensored",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": True,
        "min_vram_gib": 62,
        "min_ollama_version": "0.40.21",
        "repo": "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF",
        "revision": "81a0b3d826fcfb27cdc3a04ee91df94218a451d7",
        "quant": "Q8_0",
        "batch_size": 512,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-Uncensored-Q8_0.gguf", "5bfd1e957ebb901c1737ba6253f1fa1aa4bf1047355a06c4903d48028eb3580f", 59402710592),
            ("mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf", "b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead", 902822528),
        ],
    },
    "openuncensored-q6": {
        "label": "OpenUncensored Qwen4 35B-A3B Q6_K",
        "display_name": "Qwen4 35B-A3B Uncensored",
        "author": "OpenUncensored",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": False,
        "has_projector": True,
        "allow_host_engram": True,
        "min_vram_gib": 48,
        "min_ollama_version": "0.40.21",
        "repo": "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF",
        "revision": "81a0b3d826fcfb27cdc3a04ee91df94218a451d7",
        "quant": "Q6_K",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-Uncensored-Q6_K.gguf", "ec86bd1014fd5b7fa216a745a90ccc67b9151f9e6be1cf022e2aa286f2e2db12", 51009596992),
            ("mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf", "b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead", 902822528),
        ],
    },
    "orcarouter-31g": {
        "label": "Orcarouter Qwen4 35B-A3B Mix-31G",
        "display_name": "Qwen4 35B-A3B Abliterated",
        "author": "orcarouter",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": True,
        "has_projector": False,
        "allow_host_engram": True,
        "min_vram_gib": 24,
        "min_ollama_version": "0.40.21",
        "repo": "orcarouter/Qwen4-35B-A3B-abliterated-GGUF",
        "revision": "5096b5c5e4365edd6c1e93947c01273948280a37",
        "quant": "Mix-31G",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-abliterated-Mix-31G.gguf", None, 30881001728),
        ],
    },
    "orcarouter-33g": {
        "label": "Orcarouter Qwen4 35B-A3B Mix-33G",
        "display_name": "Qwen4 35B-A3B Abliterated",
        "author": "orcarouter",
        "model_size": "35B",
        "family": "qwen4exp",
        "gated": True,
        "has_projector": False,
        "allow_host_engram": True,
        "min_vram_gib": 26,
        "min_ollama_version": "0.40.21",
        "repo": "orcarouter/Qwen4-35B-A3B-abliterated-GGUF",
        "revision": "5096b5c5e4365edd6c1e93947c01273948280a37",
        "quant": "Mix-33G",
        "batch_size": 256,
        "contexts": [262144, 196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 262144,
        "files": [
            ("Qwen4-35B-A3B-abliterated-Mix-33G.gguf", None, 33102024960),
        ],
    },
    "qwen4-q5": {
        "label": "Qwen4 35B-A3B Q5_K_M",
        "display_name": "Qwen4 35B-A3B Heretic",
        "author": "synthetic0x",
        "model_size": "35B",
        "family": "qwen4exp",
        "has_projector": False,
        "allow_host_engram": True,
        "min_vram_gib": 26,
        "min_ollama_version": "0.40.21",
        "repo": "synthetic0x/Qwen4-35B-A3B-Heretic-GGUF",
        "revision": "92d5a6c6dd014ae2b13dfb5a29a1e192dcf483f5",
        "quant": "Q5_K_M",
        "batch_size": 256,
        "contexts": [196608, 163840, 131072, 98304, 81920, 65536, 49152, 32768, 24576, 16384, 8192],
        "default_context": 131072,
        "files": [
            ("Qwen4-35B-A3B-Heretic-Q5_K_M.gguf", "71b6b7ec78be533acae3a724298c07ade0d27ac3194b1c3c92a45e8659887cd2", 39557738208),
        ],
    },
    "qwen4-q6": {
        "label": "Qwen4 35B-A3B Q6_K",
        "display_name": "Qwen4 35B-A3B Heretic",
        "author": "synthetic0x",
        "model_size": "35B",
        "family": "qwen4exp",
        "has_projector": False,
        "allow_host_engram": True,
        "min_vram_gib": 34,
        "min_ollama_version": "0.40.21",
        "repo": "synthetic0x/Qwen4-35B-A3B-Heretic-GGUF",
        "revision": "92d5a6c6dd014ae2b13dfb5a29a1e192dcf483f5",
        "quant": "Q6_K",
        "batch_size": 256,
        "contexts": [262144, 196608, 131072, 98304, 81920, 65536, 49152, 32768],
        "default_context": 196608,
        "files": [
            ("Qwen4-35B-A3B-Heretic-Q6_K.gguf", "9d289449d1b341f4863915445f3bc568593beefb156f49e8134e2a6f84e94812", 51009597152),
        ],
    },
    "qwen4-q4": {
        "label": "Qwen4 35B-A3B Q4_K_M",
        "display_name": "Qwen4 35B-A3B Heretic",
        "author": "synthetic0x",
        "model_size": "35B",
        "family": "qwen4exp",
        "has_projector": False,
        "allow_host_engram": True,
        "min_vram_gib": 21,
        "min_ollama_version": "0.40.21",
        "repo": "synthetic0x/Qwen4-35B-A3B-Heretic-GGUF",
        "revision": "92d5a6c6dd014ae2b13dfb5a29a1e192dcf483f5",
        "quant": "Q4_K_M",
        "batch_size": 256,
        "contexts": [262144, 196608, 131072, 98304, 65536, 49152, 32768, 24576, 16384],
        "default_context": 196608,
        "files": [
            ("Qwen4-35B-A3B-Heretic-Q4_K_M.gguf", "412000bbbca3f164ba0912a88ee0b6e24758221f40274ca7c73871738c2276d5", 36007915232),
        ],
    },
    "9b-q6": {
        "label": "Qwen 9B Q6_K",
        "display_name": "Qwen3.5 9B Uncensored",
        "author": "HauhauCS",
        "model_size": "9B",
        "family": "qwen35",
        "has_projector": True,
        "allow_host_engram": False,
        "repo": "HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive",
        "revision": "0a41c68809d375475f954be12ba7c40efa56c2a9",
        "quant": "Q6_K",
        "batch_size": 128,
        "contexts": [65536, 32768, 24576, 16384, 8192],
        "default_context": 32768,
        "files": [
            ("Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q6_K.gguf", "c0ba7beb68fd3fe47891bd549486d38dcf62d00817296ea314ad37017f5a4986", 7359259008),
            ("mmproj-Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "05f662501f8bd45607b079723a3e238a4e888fd085a10a53f4057a0e250f6934", 921704448),
        ],
    },
    "27b-iq3": {
        "label": "Qwen 27B IQ3_M",
        "display_name": "Qwen3.8 27B Uncensored",
        "author": "HauhauCS",
        "model_size": "27B",
        "family": "qwen35",
        "has_projector": True,
        "allow_host_engram": False,
        "repo": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
        "revision": "993a5971fda8f30dd1b7eb2654792ba4415c7460",
        "quant": "IQ3_M",
        "batch_size": 128,
        "contexts": [65536, 49152, 32768, 24576, 16384, 8192],
        "default_context": 32768,
        "files": [
            ("Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-IQ3_M.gguf", "3cc4a8a9e1903c12e1b5c25df8921e7989a425a4998d2bc7ab9a9f303cebb2fa", 12789303424),
            ("mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "5681b690bcb8eb10cd28d62d078cb4e01521a3ea4880a3fc7d54de72de2dd142", 931146624),
        ],
    },
    "27b-q4": {
        "label": "Qwen 27B Q4_K_P",
        "display_name": "Qwen3.8 27B Uncensored",
        "author": "HauhauCS",
        "model_size": "27B",
        "family": "qwen35",
        "has_projector": True,
        "allow_host_engram": False,
        "repo": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
        "revision": "993a5971fda8f30dd1b7eb2654792ba4415c7460",
        "quant": "Q4_K_P",
        "batch_size": 256,
        "contexts": [98304, 65536, 49152, 32768, 24576, 16384, 8192],
        "default_context": 65536,
        "files": [
            ("Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q4_K_P.gguf", "ba36dc3c2b2ff5e0aa5d71092a8894546996a6a119ae391803dda07cdc08516d", 17923393664),
            ("mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "5681b690bcb8eb10cd28d62d078cb4e01521a3ea4880a3fc7d54de72de2dd142", 931146624),
        ],
    },
    "27b-q5": {
        "label": "Qwen 27B Q5_K_P",
        "display_name": "Qwen3.8 27B Uncensored",
        "author": "HauhauCS",
        "model_size": "27B",
        "family": "qwen35",
        "has_projector": True,
        "allow_host_engram": False,
        "repo": "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF",
        "revision": "993a5971fda8f30dd1b7eb2654792ba4415c7460",
        "quant": "Q5_K_P",
        "batch_size": 256,
        "contexts": [131072, 98304, 81920, 65536, 49152, 32768, 24576, 16384, 8192],
        "default_context": 98304,
        "files": [
            ("Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q5_K_P.gguf", "a21e22af885bd2f7c430a72b550a78f5445966e6a72d3143b0950baa0bd6d411", 20218177664),
            ("mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf", "5681b690bcb8eb10cd28d62d078cb4e01521a3ea4880a3fc7d54de72de2dd142", 931146624),
        ],
    },
}

config = {
    "PROFILE": "auto",  # "auto" | "muse-q8" | "muse-q6" | "muse-q5" | "muse-iq4" | "muse-rco" | "hauhau-q8" | "hauhau-q6" | "hauhau-q5" | "hauhau-q4" | "openuncensored-q8" | "openuncensored-q6" | "orcarouter-31g" | "orcarouter-33g" | "9b-q6" | "27b-q4" | "27b-q5"
    "CONTEXT": None,  # None uses the selected profile's GPU-appropriate default max (up to 262144 on A100/G4)
    "MODEL_DIR": "/content/ollama-models",
    "USE_DRIVE_CACHE": True,
    "CACHE_DIR": DEFAULT_CACHE_DIR,
    "CACHE_MODE": "auto",  # "auto" | "copy" | "symlink"
    "UNASSIGN_ON_STOP": True,  # Release Colab GPU runtime automatically on clean shutdown
    **(globals().get("COLAB_CONFIG") or {}),
}


def configured_relay():
    value = config.get("RELAY") or RELAY or input("Your deployed relay URL (https://your-worker.example): ").strip()
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ("", "/"):
        raise ValueError("Enter your own HTTPS deployment origin, without a path or credentials.")
    return parsed.scheme + "://" + parsed.netloc


def relay_key():
    """Read only this named Colab secret or a hidden prompt."""
    value = ""
    try:
        from google.colab import userdata
        value = userdata.get("QWEN_RELAY_KEY") or ""
    except Exception:
        pass
    if not value:
        value = getpass.getpass("Qwen relay key (hidden; add QWEN_RELAY_KEY in Colab Secrets to remember it): ")
    if not isinstance(value, str) or not 16 <= len(value.strip()) <= 4096:
        raise RuntimeError("Enter the relay key in the hidden input or the QWEN_RELAY_KEY Colab secret.")
    return value.strip()


def hf_token(required=False):
    """Read HF_TOKEN from Colab Secrets, env, or hidden prompt (used only for gated HF repos on cache miss)."""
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
        raise RuntimeError(
            "This model is gated on Hugging Face. Click Agree on its Hugging Face page, "
            "then add HF_TOKEN in Colab Secrets (key icon on the left) and turn on Notebook access."
        )
    return value


def gpus():
    try:
        result = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=30, check=True)
        return [(name.strip(), int(memory.strip())) for name, memory in (line.rsplit(",", 1) for line in result.stdout.strip().splitlines() if "," in line)]
    except Exception:
        return []


def detect_tpu():
    """Return True when running inside a Google Colab TPU runtime (v5e-1 / v6e-1)."""
    return bool(
        os.environ.get("COLAB_TPU_ADDR")
        or os.environ.get("TPU_NAME")
        or os.environ.get("TPU_WORKER_ID")
        or os.environ.get("JAX_PLATFORMS", "").strip().lower() == "tpu"
        or os.path.exists("/dev/accel0")
    )


def format_gpu_name(machine):
    """Format a compact, consistent display name for the attached Colab GPU."""
    available_gib = sum(memory for _name, memory in machine) / 1024.0
    raw_name = machine[0][0].strip() if machine else "GPU"
    low = raw_name.lower()
    if "rtx pro 6000" in low or ("blackwell" in low and available_gib >= 80):
        base = "G4 (RTX PRO 6000 96GB)"
    elif "h100" in low:
        base = "H100 80GB"
    elif "a100" in low:
        base = "A100 80GB" if available_gib >= 60 else "A100 40GB"
    elif "l4" in low:
        base = "L4 24GB"
    elif "t4" in low:
        base = "T4 16GB"
    else:
        clean = re.sub(r"[^A-Za-z0-9 ._()+/-]+", "", raw_name).strip() or "GPU"
        base = f"{clean} ({int(round(available_gib))}GB)"
    if len(machine) > 1:
        base = f"{len(machine)}x {base}"
    return base[:80]


def select_profile(machine, requested="auto", max_context=None):
    """Choose the best profile for the available Colab GPU VRAM, or validate an explicit override."""
    if not machine:
        if detect_tpu():
            raise RuntimeError(
                "Google Colab TPU detected (v5e-1 / v6e-1). Ollama and GGUF models require an NVIDIA CUDA GPU "
                "and cannot run on TPUs. Open Runtime → Change runtime type and select G4, A100, L4, or T4 GPU."
            )
        raise RuntimeError("No GPU found. In Colab, open Runtime → Change runtime type and select a GPU (G4, A100, L4, or T4).")
    if requested != "auto" and requested not in PROFILES:
        valid = ", ".join(f"'{k}'" for k in ("auto", *PROFILES))
        raise ValueError(f"Choose PROFILE as one of: {valid}.")
    if max_context is not None and max_context not in ALLOWED_CONTEXTS:
        raise ValueError("Choose CONTEXT as None or one of: " + ", ".join(str(n) for n in ALLOWED_CONTEXTS))

    available_bytes = sum(memory for _name, memory in machine) * 1024 * 1024
    available_gib = available_bytes / (1024 ** 3)

    if requested == "auto":
        if available_gib >= 55:
            key = "muse-q8"
            auto_max_ctx = 262144
        elif available_gib >= 30:
            key = "muse-q6"
            auto_max_ctx = 262144
        elif available_gib >= 20.5:
            key = "muse-iq4"
            auto_max_ctx = 131072
        elif available_gib >= 10:
            key = "9b-q6"
            auto_max_ctx = 32768
        else:
            raise RuntimeError(f"Only {available_gib:.1f} GiB GPU memory is free. Select a Colab GPU with at least 12 GiB VRAM (G4, A100, L4, or T4).")
    else:
        key = requested
        auto_max_ctx = 262144 if key in ("muse-q8", "muse-q6", "muse-q5", "hauhau-q8", "hauhau-q6", "hauhau-q5", "hauhau-q4", "openuncensored-q8", "openuncensored-q6", "orcarouter-31g", "orcarouter-33g", "qwen4-q6", "qwen4-q4") and available_gib >= 30 else PROFILES[key]["default_context"]

    profile = PROFILES[key]
    if profile.get("allow_host_engram"):
        min_vram_gib = profile.get("min_vram_gib", 24)
        if available_gib < min_vram_gib:
            raise RuntimeError(
                f"{profile['label']} cannot fit: {available_gib:.1f} GiB GPU memory is free, while core GPU layers need "
                f"at least {min_vram_gib} GiB VRAM. Select a larger Colab GPU or set PROFILE='auto'. No weights were downloaded."
            )
    else:
        weights = sum(size for _name, _sha, size in profile["files"])
        if available_bytes < weights + (1 << 30):
            raise RuntimeError(
                f"{profile['label']} cannot fit: {available_bytes / 1e9:.1f} GB GPU memory is free, while model files alone need "
                f"{weights / 1e9:.1f} GB before context and runtime overhead. Select a larger Colab GPU or set PROFILE='auto'. No weights were downloaded."
            )

    cap = max_context if max_context is not None else auto_max_ctx
    contexts = [n for n in profile["contexts"] if n <= cap]
    if not contexts:
        contexts = [profile["contexts"][-1]]

    gpu_slug = re.sub(r"[^A-Za-z0-9]+", "-", machine[0][0]).strip("-").lower()[:28] or "gpu"
    profile_id = f"colab:{key}:{gpu_slug}-{int(round(available_gib))}g:kv-q8_0:b{profile['batch_size']}"
    return {
        **profile,
        "key": key,
        "contexts": contexts,
        "profile_id": profile_id,
        "gpu_name": format_gpu_name(machine),
        "gpu_vram_gib": round(available_gib, 1),
        "gpu_summary": ", ".join(f"{name} ({mem / 1024:.1f} GiB free)" for name, mem in machine),
    }


def mount_drive_cache(log_fn):
    """Mount Google Drive when enabled so the server reuses cached runtime/models like a dataset."""
    if not config.get("USE_DRIVE_CACHE", True):
        log_fn("Google Drive cache disabled (USE_DRIVE_CACHE=False); downloading fresh files into this VM.")
        return ""
    cache_dir = config.get("CACHE_DIR") or DEFAULT_CACHE_DIR
    if not isinstance(cache_dir, str) or not os.path.isabs(cache_dir):
        raise ValueError("CACHE_DIR must be an absolute path (for example /content/drive/MyDrive/heretic-qwen-cache).")
    if cache_dir.startswith("/content/drive") and not os.path.isdir("/content/drive/MyDrive"):
        try:
            from google.colab import drive
            log_fn("Mounting Google Drive for persistent model & runtime cache...")
            drive.mount("/content/drive", force_remount=False)
        except Exception as err:
            log_fn(f"Google Drive could not be mounted ({err}); continuing without Drive cache.")
            return ""
    if os.path.isdir(cache_dir):
        log_fn(f"Google Drive cache directory found: {cache_dir}")
        return cache_dir
    log_fn(f"No cache directory at {cache_dir} yet. Run heretic-qwen-colab-cache.ipynb once on a CPU runtime to create it; downloading directly for now.")
    return ""


def release_colab_runtime():
    """Unassign the Colab VM so compute units stop immediately after clean shutdown."""
    if not config.get("UNASSIGN_ON_STOP", True):
        return False
    try:
        from google.colab import runtime as colab_runtime
        colab_runtime.unassign()
        return True
    except Exception:
        return False


def models_dir():
    selected = config.get("MODEL_DIR")
    if not isinstance(selected, str) or not os.path.isabs(selected):
        raise ValueError("Colab MODEL_DIR must be an absolute directory in this runtime.")
    selected = os.path.abspath(selected)
    os.makedirs(os.path.join(selected, "blobs"), exist_ok=True)
    return selected, shutil.disk_usage(selected).free


def bind_profile_helpers(runtime, profile, base_download, base_signed):
    """Bind a profile's metadata, Hugging Face repo/revision downloaders, and GPU loader to `runtime`."""
    repo = profile["repo"]
    revision = profile["revision"]
    quant = profile["quant"]
    pinned_files = list(profile["files"])
    is_gated = bool(profile.get("gated"))

    runtime.update({
        "REPO": repo,
        "QUANT": quant,
        "FALLBACK_QUANT": quant,
        "MODEL_SIZE": profile["model_size"],
        "MODEL_DISPLAY_NAME": profile.get("display_name") or profile.get("label", ""),
        "MODEL_AUTHOR": profile.get("author") or repo.split("/")[0],
        "GPU_NAME": profile.get("gpu_name", runtime.get("GPU_NAME", "")),
        "GPU_VRAM_GIB": profile.get("gpu_vram_gib", runtime.get("GPU_VRAM_GIB")),
        "MODEL_FAMILY": profile.get("family", "qwen35"),
        "HAS_PROJECTOR": profile.get("has_projector", True),
        "ALLOW_HOST_ENGRAM": profile.get("allow_host_engram", False),
        "MIN_OLLAMA_VERSION": profile.get("min_ollama_version"),
        "CONTEXTS": list(profile["contexts"]),
        "BATCH_SIZE": profile["batch_size"],
        "PROFILE_ID": profile["profile_id"],
        "PROFILE_KEY": profile.get("key", ""),
        "CACHE_ID": "",
        "KNOWN_VISION": None,
    })

    runtime["download"] = lambda files, dest_for, repo=repo, **kwargs: base_download(files, dest_for, repo=repo, **kwargs)

    def ensure_hf_token():
        if runtime["HF_TOKEN"]:
            return runtime["HF_TOKEN"]
        if not is_gated:
            return ""
        found = hf_token(required=True)
        runtime["HF_TOKEN"] = found
        oplog = runtime.get("OPLOG")
        if oplog is not None and hasattr(oplog, "secrets"):
            oplog.secrets = tuple(set(oplog.secrets) | {found})
        return found

    def signed_url(name, target_repo=repo):
        if target_repo != repo:
            return base_signed(name, target_repo)
        request = urllib.request.Request(
            f"https://huggingface.co/{target_repo}/resolve/{revision}/{name}",
            headers={"range": "bytes=0-0", "user-agent": runtime["USER_AGENT"]},
        )
        tok = ensure_hf_token()
        if tok:
            request.add_unredirected_header("Authorization", f"Bearer {tok}")
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.geturl()

    runtime["signed_url"] = signed_url

    def model_files(requested_quant):
        if requested_quant != quant:
            raise ValueError("Unexpected Colab precision.")
        resolved = []
        tree = None
        for name, sha, size in pinned_files:
            if sha is None:
                if tree is None:
                    tok = ensure_hf_token()
                    req = urllib.request.Request(
                        f"https://huggingface.co/api/models/{repo}/tree/{revision}?recursive=1",
                        headers={"user-agent": runtime["USER_AGENT"]},
                    )
                    if tok:
                        req.add_unredirected_header("Authorization", f"Bearer {tok}")
                    with urllib.request.urlopen(req, timeout=60) as resp:
                        tree = json.loads(resp.read())
                entry = next((item for item in tree if item.get("path") == name and item.get("lfs")), None)
                if not entry or not entry["lfs"].get("oid") or "*" in entry["lfs"]["oid"]:
                    raise RuntimeError(
                        f"Hugging Face masked metadata for gated repo {repo}. "
                        "Click Agree on its Hugging Face page and add HF_TOKEN in Colab Secrets."
                    )
                sha = entry["lfs"]["oid"]
                size = int(entry["lfs"]["size"])
            resolved.append((name, sha, size))
        return resolved

    runtime["model_files"] = model_files

    def load_profile():
        fatal_markers = ("unknown pre-tokenizer", "unsupported architecture", "unknown model architecture", "requires a newer version")
        min_ver = profile.get("min_ollama_version") or "0.40.21"
        for context in runtime["CONTEXTS"]:
            runtime["report"]("loading", f"Loading {profile['label']} at {context:,} context tokens")
            try:
                if runtime["load"](context):
                    return context
            except Exception as error:
                runtime["PROFILE_ID"] = ""
                reason = runtime["public"](str(error))
                runtime["log"]("GPU fit check: " + reason)
                if any(marker in reason.lower() for marker in fatal_markers):
                    raise RuntimeError(
                        f"Ollama cannot load {profile['label']} ({reason}). "
                        f"Update Ollama to >= {min_ver} (re-run heretic-qwen-colab-cache.ipynb on CPU or delete {config.get('CACHE_DIR') or DEFAULT_CACHE_DIR}/runtime)."
                    )
            runtime["log"](f"{context:,} tokens did not fit fully on GPU; trying a smaller context with the same {profile['label']} model.")
        raise RuntimeError(
            f"{profile['label']} could not fit entirely on this Colab GPU, even at {runtime['CONTEXTS'][-1]:,} context tokens. "
            "Free GPU memory or select a larger Colab GPU; no CPU fallback was used."
        )

    runtime["load_best"] = load_profile


def _unload_ollama_model(runtime):
    try:
        runtime["http"]("POST", runtime["OLLAMA"] + "/api/generate", {"model": runtime["MODEL"], "prompt": "", "keep_alive": 0, "stream": False}, timeout=60)
    except Exception:
        return
    for _ in range(30):
        try:
            ps = runtime["http"]("GET", runtime["OLLAMA"] + "/api/ps", timeout=10)
            if not isinstance(ps, dict) or not ps.get("models"):
                return
        except Exception:
            return
        time.sleep(1)


def _clear_local_model_blobs(models, keep_shas=()):
    """Remove local SSD blobs/symlinks (never touches Google Drive cache) to free room for a hot-switch."""
    keep_names = {f"sha256-{sha}" for sha in keep_shas if sha}
    blobs = os.path.join(models, "blobs")
    if os.path.isdir(blobs):
        for name in os.listdir(blobs):
            if name in keep_names:
                continue
            path = os.path.join(blobs, name)
            try:
                if os.path.islink(path) or os.path.isfile(path):
                    os.unlink(path)
            except OSError:
                pass
    manifest = os.path.join(models, "manifests", "registry.ollama.ai", "library", "qwen3.8-hauhau", "latest")
    if os.path.exists(manifest):
        try:
            os.unlink(manifest)
        except OSError:
            pass


def _load_profile_into_ollama(runtime, target, models, post_status):
    """Stage from Google Drive cache or download from HF, install manifest, load onto GPU, check vision."""
    cache_root = runtime.get("CACHE_ROOT") or ""
    cache_dir = cache_root if cache_root and os.path.isdir(cache_root) else None
    model_cache = runtime["discover_cache"](cache_dir, repo=target["repo"], quant=target["quant"], model_name=runtime["MODEL"]) if cache_dir else None
    cached_ok = False
    if model_cache:
        keep_shas = {f["sha256"] for f in model_cache["manifest"]["model"]["files"] if f.get("sha256")}
        cache_bytes = sum(f["size"] for f in model_cache["manifest"]["model"]["files"] if f.get("role") in ("model", "projector"))
        free_bytes = shutil.disk_usage(models).free
        if free_bytes < cache_bytes + (6 << 30):
            _clear_local_model_blobs(models, keep_shas=keep_shas)
            free_bytes = shutil.disk_usage(models).free
        copy_blobs = runtime["use_cache_copy"](model_cache["root"], cache_bytes, free_bytes)
        if not copy_blobs:
            blobs_dir = os.path.join(models, "blobs")
            for sha in keep_shas:
                path = os.path.join(blobs_dir, f"sha256-{sha}")
                if os.path.isfile(path) and not os.path.islink(path):
                    try:
                        os.unlink(path)
                    except OSError:
                        pass
        last_report = [0.0]

        def on_copy(copied, total):
            now = time.time()
            if now - last_report[0] >= 5 or copied >= total:
                last_report[0] = now
                post_status("switching", f"Loading cached {target['label']}: {copied / 1e9:.1f} / {total / 1e9:.1f} GB", int(copied * 100 / max(1, total)))

        try:
            runtime["stage_cached_model"](model_cache, models, copy_blobs=copy_blobs, on_progress=on_copy if copy_blobs else None)
            runtime["http"]("POST", runtime["OLLAMA"] + "/api/show", {"model": runtime["MODEL"]}, timeout=120)
            cached_ok = True
            runtime["log"](f"Hot-switch Drive cache hit: {target['key']}")
        except Exception as err:
            runtime["log"](f"Drive cache unavailable for {target['key']} ({runtime['public'](err)}); downloading from Hugging Face")

    if not cached_ok:
        needed = sum(size for _n, _s, size in target["files"]) + (2 << 30)
        if shutil.disk_usage(models).free < needed:
            _clear_local_model_blobs(models)
        free_bytes = shutil.disk_usage(models).free
        if free_bytes < needed:
            raise RuntimeError(f"Only {free_bytes / 1e9:.0f} GB local SSD free for {target['label']}, {needed / 1e9:.0f} GB needed.")
        files = runtime["model_files"](target["quant"])
        blobs = os.path.join(models, "blobs")
        last_dl = [0.0]

        def on_dl(finished, total):
            now = time.time()
            if now - last_dl[0] >= 5 or finished >= total:
                last_dl[0] = now
                post_status("switching", f"Downloading {target['label']}: {finished / 1e9:.1f} / {total / 1e9:.1f} GB", int(finished * 100 / max(1, total)))

        runtime["download"](files, lambda _name, sha: os.path.join(blobs, "sha256-" + sha), on_progress=on_dl)
        runtime["install_manifest"](models, files, target["quant"])

    runtime["apply_remembered_fit"]()
    post_status("switching", f"Loading {target['label']} onto GPU…", 95)
    context = runtime["load_best"]()
    vision = False if not runtime["HAS_PROJECTOR"] else (True if runtime["KNOWN_VISION"] else runtime["sees_pictures"](context))
    return context, vision, target["quant"]


def make_switch_handler(runtime, machine, base_download, base_signed, initial_profile):
    """Build the callback bound to runtime['SWITCH_MODEL_HANDLER'] for zero-disconnect hot-switching."""
    active_profile = [initial_profile]

    def switch_model(requested_profile, url, current_state=None):
        prev_profile = active_profile[0]
        def post_status(state, detail, percent=None, profile_key=requested_profile):
            try:
                body = {"target": url, "profile": profile_key, "state": state, "detail": runtime["public"](detail)[:200]}
                if isinstance(percent, int):
                    body["percent"] = max(0, min(100, percent))
                runtime["relay"]("POST", "/_relay/model-status", body)
            except Exception as err:
                runtime["log"](f"model-status report failed: {err}")

        try:
            target = select_profile(machine, requested=requested_profile, max_context=config.get("CONTEXT"))
        except Exception as err:
            post_status("failed", str(err), None, requested_profile)
            return {"ok": False}

        if current_state and target["key"] == runtime.get("PROFILE_KEY"):
            post_status("ready", f"Already running {target['label']}.", 100, target["key"])
            return {
                "ok": True,
                "profile_key": target["key"],
                "context": current_state["context"],
                "vision": current_state["vision"],
                "quant": current_state["quant"],
            }

        models = runtime.get("MODELS_DIR") or config.get("MODEL_DIR") or "/content/ollama-models"
        os.makedirs(os.path.join(models, "blobs"), exist_ok=True)
        post_status("switching", f"Preparing switch to {target['label']}…", 0, target["key"])
        runtime["log"](f"Hot-switching Colab model: {prev_profile.get('key')} -> {target['key']}")

        orig_report = runtime["report"]
        runtime["report"] = lambda _stage, detail, percent=None: post_status("switching", detail, percent, target["key"])
        try:
            _unload_ollama_model(runtime)
            if target.get("gated") and not runtime.get("HF_TOKEN"):
                tok = hf_token(required=False)
                if tok:
                    runtime["HF_TOKEN"] = tok
            bind_profile_helpers(runtime, target, base_download, base_signed)
            min_ver = target.get("min_ollama_version")
            if min_ver:
                try:
                    cur_info = runtime["http"]("GET", runtime["OLLAMA"] + "/api/version", timeout=5)
                    cur_ver = cur_info.get("version") if isinstance(cur_info, dict) else ""
                except Exception:
                    cur_ver = ""
                if cur_ver and runtime["parse_version"](cur_ver) < runtime["parse_version"](min_ver):
                    post_status("switching", f"Upgrading Ollama {cur_ver} -> {min_ver}…", 2, target["key"])
                    runtime["log"](f"Upgrading Ollama live for {target['key']}: {cur_ver} -> >= {min_ver}")
                    subprocess.run(["pkill", "-f", "ollama serve"], capture_output=True, timeout=10)
                    time.sleep(1)
                    runtime["install"](None, os.path.join(os.path.dirname(models), "heretic-runtime"))
                    runtime["start_ollama"](models)
            context, vision, quant = _load_profile_into_ollama(runtime, target, models, lambda st, dt, pct=None: post_status(st, dt, pct, target["key"]))
            active_profile[0] = target
            runtime["log"](f"Hot-switch complete: {target['label']} at {context:,} ctx, vision {'on' if vision else 'off'}")
            return {"ok": True, "profile_key": target["key"], "context": context, "vision": vision, "quant": quant}
        except Exception as err:
            msg = runtime["public"](str(err))
            runtime["log"](f"Hot-switch to {target['key']} failed: {msg}; restoring {prev_profile.get('key')}")
            try:
                bind_profile_helpers(runtime, prev_profile, base_download, base_signed)
                _load_profile_into_ollama(runtime, prev_profile, models, lambda _st, _dt, _pct=None: None)
            except Exception as rb_err:
                runtime["log"](f"Rollback to {prev_profile.get('key')} failed: {rb_err}")
            post_status("failed", msg, None, target["key"])
            return {"ok": False}
        finally:
            runtime["report"] = orig_report

    return switch_model


def configured_runtime(key, selected_profile=None, token=""):
    cache_mode = config.get("CACHE_MODE", "auto")
    if cache_mode not in ("auto", "copy", "symlink"):
        raise ValueError("Choose CACHE_MODE as 'auto', 'copy' or 'symlink'.")
    source = globals().get("COLAB_RUNTIME_SOURCE")
    if not isinstance(source, str) or "RUNTIME_HOST" not in source:
        raise RuntimeError("The shared runtime is missing. Download the current Colab notebook from your website.")
    runtime = {"__name__": "colab_shared_runtime"}
    exec(compile(source, "<qwen-shared-runtime>", "exec"), runtime)

    profile = selected_profile or {**PROFILES["9b-q6"], "key": "9b-q6", "contexts": [32768, 24576, 16384, 8192], "profile_id": "colab:9b-q6:kv-q8_0:b128"}
    runtime.update({
        "RELAY": config.get("RELAY") or RELAY,
        "LAUNCH_TOKEN": key,
        "HF_TOKEN": token or "",
        "RUNTIME_HOST": "colab",
        "RELAY_HEADER": "x-relay-key",
        "STRICT_PROFILE": True,
        "CACHE_ROOT": "",
        "CACHE_MODE": cache_mode,
        "models_dir": models_dir,
        "USER_AGENT": "heretic-qwen-colab/4",
        "STARTED": time.time(),
    })
    base_download, base_signed = runtime["download"], runtime["signed_url"]
    bind_profile_helpers(runtime, profile, base_download, base_signed)
    runtime["_base_download"] = base_download
    runtime["_base_signed"] = base_signed
    return runtime


def preflight(runtime):
    machine = gpus()
    selected = select_profile(machine, requested=config.get("PROFILE", "auto"), max_context=config.get("CONTEXT"))
    return machine, selected


def main():
    global RELAY_KEY, RELAY
    RELAY = configured_relay()
    RELAY_KEY = relay_key()
    # Validate credentials and start live operational logging immediately.
    probe_runtime = configured_runtime(RELAY_KEY)
    reporter = probe_runtime["NotebookLogReporter"](
        RELAY, "colab", headers={"x-relay-key": RELAY_KEY},
        secrets=(RELAY_KEY, probe_runtime["WEB_KEY"], probe_runtime["CONTROL_KEY"]),
    )
    probe_runtime["OPLOG"] = reporter
    final_status = "COMPLETE"
    interrupted = False
    registered_target = None
    runtime = probe_runtime
    started = []

    try:
        cmd = probe_runtime["relay"]("GET", "/_relay/command")
        probe_runtime["report"]("installing", "Checking Colab GPU and selecting model profile")
        machine, selected = preflight(probe_runtime)
        if config.get("PROFILE", "auto") == "auto" and isinstance(cmd, dict):
            desired = cmd.get("desired_profile")
            if isinstance(desired, str) and desired in PROFILES:
                try:
                    selected = select_profile(machine, requested=desired, max_context=config.get("CONTEXT"))
                    probe_runtime["log"](f"Using remembered website model selection: {selected['label']}")
                except Exception as err:
                    probe_runtime["log"](f"Saved model '{desired}' does not fit this GPU ({err}); using auto default {selected['label']}.")
        existing_hf = hf_token(required=False) if selected.get("gated") else ""
        runtime = configured_runtime(RELAY_KEY, selected, token=existing_hf)
        runtime["SWITCH_MODEL_HANDLER"] = make_switch_handler(runtime, machine, runtime["_base_download"], runtime["_base_signed"], selected)
        runtime["OPLOG"] = reporter
        runtime["NotebookLogReporter"] = lambda *args, **kwargs: reporter
        extra_secrets = {runtime["WEB_KEY"], runtime["CONTROL_KEY"]}
        if existing_hf:
            extra_secrets.add(existing_hf)
        reporter.secrets = tuple(set(reporter.secrets) | extra_secrets)
        runtime["log"](f"GPU detected: {selected['gpu_summary']}")
        vision_note = "vision, " if selected.get("has_projector", True) else ""
        runtime["log"](
            f"Colab profile: {selected['label']}, up to {selected['contexts'][0]:,} context, "
            f"batch {selected['batch_size']}, q8_0 KV; chat, {vision_note}web search, Images and OpenCode."
        )
        cache_dir = mount_drive_cache(runtime["log"])
        runtime["CACHE_ROOT"] = cache_dir

        original_relay = runtime["relay"]

        def tracked_relay(method, route, body=None, **kwargs):
            nonlocal registered_target
            result = original_relay(method, route, body, **kwargs) if body is not None else original_relay(method, route, **kwargs)
            if method == "POST" and isinstance(body, dict):
                if route == "/_relay/register":
                    registered_target = body.get("target")
                elif route == "/_relay/unregister" and body.get("target") == registered_target:
                    registered_target = None
            return result

        runtime["relay"] = tracked_relay

        original_popen = subprocess.Popen

        def tracked_popen(*args, **kwargs):
            child = original_popen(*args, **kwargs)
            started.append(child)
            return child

        runtime["subprocess"] = types.SimpleNamespace(
            **{name: getattr(subprocess, name) for name in dir(subprocess) if name != "Popen"},
            Popen=tracked_popen,
        )
        runtime["main"]()
    except KeyboardInterrupt:
        interrupted = True
        for rt in (runtime, probe_runtime):
            c = rt.get("CANCEL")
            if c is not None:
                c.set()
        runtime["log"]("Colab was stopped from the notebook")
    except Exception as error:
        final_status = "ERROR"
        if isinstance(error, urllib.error.HTTPError) and error.code in (401, 403):
            message = "The relay rejected the key. Check the QWEN_RELAY_KEY Colab secret."
        else:
            secrets_to_strip = (RELAY_KEY, runtime.get("HF_TOKEN") or "")
            message = runtime["notebook_log_redact"](str(error), tuple(s for s in secrets_to_strip if s))
        runtime["report"]("failed", runtime["public"](message))
        runtime["log"](message)
    finally:
        for rt in (runtime, probe_runtime):
            c = rt.get("CANCEL")
            if c is not None:
                c.set()
        if registered_target and not runtime.get("SIGNED_OFF"):
            try:
                runtime["sign_off"](registered_target, "terminated", "It was stopped in the Colab notebook")
            except Exception:
                pass
        pictures = runtime.get("PICTURES")
        if pictures is not None:
            try:
                pictures.stop()
            except Exception:
                pass
        for child in reversed(started):
            try:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        child.kill()
            except Exception:
                pass
        reporter.finish(final_status, wait=6)
        if final_status == "COMPLETE" and not interrupted:
            release_colab_runtime()


if __name__ == "__main__":
    main()

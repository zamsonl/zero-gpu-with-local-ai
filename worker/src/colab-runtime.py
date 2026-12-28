# Heretic Qwen server for Google Colab.
#
# Runs Ollama (chat, vision and OpenCode tool calling) and ComfyUI (Images mode) on a Colab GPU,
# reusing a persistent Google Drive cache built once on a CPU runtime when available, and falling
# back to fast parallel downloads when a cache is not mounted. Exposes the local model through a
# trycloudflare tunnel and registers with the Cloudflare Worker relay.

import base64
import hashlib
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib

RELAY = __RELAY__
LAUNCH_TOKEN = __LAUNCH_TOKEN__
# Per-run keys sent only in /_relay/register (stored in D1 target, never sent to browsers).
WEB_KEY = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()
CONTROL_KEY = os.urandom(32).hex()
WEB_ROUTES = False
QUANT = __QUANT__
CACHE_ID = __CACHE_ID__
BATCH_SIZE = __BATCH_SIZE__
PROFILE_ID = __PROFILE_ID__
PROFILE_KEY = ""
GPU_VRAM_GIB = None
SWITCH_MODEL_HANDLER = None
MODEL_SIZE = "27B"
MODEL_DISPLAY_NAME = ""
MODEL_AUTHOR = ""
GPU_NAME = ""
MODEL_FAMILY = "qwen35"
HAS_PROJECTOR = True
ALLOW_HOST_ENGRAM = False
MIN_OLLAMA_VERSION = None
HF_TOKEN = ""
FALLBACK_QUANT = "IQ3_M"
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
REPO = "HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF"
MODEL = "qwen3.8-hauhau"
OLLAMA = "http://127.0.0.1:11434"
STREAM_PROXY = "http://127.0.0.1:11435"
USER_AGENT = "heretic-qwen-colab/3"
OLLAMA_LOG = "/tmp/ollama.log"
OLLAMA_BIN = "ollama"
CLOUDFLARED_BIN = "cloudflared"
OPLOG = None
CANCEL = threading.Event()

STARTED = time.time()
RUN_ID = os.urandom(12).hex()
# Colab sessions typically end around 12 hours; sign off cleanly before that so the page knows.
MAX_RUNTIME_S = 11 * 3600 + 45 * 60
# Tried largest first: the first that stays 100% on GPU wins (a bigger one spills to CPU).
CONTEXTS = __CONTEXTS__
# True once a run has verified vision for this profile: later starts skip the minute-long check.
KNOWN_VISION = __VISION__
RUNTIME_HOST = "colab"
RELAY_HEADER = "x-relay-key"
STRICT_PROFILE = True  # Never silently downgrade precision or spill to CPU.
CACHE_ROOT = "/content/drive/MyDrive/heretic-qwen-cache"
CACHE_MODE = "auto"  # "auto" copies from Google Drive FUSE to local SSD; "copy" or "symlink".
# GPU use above this (percent) counts as the model working on a reply.
BUSY_GPU_PERCENT = 20
DOWNLOAD_WORKERS = 16
CHUNK_BYTES = 128 * 1024 * 1024
# Written download data stays in Linux page cache and counts against container RAM limits:
# each connection flushes what it wrote and drops it from page cache every 32 MB.
RELEASE_BYTES = 32 * 1024 * 1024


def release_written(f, offset, length):
    """Writes `length` bytes at `offset` to disk and drops them from memory (best effort)."""
    if length <= 0:
        return
    try:
        f.flush()
        os.fdatasync(f.fileno())
        os.posix_fadvise(f.fileno(), offset, length, os.POSIX_FADV_DONTNEED)
    except (AttributeError, OSError):
        pass


# Polling: often enough that a switch to pictures starts within seconds, and quickly in image mode.
CHAT_POLL_S = 10
IMAGE_POLL_S = 2
TUNNEL_CHECK_S = 30
# How long the tunnel (or Ollama on this machine) may stay broken while retried before signing off.
TUNNEL_GIVE_UP_S = 10 * 60
# This many 401s in a row from /_relay/command: credentials are no longer accepted.
REPLACED_AFTER_401S = 3
# Why a server stopped, as it tells the website when it signs off (/_relay/unregister).
STOP_REASONS = ("idle", "requested", "browser_closed", "replaced", "runtime_limit", "tunnel_failed", "crashed", "terminated")
CURRENT_TARGET = None  # the tunnel address the relay has on file for this run
SIGNED_OFF = False
MODELS_DIR = None  # Ollama's model store, kept for a restart

IMAGE_REPO = "Comfy-Org/Qwen-Image-2.1"
IMAGE_REVISION = "0217efd1d9c9452e84f6448903d6e21bfa171ffd"
IMAGE_FILES = [
    ("diffusion_models", "diffusion_models/qwen_image_2.1_int8_convrot.safetensors"),
    ("text_encoders", "text_encoders/qwen3vl_8b_int8_convrot.safetensors"),
    ("vae", "vae/qwen_image_2.1_vae_bf16.safetensors"),
    ("loras", "loras/qwen_image_2.1_turbo_lora_avg_rank_178_bf16.safetensors"),
]
IMAGE_FILE_HASHES = {
    "diffusion_models/qwen_image_2.1_int8_convrot.safetensors": (
        7256783064, "cb74113cb03faecd79611b01fd7fd642f0aa60d6f0b95086abee214d75eaa57d",
    ),
    "text_encoders/qwen3vl_8b_int8_convrot.safetensors": (
        9350798360, "8bfd0f6e12abf2d2d697ecc888e5e90b0d6741d6708f05799f53afa560452e8f",
    ),
    "vae/qwen_image_2.1_vae_bf16.safetensors": (
        675509688, "bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9",
    ),
    "loras/qwen_image_2.1_turbo_lora_avg_rank_178_bf16.safetensors": (
        913314512, "208dd43250e1e01467ba190572ae2e7107a7870ec1ff026bc65f791fa1e80e95",
    ),
}
COMFY_PORT = 8188
COMFY_LOG = "/tmp/comfyui.log"
IMAGE_JOB_TIMEOUT_S = 30 * 60


def log(message):
    print(time.strftime("%H:%M:%S"), message, flush=True)
    if OPLOG is not None:
        OPLOG.log(str(message).replace(REPO, "the model repository").replace(REPO.split("/")[0], "the model author"))


def public(text):
    """Error text for the website: the model's repository owner is never shown there."""
    return str(text).replace(REPO, "the model repository").replace(REPO.split("/")[0], "the model author")[:180]


def http(method, url, body=None, headers=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"content-type": "application/json", "user-agent": USER_AGENT, **(headers or {})},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read()
    return json.loads(raw) if raw else None


def relay(method, path, body=None):
    return http(method, RELAY + path, body, {RELAY_HEADER: LAUNCH_TOKEN}, timeout=30)


def upload(path, data, content_type):
    """Posts raw bytes to the relay (a finished picture)."""
    request = urllib.request.Request(
        RELAY + path, data=data, method="POST",
        headers={"content-type": content_type, "user-agent": USER_AGENT, RELAY_HEADER: LAUNCH_TOKEN},
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        raw = response.read()
    return json.loads(raw) if raw else None


def report(stage, detail=None, percent=None):
    if OPLOG is not None:
        OPLOG.log(" · ".join(str(value) for value in (stage, detail, f"{percent}%" if percent is not None else None) if value is not None))
    try:
        relay("POST", "/_relay/progress", {"host": RUNTIME_HOST, "stage": stage, "detail": detail, "percent": percent})
    except Exception as err:  # the page just won't show this step
        log(f"progress report failed: {err}")


class Background:
    """Runs fn in a thread; result() waits for it and returns its value or raises its error."""

    def __init__(self, fn):
        self.value = None
        self.error = None
        self.thread = threading.Thread(target=self._run, args=(fn,), daemon=True)
        self.thread.start()

    def _run(self, fn):
        try:
            self.value = fn()
        except BaseException as err:  # handed to whoever waits for the result
            self.error = err

    def result(self):
        self.thread.join()
        if self.error:
            raise self.error
        return self.value


def sh(command):
    subprocess.run(command, shell=True, check=True)


def tail(path, lines=3):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return " | ".join(f.read().strip().splitlines()[-lines:])
    except OSError:
        return ""


# ---------------------------------------------------------------------------------------- set-up


def parse_version(text):
    match = re.search(r"\d+\.\d+(?:\.\d+)?", str(text or ""))
    return tuple(int(part) for part in match.group(0).split(".")) if match else ()


def ollama_binary_version(binary):
    result = subprocess.run([binary, "--version"], check=True, capture_output=True, text=True, timeout=30)
    output = ((result.stdout if isinstance(result.stdout, str) else "") + "\n" + (result.stderr if isinstance(result.stderr, str) else "")).strip()
    match = re.search(r"\d+\.\d+(?:\.\d+)?", output)
    return match.group(0) if match else ""


def install(cache=None, runtime_root="/tmp/heretic-runtime"):
    global OLLAMA_BIN, CLOUDFLARED_BIN, PROFILE_ID, KNOWN_VISION
    if cache:
        try:
            report("installing", "Preparing the saved runtime")
            runtime = install_cached_runtime(cache, runtime_root, min_ollama_version=MIN_OLLAMA_VERSION)
            actual = ollama_binary_version(runtime["ollama"])
            if MIN_OLLAMA_VERSION and (not actual or parse_version(actual) < parse_version(MIN_OLLAMA_VERSION)):
                raise RuntimeError(f"cached Ollama binary is {actual or 'unknown'}, need >= {MIN_OLLAMA_VERSION}")
            subprocess.run([runtime["cloudflared"], "--version"], check=True, capture_output=True, timeout=30)
            OLLAMA_BIN, CLOUDFLARED_BIN = runtime["ollama"], runtime["cloudflared"]
            log(f"Runtime cache hit: Ollama {actual or 'cached'} and cloudflared; no runtime downloads")
            return
        except Exception as err:
            log(f"Runtime cache unavailable ({public(err)}); installing normally")
    # A downloaded runtime is not the measured cached profile. Re-probe its fit and vision.
    PROFILE_ID = ""
    KNOWN_VISION = None
    report("installing", "Installing Ollama and the tunnel")
    existing_ollama = shutil.which("ollama")
    need_ollama = not existing_ollama
    if not need_ollama and MIN_OLLAMA_VERSION:
        try:
            cur_ver = ollama_binary_version(existing_ollama)
            need_ollama = not cur_ver or parse_version(cur_ver) < parse_version(MIN_OLLAMA_VERSION)
        except Exception:
            need_ollama = True
    if need_ollama:
        log(f"Installing Ollama{f' (>= {MIN_OLLAMA_VERSION})' if MIN_OLLAMA_VERSION else ''}...")
        try:
            sh("(command -v zstd >/dev/null || (apt-get -qq update && apt-get -qq install -y zstd)) >/tmp/apt.log 2>&1")
            sh("curl -fsSL https://ollama.com/install.sh | sh >/tmp/ollama-install.log 2>&1")
        except subprocess.CalledProcessError:
            raise RuntimeError("Installing Ollama failed: " + tail("/tmp/ollama-install.log"))
    OLLAMA_BIN = "ollama"
    if not os.path.exists("/usr/local/bin/cloudflared"):
        log("Installing cloudflared...")
        sh(
            "curl -fsSL -o /usr/local/bin/cloudflared "
            "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
            " && chmod +x /usr/local/bin/cloudflared"
        )
    CLOUDFLARED_BIN = "/usr/local/bin/cloudflared" if os.path.exists("/usr/local/bin/cloudflared") else "cloudflared"


def filesystem_type(path):
    """The filesystem `path` lives on, from /proc/mounts (longest matching mount point)."""
    best, kind = "", "unknown"
    try:
        real = os.path.realpath(path)
        with open("/proc/mounts") as mounts:
            for line in mounts:
                parts = line.split()
                if len(parts) >= 3 and (real == parts[1] or real.startswith(parts[1].rstrip("/") + "/")) and len(parts[1]) >= len(best):
                    best, kind = parts[1], parts[2]
    except OSError:
        pass
    return kind


def memory_limit_bytes():
    """The session's memory limit (cgroup v2 or v1), or None."""
    for path in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
        try:
            value = open(path).read().strip()
            return None if value == "max" else int(value)
        except (OSError, ValueError):
            continue
    return None


def memory_used_bytes():
    for path in ("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"):
        try:
            return int(open(path).read().strip())
        except (OSError, ValueError):
            continue
    return None


def watch_memory(seconds=25 * 60, every=15):
    """Logs the session's memory while it starts, so a memory kill (exit code 137) shows what filled it."""
    def run():
        end = time.time() + seconds
        while time.time() < end:
            if CANCEL.is_set():
                return
            used, limit = memory_used_bytes(), memory_limit_bytes()
            if used is None:
                return
            log(f"memory {used / 1e9:.1f}" + (f" of {limit / 1e9:.1f} GB" if limit else " GB"))
            if CANCEL.wait(every):
                return
    threading.Thread(target=run, daemon=True).start()


# A RAM disk counts against the session's memory: avoid writing gigabytes of model weights there.
RAM_FILESYSTEMS = ("tmpfs", "ramfs")


def models_dir():
    """Ollama's store on the real local disk with the most room."""
    roots = [d for d in ("/content", "/tmp", "/var/tmp", "/root") if os.path.isdir(d)]
    disks = [d for d in roots if filesystem_type(d) not in RAM_FILESYSTEMS] or roots
    root = max(disks, key=lambda d: shutil.disk_usage(d).free)
    for d in roots:
        log(f"storage {d}: {filesystem_type(d)}, {shutil.disk_usage(d).free / 1e9:.0f} GB free{' (chosen)' if d == root else ''}")
    path = os.path.join(root, "ollama-models")
    os.makedirs(os.path.join(path, "blobs"), exist_ok=True)
    return path, shutil.disk_usage(root).free


def use_cache_copy(cache_root, needed_bytes, free_bytes):
    """Copy from Google Drive FUSE onto local SSD when space allows, avoiding slow FUSE mmap."""
    if CACHE_MODE == "copy":
        return True
    if CACHE_MODE == "symlink":
        return False
    real = os.path.realpath(cache_root)
    is_drive = real.startswith("/content/drive/") or real == "/content/drive" or "fuse" in filesystem_type(real).lower()
    return is_drive and free_bytes >= needed_bytes + (4 << 30)


def start_ollama(models):
    env = {
        **os.environ,
        "OLLAMA_HOST": "127.0.0.1:11434",
        "OLLAMA_MODELS": models,
        "OLLAMA_FLASH_ATTENTION": "1",
        "OLLAMA_KV_CACHE_TYPE": "q8_0",
        "OLLAMA_KEEP_ALIVE": "-1",
        "OLLAMA_NUM_PARALLEL": "1",
        "OLLAMA_MAX_LOADED_MODELS": "1",
        "OLLAMA_LOAD_TIMEOUT": "15m",
        # Files are written into the store while the server runs; don't let it tidy them away.
        "OLLAMA_NOPRUNE": "1",
    }
    if MIN_OLLAMA_VERSION:
        try:
            existing = http("GET", OLLAMA + "/api/version", timeout=2)
            running_ver = existing.get("version") if isinstance(existing, dict) else ""
            if running_ver and parse_version(running_ver) < parse_version(MIN_OLLAMA_VERSION):
                log(f"Restarting outdated Ollama daemon ({running_ver} < {MIN_OLLAMA_VERSION})...")
                subprocess.run(["pkill", "-f", "ollama serve"], capture_output=True, timeout=10)
                time.sleep(1)
        except Exception:
            pass
    subprocess.Popen([OLLAMA_BIN, "serve"], env=env, stdout=open(OLLAMA_LOG, "a"), stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            info = http("GET", OLLAMA + "/api/version", timeout=5)
            ver = info.get("version") if isinstance(info, dict) else ""
            if MIN_OLLAMA_VERSION and ver and parse_version(ver) < parse_version(MIN_OLLAMA_VERSION):
                raise RuntimeError(f"Running Ollama {ver} is older than required {MIN_OLLAMA_VERSION}")
            return
        except RuntimeError:
            raise
        except Exception:
            time.sleep(1)
    raise RuntimeError("Ollama didn't start: " + tail(OLLAMA_LOG))


# ------------------------------------------------------------------------------------ the model


def model_files(quant):
    """The quantization's GGUF and the vision projector: (name, sha256, size) from the repo listing."""
    tree = http("GET", f"https://huggingface.co/api/models/{REPO}/tree/main")
    files = [f for f in tree if f.get("type") == "file" and f.get("lfs")]
    model = next(f for f in files if f["path"].endswith(f"-{quant}.gguf"))
    projector = next(f for f in files if f["path"].startswith("mmproj-") and f["path"].endswith(".gguf"))
    return [(f["path"], f["lfs"]["oid"], f["lfs"]["size"]) for f in (model, projector)]


def signed_url(name, repo=REPO):
    """Where the file actually downloads from (the CDN URL behind Hugging Face's redirect)."""
    rev = IMAGE_REVISION if repo == IMAGE_REPO else "main"
    request = urllib.request.Request(
        f"https://huggingface.co/{repo}/resolve/{rev}/{name}",
        headers={"range": "bytes=0-0", "user-agent": USER_AGENT},
    )
    if HF_TOKEN and repo == REPO:
        request.add_unredirected_header("Authorization", f"Bearer {HF_TOKEN}")
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.geturl()


def boot_progress(finished, total):
    if CANCEL.is_set():
        return
    report("downloading", f"{finished / 1e9:.1f} of {total / 1e9:.1f} GB", int(finished * 100 / total))


def download(files, dest_for, repo=REPO, on_progress=boot_progress, workers=DOWNLOAD_WORKERS):
    """
    Downloads each file to dest_for(name, sha) in parallel byte ranges (far faster than one
    stream), calling on_progress(finished, total) every 10 seconds.
    """
    cancel = globals().get("CANCEL")
    cancelled = lambda: cancel is not None and cancel.is_set()
    total = sum(size for _, _, size in files)
    finished = 0
    lock = threading.Lock()
    done = threading.Event()

    def reporter():
        while not done.is_set():
            for _ in range(10):
                if done.wait(1) or cancelled():
                    return
            with lock:
                now = finished
            if not cancelled():
                on_progress(now, total)

    threading.Thread(target=reporter, daemon=True).start()
    try:
        for name, sha, size in files:
            dest = dest_for(name, sha)
            if os.path.exists(dest) and os.path.getsize(dest) == size:
                finished += size
                continue
            log(f"Downloading {name.replace(REPO.split('/')[0], '').strip('-')} ({size / 1e9:.1f} GB)...")
            partial = dest + "-partial"
            with open(partial, "wb") as f:
                f.truncate(size)
            url = [signed_url(name, repo)]
            ranges = [(start, min(start + CHUNK_BYTES, size) - 1) for start in range(0, size, CHUNK_BYTES)]
            errors = []

            def worker():
                nonlocal finished
                while True:
                    with lock:
                        if not ranges or errors or cancelled():
                            return
                        start, end = ranges.pop()
                    for attempt in range(6):
                        try:
                            request = urllib.request.Request(url[0], headers={"range": f"bytes={start}-{end}", "user-agent": USER_AGENT})
                            with urllib.request.urlopen(request, timeout=120) as response, open(partial, "r+b") as f:
                                f.seek(start)
                                written = released = 0
                                while chunk := response.read(1 << 20):
                                    if cancelled():
                                        return
                                    f.write(chunk)
                                    written += len(chunk)
                                    if written - released >= RELEASE_BYTES:
                                        release_written(f, start + released, written - released)
                                        released = written
                                release_written(f, start + released, written - released)
                            if written != end - start + 1:
                                raise IOError(f"short read ({written} of {end - start + 1} bytes)")
                            with lock:
                                finished += written
                            break
                        except Exception as err:
                            if cancelled():
                                return
                            log(f"range {start}-{end} attempt {attempt + 1} failed: {err}")
                            if isinstance(err, urllib.error.HTTPError) and err.code in (401, 403):
                                url[0] = signed_url(name, repo)  # the signed link expired
                            if cancel is not None:
                                if cancel.wait(2 * (attempt + 1)):
                                    return
                            else:
                                time.sleep(2 * (attempt + 1))
                    else:
                        with lock:
                            errors.append(f"part of the model wouldn't download ({start}-{end})")
                        return

            threads = [threading.Thread(target=worker) for _ in range(workers)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            if cancelled():
                try:
                    os.unlink(partial)
                except OSError:
                    pass
                raise InterruptedError("Download cancelled")
            if errors:
                raise RuntimeError(errors[0])
            os.replace(partial, dest)
    finally:
        done.set()


def install_manifest(models, files, quant):
    """
    Registers the downloaded files with Ollama as MODEL, matching `ollama pull` (model, optional
    vision projector, native Qwen4 renderer/parser params, and config).
    """
    (_, model_sha, model_size) = files[0]
    projector = files[1] if len(files) > 1 else None
    layers = [
        {"mediaType": "application/vnd.ollama.image.model", "digest": f"sha256:{model_sha}", "size": model_size},
    ]
    diff_ids = [f"sha256:{model_sha}"]
    if projector is not None:
        _, projector_sha, projector_size = projector
        layers.append({"mediaType": "application/vnd.ollama.image.projector", "digest": f"sha256:{projector_sha}", "size": projector_size})
        diff_ids.append(f"sha256:{projector_sha}")
    if MODEL_FAMILY == "qwen4exp":
        params_raw = json.dumps(QWEN4_DEFAULT_PARAMS, separators=(",", ":")).encode()
        params_sha = hashlib.sha256(params_raw).hexdigest()
        with open(os.path.join(models, "blobs", f"sha256-{params_sha}"), "wb") as f:
            f.write(params_raw)
        layers.append({"mediaType": "application/vnd.ollama.image.params", "digest": f"sha256:{params_sha}", "size": len(params_raw)})
        diff_ids.append(f"sha256:{params_sha}")
        config = {
            "model_format": "gguf",
            "model_family": "qwen4exp",
            "model_families": ["qwen4exp"],
            "model_type": "56.4B",
            "file_type": quant,
            "renderer": "qwen4",
            "parser": "qwen4",
            "requires": MIN_OLLAMA_VERSION or "0.40.21",
            "architecture": "amd64",
            "os": "linux",
        }
    elif MODEL_FAMILY == "muse-glimmer":
        params_raw = json.dumps(MUSE_GLIMMER_DEFAULT_PARAMS, separators=(",", ":")).encode()
        params_sha = hashlib.sha256(params_raw).hexdigest()
        with open(os.path.join(models, "blobs", f"sha256-{params_sha}"), "wb") as f:
            f.write(params_raw)
        layers.append({"mediaType": "application/vnd.ollama.image.params", "digest": f"sha256:{params_sha}", "size": len(params_raw)})
        diff_ids.append(f"sha256:{params_sha}")
        caps = ["completion", "tools", "thinking"]
        if projector is not None:
            caps.insert(1, "vision")
        config = {
            "model_format": "gguf",
            "model_family": "muse-glimmer",
            "model_families": ["muse-glimmer"],
            "model_type": "27.9B",
            "file_type": quant,
            "renderer": "glimmer-1.5",
            "parser": "glimmer",
            "requires": MIN_OLLAMA_VERSION or "0.40.25",
            "capabilities": caps,
            "architecture": "amd64",
            "os": "linux",
        }
    else:
        try:
            manifest = http(
                "GET",
                f"https://huggingface.co/v2/{REPO}/manifests/{FALLBACK_QUANT}",
                headers={"accept": "application/vnd.docker.distribution.manifest.v2+json"},
            )
            config = http("GET", f"https://huggingface.co/v2/{REPO}/blobs/{manifest['config']['digest']}")
        except Exception as err:
            log(f"using a built-in model config ({err})")
            config = {"model_format": "gguf", "model_family": "qwen35", "model_families": ["qwen35"], "architecture": "amd64", "os": "linux"}
    config["file_type"] = quant
    config["rootfs"] = {"type": "layers", "diff_ids": diff_ids}
    raw = json.dumps(config, separators=(",", ":")).encode()
    config_sha = hashlib.sha256(raw).hexdigest()
    with open(os.path.join(models, "blobs", f"sha256-{config_sha}"), "wb") as f:
        f.write(raw)
    manifest = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.docker.distribution.manifest.v2+json",
        "config": {"mediaType": "application/vnd.docker.container.image.v1+json", "digest": f"sha256:{config_sha}", "size": len(raw)},
        "layers": layers,
    }
    path = os.path.join(models, "manifests", "registry.ollama.ai", "library", MODEL)
    os.makedirs(path, exist_ok=True)
    with open(os.path.join(path, "latest"), "w") as f:
        json.dump(manifest, f)
    http("POST", OLLAMA + "/api/show", {"model": MODEL}, timeout=120)  # fails if Ollama can't read it


def pull_fallback():
    """The smaller build through `ollama pull` (disabled under STRICT_PROFILE)."""
    source = f"hf.co/{REPO}:{FALLBACK_QUANT}"
    request = urllib.request.Request(
        OLLAMA + "/api/pull",
        data=json.dumps({"model": source, "stream": True}).encode(),
        headers={"content-type": "application/json"},
    )
    last = 0
    with urllib.request.urlopen(request, timeout=3600) as response:
        for line in response:
            event = json.loads(line or b"{}")
            if event.get("error"):
                raise RuntimeError(public(event["error"]))
            if event.get("total") and time.time() - last > 10:
                last = time.time()
                report("downloading", f"Smaller build: {event.get('completed', 0) / 1e9:.1f} of {event['total'] / 1e9:.1f} GB", int(event.get("completed", 0) * 100 / event["total"]))
    http("POST", OLLAMA + "/api/copy", {"source": source, "destination": MODEL})


def fetch_model(models, free_bytes):
    """Downloads the chosen build into Ollama's store (needs nothing installed, so it runs first)."""
    files = model_files(QUANT)
    needed = sum(size for _, _, size in files) + (1 << 30)
    if free_bytes < needed:
        raise RuntimeError(f"only {free_bytes / 1e9:.0f} GB of disk free, {needed / 1e9:.0f} GB needed")
    blobs = os.path.join(models, "blobs")
    download(files, lambda name, sha: os.path.join(blobs, "sha256-" + sha))
    return files


def get_model(models, fetched):
    """Registers the downloaded build with Ollama; never silently downgrades when STRICT_PROFILE is set."""
    try:
        install_manifest(models, fetched.result(), QUANT)
        return QUANT
    except Exception as err:
        if CACHE_ID or STRICT_PROFILE:
            raise RuntimeError(f"The configured {QUANT} model is unavailable ({public(err)}). Try starting again.") from err
        log(f"{QUANT} unavailable ({public(err)}); using {FALLBACK_QUANT}")
        report("downloading", f"Using the smaller build instead ({public(err)})", 0)
        pull_fallback()
        return FALLBACK_QUANT


def load(context):
    """Loads the model at `context`; True when all of it is on the GPU(s)."""
    mark = os.path.getsize(OLLAMA_LOG) if os.path.exists(OLLAMA_LOG) else 0
    # Match website chat/compaction: changing context-shift later reloads Ollama's runner.
    try:
        http("POST", OLLAMA + "/api/generate", {"model": MODEL, "prompt": "", "stream": False, "keep_alive": -1, "shift": False, "options": {"num_ctx": context, "num_batch": BATCH_SIZE}}, timeout=1800)
    except urllib.error.HTTPError as err:
        detail = ""
        try:
            payload = json.loads(err.read(4096).decode("utf-8", "replace"))
            if isinstance(payload, dict) and isinstance(payload.get("error"), str):
                detail = payload["error"].replace(LAUNCH_TOKEN, "[redacted]")
                detail = re.sub(r"https?://\S+", "[URL hidden]", detail)
                detail = public(re.sub(r"[\r\n\t]+", " ", detail))
        except (ValueError, OSError):
            pass
        finally:
            err.close()
        suffix = f": {detail}" if detail else ""
        raise RuntimeError(f"Ollama model load failed (HTTP {err.code}){suffix}") from None
    loaded = http("GET", OLLAMA + "/api/ps").get("models", [])
    model = next((m for m in loaded if m.get("name", "").split(":")[0] == MODEL), None)
    if not model:
        return False
    try:
        with open(OLLAMA_LOG, "rb") as f:
            f.seek(mark)
            layers = re.findall(r"offloaded (\d+)/(\d+) layers to GPU", f.read().decode("utf-8", "replace"))
    except OSError:
        layers = []
    split = f", {layers[-1][0]}/{layers[-1][1]} layers on the GPU" if layers else ""
    log(f"{context} context: {model.get('size_vram', 0) / 1e9:.1f} of {model.get('size', 0) / 1e9:.1f} GB on the GPU{split}")
    if model.get("size_vram", 0) >= model.get("size", 1):
        return True
    if ALLOW_HOST_ENGRAM and layers and model.get("size_vram", 0) > 0:
        offloaded, total_layers = int(layers[-1][0]), int(layers[-1][1])
        if total_layers > 0 and offloaded >= total_layers:
            return True
    return False


def load_best():
    global PROFILE_ID
    for context in CONTEXTS:
        report("loading", f"Trying {context // 1024}K tokens of memory")
        try:
            if load(context):
                return context
        except Exception as err:
            PROFILE_ID = ""
            log(f"{context} context failed to load: {err}")
    if STRICT_PROFILE:
        raise RuntimeError(f"Qwen {MODEL_SIZE} {QUANT} did not fit entirely on this Colab GPU, even at {CONTEXTS[-1]:,} context tokens. Free GPU memory or select a larger Colab GPU; no CPU fallback was used.")
    load(CONTEXTS[-1])
    return CONTEXTS[-1]


def red_square_png(size=32):
    row = b"\x00" + b"\xff\x00\x00" * size
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(row * size))
        + chunk(b"IEND", b"")
    )


def sees_pictures(context):
    report("loading", "Checking whether the model can see pictures")
    try:
        reply = http(
            "POST",
            OLLAMA + "/api/chat",
            {
                "model": MODEL,
                "stream": False,
                "think": "low" if MODEL_FAMILY == "muse-glimmer" else False,
                "keep_alive": -1,
                "shift": False,
                "messages": [{"role": "user", "content": "What colour fills this picture? Answer with one word.", "images": [base64.b64encode(red_square_png()).decode()]}],
                "options": {"num_ctx": context, "num_batch": BATCH_SIZE, "num_predict": 512 if MODEL_FAMILY == "muse-glimmer" else 16, "temperature": 0},
            },
            timeout=600,
        )
        answer = reply.get("message", {}).get("content", "")
        log(f"picture check answered: {answer!r}")
        return "red" in answer.lower()
    except Exception as err:
        log(f"picture check failed: {err}")
        return False


# ------------------------------------------------------------------------------- pictures


class Pictures:
    """
    ComfyUI with Qwen-Image 2.1. prepare() installs it and fetches the files in the background while
    the server chats; start() and stop() hand it the GPU and take it back; make() runs one job.
    """

    def __init__(self, models_root, cache=None):
        self.dir = os.path.join(models_root, "ComfyUI")
        self.cache = cache
        self.status = "waiting"  # what prepare() is doing, for the page
        self.percent = 0
        self.ready = threading.Event()
        self.error = None
        self.process = None
        self.prep = None

    def prepare(self):
        """Starts the background preparation once; retries if a previous attempt failed."""
        if self.prep is None or (self.ready.is_set() and self.error is not None):
            self.error = None
            self.status = "waiting"
            self.percent = 0
            self.ready.clear()
            self.prep = Background(self._prepare)

    def _prepare(self):
        try:
            free = shutil.disk_usage(os.path.dirname(self.dir)).free
            cached_images = None
            if self.cache:
                try:
                    cached_images = validate_image_cache(self.cache, repo=IMAGE_REPO, revision=IMAGE_REVISION)
                    if {(f["folder"], f["source_path"]) for f in cached_images["files"]} != set(IMAGE_FILES):
                        raise CacheError("cached picture files do not match this server")
                    cache_bytes = sum(f["size"] for f in cached_images["files"])
                    copy_images = use_cache_copy(self.cache["root"], cache_bytes, free)

                    def copy_progress(finished, total):
                        self.status = f"Loading cached picture model: {finished / 1e9:.1f} of {total / 1e9:.1f} GB"
                        self.percent = int(finished * 100 / total)

                    stage_cached_images(self.cache, os.path.join(self.dir, "models"), repo=IMAGE_REPO, revision=IMAGE_REVISION, copy_files=copy_images, on_progress=copy_progress if copy_images else None)
                    log("Picture model cache hit: all four files; no image-model downloads")
                except Exception as err:
                    cached_images = None
                    log(f"Picture cache unavailable ({public(err)}); downloading normally")
            files = [] if cached_images else image_files()
            needed = sum(size for _, _, size, _ in files) + (3 << 30)
            if free < needed:
                raise RuntimeError(f"only {free / 1e9:.0f} GB of disk free for pictures, {needed / 1e9:.0f} GB needed")
            self.status = "Installing the picture tools"
            if not os.path.isdir(os.path.join(self.dir, "comfy")):
                source = self.dir + "-source"
                sh(f"git clone -q --depth 1 https://github.com/Comfy-Org/ComfyUI {source} >/tmp/comfy-install.log 2>&1")
                shutil.copytree(source, self.dir, dirs_exist_ok=True)
                shutil.rmtree(source)
            # Keep Colab's preinstalled torch: ComfyUI's pins would download gigabytes for nothing.
            with open(os.path.join(self.dir, "requirements.txt")) as f:
                wanted = [line.strip() for line in f if line.strip() and not line.startswith("#") and not re.match(r"torch(vision|audio)?\b", line.strip())]
            with open("/tmp/comfy-requirements.txt", "w") as f:
                f.write("\n".join(wanted) + "\n")
            sh("pip install -q -r /tmp/comfy-requirements.txt >>/tmp/comfy-install.log 2>&1")

            def progress(finished, total):
                self.status = f"Downloading the picture model: {finished / 1e9:.1f} of {total / 1e9:.1f} GB"
                self.percent = int(finished * 100 / total)

            dest = {name: os.path.join(self.dir, "models", folder, os.path.basename(name)) for folder, name, _, _ in files}
            for path in dest.values():
                os.makedirs(os.path.dirname(path), exist_ok=True)
            if files:
                download([(name, sha, size) for _, name, size, sha in files], lambda name, sha: dest[name], IMAGE_REPO, progress, workers=8)
                self.status = "Verifying the picture model files"
                for _, name, _, expected_sha in files:
                    path = dest[name]
                    digest = hashlib.sha256()
                    with open(path, "rb") as fh:
                        for block in iter(lambda: fh.read(4 << 20), b""):
                            digest.update(block)
                    if digest.hexdigest() != expected_sha:
                        try:
                            os.unlink(path)
                        except OSError:
                            pass
                        raise RuntimeError(f"SHA-256 verification failed for {os.path.basename(name)}")
            self.status = "Ready"
            self.percent = 100
        except Exception as err:
            self.error = f"{type(err).__name__}: {err}" if not isinstance(err, RuntimeError) else str(err)
            log(f"preparing pictures failed: {self.error} | {tail('/tmp/comfy-install.log')}")
        finally:
            self.ready.set()

    def start(self):
        """Starts ComfyUI (the chat model must be unloaded first) and waits until it answers."""
        if self.process and self.process.poll() is None:
            return
        out = os.path.join(os.path.dirname(self.dir), "comfy-output")
        os.makedirs(out, exist_ok=True)
        self.process = subprocess.Popen(
            [sys.executable, "main.py", "--listen", "127.0.0.1", "--port", str(COMFY_PORT), "--disable-auto-launch", "--output-directory", out],
            cwd=self.dir, stdout=open(COMFY_LOG, "a"), stderr=subprocess.STDOUT,
        )
        for _ in range(240):
            if self.process.poll() is not None:
                raise RuntimeError("ComfyUI stopped while starting: " + tail(COMFY_LOG, 4))
            try:
                http("GET", f"http://127.0.0.1:{COMFY_PORT}/system_stats", timeout=5)
                return
            except Exception:
                time.sleep(1)
        raise RuntimeError("ComfyUI didn't start: " + tail(COMFY_LOG, 4))

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.process.kill()
        self.process = None

    def make(self, job, keep_going):
        """Runs one job and uploads the result."""
        comfy = f"http://127.0.0.1:{COMFY_PORT}"
        mark = os.path.getsize(COMFY_LOG) if os.path.exists(COMFY_LOG) else 0
        try:
            queued = http("POST", comfy + "/prompt", {"prompt": workflow(job), "client_id": "heretic-qwen"}, timeout=60)
        except urllib.error.HTTPError as err:
            raise RuntimeError("ComfyUI refused the job: " + err.read().decode("utf-8", "replace")[:300])
        prompt_id = queued["prompt_id"]
        started = time.time()
        step = -1
        while time.time() - started < IMAGE_JOB_TIMEOUT_S:
            time.sleep(1.5)
            history = http("GET", f"{comfy}/history/{prompt_id}", timeout=30).get(prompt_id)
            if history:
                status = history.get("status") or {}
                if status.get("status_str") == "error":
                    messages = [m[1].get("exception_message", "") for m in status.get("messages", []) if m and m[0] == "execution_error"]
                    raise RuntimeError("ComfyUI failed: " + (messages[0] if messages else "unknown error")[:300])
                images = [img for out in history.get("outputs", {}).values() for img in out.get("images", [])]
                if images:
                    return self._deliver(comfy, job, images[0])
            now = sampling_step(mark)
            if now != step:
                step = now
                if not keep_going(max(step, 0)):
                    http("POST", comfy + "/interrupt", {}, timeout=10)
                    http("POST", comfy + "/queue", {"delete": [prompt_id]}, timeout=10)
                    log(f"picture {job['id']} was deleted on the page; stopped it")
                    return
        http("POST", comfy + "/interrupt", {}, timeout=10)
        raise RuntimeError("The picture took more than 30 minutes")

    def _deliver(self, comfy, job, image):
        query = urllib.parse.urlencode({"filename": image["filename"], "subfolder": image.get("subfolder", ""), "type": image.get("type", "output")})
        with urllib.request.urlopen(f"{comfy}/view?{query}", timeout=120) as response:
            png = response.read()
        from io import BytesIO
        from PIL import Image

        picture = Image.open(BytesIO(png))
        low, high = zip(*picture.convert("RGB").getextrema())
        if max(h - l for l, h in zip(low, high)) < 4:
            raise RuntimeError("The picture came out blank (one flat colour)")
        preview = picture.convert("RGB")
        preview.thumbnail((640, 640))
        buffer = BytesIO()
        preview.save(buffer, "WEBP", quality=82)
        upload(f"/_relay/image-result?id={job['id']}&kind=thumb", buffer.getvalue(), "image/webp")
        upload(f"/_relay/image-result?id={job['id']}&kind=full", png, "image/png")
        try:
            os.remove(os.path.join(os.path.dirname(self.dir), "comfy-output", image.get("subfolder", ""), image["filename"]))
        except OSError:
            pass


def image_files():
    """Pinned (folder, name, size, sha256) for official Comfy-Org Qwen-Image 2.1 files."""
    return [(folder, name, *IMAGE_FILE_HASHES[name]) for folder, name in IMAGE_FILES]


def workflow(job):
    """The ComfyUI API graph for one text-to-image job (Turbo LoRA for "fast")."""
    graph = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": os.path.basename(IMAGE_FILES[0][1]), "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": os.path.basename(IMAGE_FILES[1][1]), "type": "qwen_image", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": os.path.basename(IMAGE_FILES[2][1])}},
        "4": {"class_type": "TextEncodeQwenImage21", "inputs": {"clip": ["2", 0], "prompt": job["prompt"], "negative_prompt": job.get("negative") or "", "resolution": 1024}},
        "5": {"class_type": "EmptyLatentImage", "inputs": {"width": job["width"], "height": job["height"], "batch_size": 1}},
        "6": {"class_type": "KSampler", "inputs": {
            "model": ["9", 0] if job["speed"] == "fast" else ["1", 0],
            "positive": ["4", 0], "negative": ["4", 1], "latent_image": ["5", 0],
            "seed": job["seed"], "steps": job["steps"], "cfg": job["cfg"],
            "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0,
        }},
        "7": {"class_type": "VAEDecode", "inputs": {"samples": ["6", 0], "vae": ["3", 0]}},
        "8": {"class_type": "SaveImage", "inputs": {"images": ["7", 0], "filename_prefix": job["id"]}},
    }
    if job["speed"] == "fast":
        graph["9"] = {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": os.path.basename(IMAGE_FILES[3][1]), "strength_model": 1.0}}
    return graph


def sampling_step(mark):
    """The latest sampling step ComfyUI's progress bar printed since `mark` (a log offset), or -1."""
    try:
        with open(COMFY_LOG, "rb") as f:
            f.seek(mark)
            found = re.findall(r"(\d+)/(\d+) \[", f.read().decode("utf-8", "replace"))
    except OSError:
        return -1
    return int(found[-1][0]) if found else -1


def report_mode(target, mode, state, detail=None, percent=None):
    try:
        relay("POST", "/_relay/mode", {"target": target, "mode": mode, "state": state, "detail": detail, "percent": percent})
    except Exception as err:
        log(f"mode report failed: {err}")


def unload_chat_model():
    http("POST", OLLAMA + "/api/generate", {"model": MODEL, "keep_alive": 0}, timeout=120)
    for _ in range(60):
        if not http("GET", OLLAMA + "/api/ps").get("models"):
            return
        time.sleep(1)


def switch_to_pictures(pictures, url, context):
    """Hands the GPU to ComfyUI; on failure gives it back to the chat model. True when it worked."""
    try:
        report_mode(url, "images", "switching", "Unloading the chat model", 5)
        pictures.prepare()
        while not pictures.ready.wait(5):
            report_mode(url, "images", "switching", pictures.status, max(10, min(85, pictures.percent)))
        if pictures.error:
            raise RuntimeError(pictures.error)
        unload_chat_model()
        report_mode(url, "images", "switching", "Starting the picture model", 90)
        pictures.start()
        report_mode(url, "images", "ready", "Ready for pictures", 100)
        log("pictures have the GPU")
        return True
    except Exception as err:
        message = public(f"{type(err).__name__}: {err}" if not isinstance(err, RuntimeError) else err)
        log(f"switching to pictures failed: {message}")
        pictures.stop()
        report_mode(url, "images", "failed", message)
        load(context)
        return False


def switch_to_chat(pictures, url, context):
    report_mode(url, "chat", "switching", "Freeing the GPU", 20)
    pictures.stop()
    report_mode(url, "chat", "switching", "Loading the chat model", 50)
    load(context)
    report_mode(url, "chat", "ready", "Ready to chat", 100)
    log("the chat model has the GPU again")


def run_job(job):
    """Makes one picture, reporting each step; failures are reported to the page."""
    def keep_going(step):
        try:
            return not relay("POST", "/_relay/image-progress", {"id": job["id"], "step": step}).get("cancel")
        except Exception:
            return True

    log(f"picture {job['id']}: {job['width']}x{job['height']}, {job['steps']} steps")
    started = time.time()
    try:
        PICTURES.make(job, keep_going)
        log(f"picture {job['id']} done in {time.time() - started:.0f} s")
    except Exception as err:
        message = public(err)
        log(f"picture {job['id']} failed: {message} | {tail(COMFY_LOG, 3)}")
        try:
            upload(f"/_relay/image-result?id={job['id']}&kind=error", json.dumps({"error": message}).encode(), "application/json")
        except Exception:
            pass


# ----------------------------------------------------------------------------------- serving


# Cloudflare refuses new quick tunnels now and then (429 from shared cloud IPs). Retry with
# growing pauses instead of ending the run.
TUNNEL_RETRY_FIRST_S = 15
TUNNEL_RETRY_MAX_S = 120


def open_quick_tunnel():
    """One try: the new trycloudflare address, or None (and the log's end) when Cloudflare refused it."""
    subprocess.run(["pkill", "-x", "cloudflared"], check=False)
    time.sleep(1)
    process = subprocess.Popen(
        [CLOUDFLARED_BIN, "tunnel", "--no-autoupdate", "--url", STREAM_PROXY, "--http-host-header", "localhost:11435"],
        stdout=open("/tmp/cloudflared.log", "w"),
        stderr=subprocess.STDOUT,
    )
    for _ in range(60):
        time.sleep(2)
        text = tail("/tmp/cloudflared.log", 200)
        found = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", text)
        if found:
            return found.group(0), text
        if process.poll() is not None or "provisioning failed" in text or "Tunnelstore request failed" in text:
            break
    subprocess.run(["pkill", "-x", "cloudflared"], check=False)
    return None, tail("/tmp/cloudflared.log")


def start_tunnel(give_up_s=TUNNEL_GIVE_UP_S):
    """A working public tunnel to the stream proxy, asking Cloudflare again for up to `give_up_s`."""
    deadline = time.time() + give_up_s
    pause = TUNNEL_RETRY_FIRST_S
    tries = 0
    while True:
        tries += 1
        url, text = open_quick_tunnel()
        if url:
            break
        refused = "429" in text or "provisioning failed" in text or "Tunnelstore" in text
        if time.time() + pause > deadline:
            raise RuntimeError(f"The Cloudflare tunnel didn't start after {tries} tries: " + text)
        log(f"Cloudflare {'is limiting new quick tunnels (429)' if refused else 'gave no tunnel address'}; trying again in {pause} s (try {tries})")
        time.sleep(pause)
        pause = min(pause * 2, TUNNEL_RETRY_MAX_S)
    for _ in range(45):  # the new hostname takes a few seconds to resolve everywhere
        if public_answers(url):
            return url
        time.sleep(2)
    return url


def public_answers(url):
    """The model answers through the public tunnel."""
    try:
        http("GET", url + "/api/version", timeout=15)
        return True
    except Exception:
        return False


def local_answers():
    """The model answers on this machine: the stream proxy the tunnel points at, and Ollama behind it."""
    for base in (STREAM_PROXY, OLLAMA):
        try:
            http("GET", base + "/api/version", timeout=10)
        except Exception:
            return False
    return True


def reachable(url):
    """Where serving is broken, if it is: "ok", "local", or "public"."""
    if not local_answers():
        return "local"
    return "ok" if public_answers(url) else "public"


def restart_ollama(context, load_model=True):
    """Ollama stopped answering here: starts it again and reloads the chat model (the tunnel stays)."""
    subprocess.run(["pkill", "-x", os.path.basename(OLLAMA_BIN)], check=False)
    time.sleep(2)
    start_ollama(MODELS_DIR)
    if load_model:
        load(context)


def gpu_busy():
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=20,
        ).stdout
        return any(int(v) > BUSY_GPU_PERCENT for v in out.split() if v.strip().isdigit())
    except Exception:
        return False


def requests_served():
    """How many chat and generate requests Ollama has finished (its access log lines)."""
    try:
        with open(OLLAMA_LOG, encoding="utf-8", errors="replace") as f:
            return len(re.findall(r'POST\s+"/api/(?:chat|generate)"', f.read()))
    except OSError:
        return 0


class Stop(Exception):
    """Ends serving, with the reason the website shows (one of STOP_REASONS) and a short detail."""

    def __init__(self, reason, detail="", idle_minutes=None):
        super().__init__(detail or reason)
        self.reason = reason
        self.detail = detail
        self.idle_minutes = idle_minutes


def unauthorized(err):
    """The relay refused this run's key."""
    return isinstance(err, urllib.error.HTTPError) and err.code == 401


def sign_off(target, reason, detail="", idle_minutes=None):
    """Tells the relay this server is going, and why, so the page can say so. Once a run; never raises."""
    global SIGNED_OFF
    if SIGNED_OFF or not target:
        return
    SIGNED_OFF = True
    body = {"target": target, "reason": reason if reason in STOP_REASONS else "crashed",
            "detail": public(detail) if detail else "", "uptime_s": int(max(0, time.time() - STARTED)),
            "run_id": RUN_ID}
    if reason == "idle" and isinstance(idle_minutes, int) and idle_minutes > 0:
        body["idle_minutes"] = idle_minutes
    try:
        relay("POST", "/_relay/unregister", body)
    except Exception as err:
        log(f"sign-off failed: {err}")


def on_terminate(signum, _frame):
    """SIGTERM (the session is being stopped): unwind like an exit, so serving signs off on the way out."""
    raise SystemExit(128 + signum)


def install_terminate_handler():
    try:
        signal.signal(signal.SIGTERM, on_terminate)
    except (ValueError, OSError, AttributeError):
        pass


def serve(context, vision, quant, url):
    """
    Registers the tunnel and serves until a reason to stop (see STOP_REASONS), then signs off with
    that reason, however serving ended. A tunnel that stops answering is replaced, and Ollama is
    restarted if it is what stopped answering; both are retried with a growing wait.
    """
    mode = "chat"

    def register(target):
        global CURRENT_TARGET
        relay("POST", "/_relay/register", {
            "target": target,
            "host": RUNTIME_HOST,
            "model_size": MODEL_SIZE,
            **({"gpu_name": GPU_NAME} if GPU_NAME else {}),
            **({"model_name": MODEL_DISPLAY_NAME} if MODEL_DISPLAY_NAME else {}),
            **({"model_author": MODEL_AUTHOR} if MODEL_AUTHOR else {}),
            **({"model_family": MODEL_FAMILY} if MODEL_FAMILY else {}),
            "num_ctx": context,
            "num_batch": BATCH_SIZE,
            **({"profile_id": PROFILE_ID} if PROFILE_ID else {}),
            **({"profile_key": PROFILE_KEY} if PROFILE_KEY else {}),
            **({"gpu_vram_gib": round(float(GPU_VRAM_GIB), 1)} if isinstance(GPU_VRAM_GIB, (int, float)) and GPU_VRAM_GIB > 0 else {}),
            "job_max_leg_seconds": 300,
            "job_control": True,
            "control_key": CONTROL_KEY,
            "inference_transport": "jobs-v1",
            "vision": vision,
            "quant": quant,
            "control": True,
            "mode": mode,
            "run_id": RUN_ID,
            "uptime_s": int(max(0, time.time() - STARTED)),
            **({"web_key": WEB_KEY} if WEB_ROUTES else {}),
        })
        CURRENT_TARGET = target
        log(f"READY at {target}: {MODEL_SIZE} {quant}, {context // 1024}K context, pictures {'on' if vision else 'off'}")

    def register_until_done(target):
        """The first registration, retried with a growing wait while the relay can't be reached."""
        wait, since = 5, time.time()
        while True:
            try:
                return register(target)
            except Exception as err:
                if unauthorized(err):
                    raise Stop("replaced", "The relay rejected this notebook's key")
                if time.time() - since >= TUNNEL_GIVE_UP_S:
                    raise Stop("tunnel_failed", f"Couldn't register with the website for {TUNNEL_GIVE_UP_S // 60} minutes: {public(err)}")
                log(f"registering failed ({public(err)}); trying again in {wait} s")
                time.sleep(wait)
                wait = min(wait * 2, 60)

    reason, detail, idle_minutes = "crashed", "", None
    try:
        report("connecting", "Connecting to this page")
        register_until_done(url)
        PICTURES.prepare()  # in the background, so the first switch to pictures is quick
        served = requests_served()
        last_used = time.time()
        next_check = time.time() + TUNNEL_CHECK_S
        trouble = None  # (what, since) while serving is broken: "local" or "public"
        failures = 0
        repairs = 0
        pending = None
        refused = 0

        def check_and_repair():
            nonlocal url, trouble, failures, repairs, pending, next_check
            next_check = time.time() + TUNNEL_CHECK_S
            if pending:
                register(pending)
                url, pending = pending, None
                trouble, failures, repairs = None, 0, 0
                return
            state = reachable(url)
            if state == "ok":
                if trouble:
                    log("The model answers through the tunnel again")
                trouble, failures, repairs = None, 0, 0
                return
            if not trouble or trouble[0] != state:
                trouble, failures, repairs = (state, time.time()), 0, 0
            failures += 1
            if failures < 2:
                return
            failures = 0
            repairs += 1
            if state == "local":
                log("Ollama stopped answering on this machine; restarting it (the tunnel is fine)")
                restart_ollama(context, load_model=mode == "chat")
            else:
                log("The tunnel dropped; opening a new one")
                pending = start_tunnel(give_up_s=0)
                register(pending)
                url, pending = pending, None

        while True:
            if time.time() - STARTED >= MAX_RUNTIME_S:
                raise Stop("runtime_limit", "Colab's 12-hour session limit was near")
            time.sleep(IMAGE_POLL_S if mode == "images" else CHAT_POLL_S)
            now_served = requests_served()
            jobs = globals().get("OWNER_JOBS")
            if now_served != served or (jobs and jobs.busy()) or gpu_busy():
                served = now_served
                last_used = time.time()

            try:
                idle_s = int(time.time() - last_used)
                uptime_s = int(max(0, time.time() - STARTED))
                active = "".join("&active_generation=" + owner for owner in jobs.active_generations()) if jobs else ""
                tunnel = "&tunnel=reconnecting" if trouble else ""
                command = relay("GET", f"/_relay/command?target={urllib.parse.quote(url, safe='')}&idle={idle_s}&run_id={RUN_ID}&uptime={uptime_s}{tunnel}{active}")
                refused = 0
                if jobs and isinstance(command, dict):
                    jobs.cancel_generations(command.get("stop_generations", []))
            except Exception as err:
                if unauthorized(err):
                    refused += 1
                    if refused >= REPLACED_AFTER_401S:
                        raise Stop("replaced", "The relay stopped accepting this notebook's key")
                log(f"couldn't reach the relay: {err}")
                command = None
            if command:
                if command.get("shutdown"):
                    if command.get("reason") == "replaced":
                        raise Stop("replaced", "Another server took over")
                    if command.get("reason") == "browser_closed":
                        raise Stop("browser_closed", "Disconnected after the browser closed")
                    raise Stop("requested", "The website asked it to stop")
                if not command.get("registered") and not pending:
                    try:
                        register(url)
                    except Exception as err:
                        if unauthorized(err):
                            raise Stop("replaced", "The relay no longer accepts this notebook's key")
                        log(f"registering again failed ({public(err)}); trying on the next poll")
                wanted = command.get("mode") or "chat"
                switch_to = command.get("switch_profile")
                if switch_to and mode == "chat" and callable(SWITCH_MODEL_HANDLER) and not (jobs and jobs.busy()):
                    switched = SWITCH_MODEL_HANDLER(switch_to, url, {"context": context, "vision": vision, "quant": quant})
                    if isinstance(switched, dict) and switched.get("ok"):
                        context = switched["context"]
                        vision = switched["vision"]
                        quant = switched["quant"]
                        try:
                            register(url)
                        except Exception as err:
                            log(f"registering after model switch failed ({public(err)}); will retry on next poll")
                        try:
                            relay("POST", "/_relay/model-status", {
                                "target": url,
                                "profile": switched.get("profile_key") or PROFILE_KEY or switch_to,
                                "state": "ready",
                                "detail": f"Switched to {MODEL_DISPLAY_NAME or MODEL_SIZE} ({quant})",
                                "percent": 100,
                            })
                        except Exception:
                            pass
                    last_used = time.time()
                elif wanted == "images" and mode == "chat":
                    if switch_to_pictures(PICTURES, url, context):
                        mode = "images"
                    last_used = time.time()
                elif wanted == "chat" and mode == "images":
                    switch_to_chat(PICTURES, url, context)
                    mode = "chat"
                    last_used = time.time()
                elif command.get("job") and mode == "images":
                    run_job(command["job"])
                    last_used = time.time()
                idle = command.get("idle_minutes") or 0
                if idle and time.time() - last_used > idle * 60:
                    raise Stop("idle", f"Nobody used it for {idle} minutes", idle)

            if time.time() < next_check:
                continue
            try:
                check_and_repair()
            except Exception as err:
                if unauthorized(err):
                    raise Stop("replaced", "The relay no longer accepts this notebook's key")
                wait = min(TUNNEL_CHECK_S * 2 ** max(0, repairs - 1), 120)
                next_check = time.time() + wait
                log(f"repairing the connection failed ({public(err)}); trying again in {wait} s")
            if trouble and time.time() - trouble[1] >= TUNNEL_GIVE_UP_S:
                if trouble[0] == "local":
                    raise Stop("crashed", f"Ollama stopped answering on this machine and didn't come back in {TUNNEL_GIVE_UP_S // 60} minutes")
                raise Stop("tunnel_failed", f"The tunnel stopped answering and no new one worked for {TUNNEL_GIVE_UP_S // 60} minutes")
    except Stop as stop:
        reason, detail, idle_minutes = stop.reason, stop.detail, stop.idle_minutes
    except KeyboardInterrupt:
        reason, detail = "terminated", "It was stopped in the Colab notebook"
        raise
    except SystemExit:
        reason, detail = "terminated", "Colab ended the notebook's session"
        raise
    except Exception as err:
        reason, detail = "crashed", public(f"{type(err).__name__}: {err}" if not isinstance(err, RuntimeError) else err)
        raise
    finally:
        pictures = globals().get("PICTURES")
        if pictures is not None:
            try:
                pictures.stop()
            except Exception as err:
                log(f"stopping pictures failed: {err}")
        log(f"Shutting down ({reason}){': ' + detail if detail else ''}.")
        sign_off(CURRENT_TARGET or url, reason, detail, idle_minutes)


def apply_remembered_fit():
    """Ask the relay if this exact cached profile already has a measured GPU fit and vision result."""
    global CONTEXTS, KNOWN_VISION
    if not PROFILE_ID:
        return
    try:
        query = urllib.parse.urlencode({"profile_id": PROFILE_ID, "quant": QUANT, "num_batch": BATCH_SIZE})
        answer = relay("GET", "/_relay/command?" + query)
        fit = answer.get("known_fit") if isinstance(answer, dict) else None
        if not isinstance(fit, dict):
            return
        num_ctx = fit.get("num_ctx")
        if isinstance(num_ctx, int) and num_ctx in CONTEXTS:
            narrowed = [c for c in CONTEXTS if c <= num_ctx]
            if narrowed:
                CONTEXTS = narrowed
                log(f"Reusing measured context fit for this profile: starting at {num_ctx:,} tokens")
        if fit.get("vision") is True:
            KNOWN_VISION = True
    except Exception as err:
        log(f"could not check remembered fit: {err}")


def main():
    """
    Stages or downloads the model in parallel with installing Ollama/cloudflared, starts the tunnel
    while loading onto GPU, checks vision if needed, and serves.
    """
    global OPLOG
    if OPLOG is None:
        OPLOG = NotebookLogReporter(RELAY, RUNTIME_HOST, headers={RELAY_HEADER: LAUNCH_TOKEN}, secrets=(LAUNCH_TOKEN, WEB_KEY, CONTROL_KEY))
    started = time.time()
    log(f"Heretic Qwen server starting on Colab ({MODEL_SIZE} {QUANT})")
    watch_memory()
    install_terminate_handler()
    models, free_bytes = models_dir()
    global PICTURES, PROFILE_ID, KNOWN_VISION, MODELS_DIR
    MODELS_DIR = models

    cache_root = CACHE_ROOT if CACHE_ROOT and os.path.isdir(CACHE_ROOT) else None
    model_cache = discover_cache(cache_root, repo=REPO, quant=QUANT, model_name=MODEL, cache_id=CACHE_ID or None) if cache_root else None
    runtime_cache = None
    image_cache = None
    if model_cache and isinstance(model_cache["manifest"].get("runtime"), dict):
        bundled_ver = model_cache["manifest"]["runtime"].get("ollama", {}).get("version")
        if MIN_OLLAMA_VERSION is None or (bundled_ver and parse_version(bundled_ver) >= parse_version(MIN_OLLAMA_VERSION)):
            runtime_cache = model_cache
    if runtime_cache is None and cache_root and "discover_runtime_cache" in globals():
        runtime_cache = discover_runtime_cache(cache_root, min_ollama_version=MIN_OLLAMA_VERSION)
    if model_cache and isinstance(model_cache["manifest"].get("images"), dict):
        image_cache = model_cache
    elif cache_root and "discover_image_cache" in globals():
        image_cache = discover_image_cache(cache_root, repo=IMAGE_REPO, revision=IMAGE_REVISION)

    cached_model = False
    stage_task = None
    if model_cache:
        cache_bytes = sum(f["size"] for f in model_cache["manifest"]["model"]["files"] if f.get("role") in ("model", "projector"))
        copy_blobs = use_cache_copy(model_cache["root"], cache_bytes, free_bytes)

        def stage_model():
            last_report = [0.0]

            def on_copy(copied, total):
                now = time.time()
                if now - last_report[0] >= 5 or copied >= total:
                    last_report[0] = now
                    report("downloading", f"Loading cached model: {copied / 1e9:.1f} of {total / 1e9:.1f} GB", int(copied * 100 / total))

            stage_cached_model(model_cache, models, copy_blobs=copy_blobs, on_progress=on_copy if copy_blobs else None)
            mode_label = "copied from Google Drive to local SSD" if copy_blobs else "linked from cache"
            log(f"Text model cache hit: {model_cache['manifest']['cache_id']} ({mode_label}; no external downloads)")
            return True

        stage_task = Background(stage_model)
    else:
        log("No matching Google Drive model cache found; downloading from Hugging Face")
        PROFILE_ID = ""
        KNOWN_VISION = None

    PICTURES = Pictures(os.path.dirname(models), image_cache)
    fetched = None if stage_task else Background(lambda: fetch_model(models, free_bytes))
    install(runtime_cache, os.path.join(os.path.dirname(models), "heretic-runtime"))
    start_ollama(models)
    log(f"runtime ready in {time.time() - started:.0f} s")

    if stage_task:
        try:
            cached_model = bool(stage_task.result())
        except Exception as err:
            log(f"Text model cache unavailable ({public(err)}); downloading normally")
            PROFILE_ID = ""
            KNOWN_VISION = None
            fetched = Background(lambda: fetch_model(models, shutil.disk_usage(models).free))

    if cached_model:
        try:
            http("POST", OLLAMA + "/api/show", {"model": MODEL}, timeout=120)
            quant = QUANT
        except Exception as err:
            log(f"Ollama could not read the cached model ({public(err)}); downloading normally")
            PROFILE_ID = ""
            KNOWN_VISION = None
            for entry in model_cache["manifest"]["model"]["files"]:
                path = os.path.join(models, "blobs", "sha256-" + entry["sha256"])
                if os.path.islink(path) and os.path.realpath(path) == _cache_inside(model_cache["root"], entry["path"]):
                    os.unlink(path)
            fetched = Background(lambda: fetch_model(models, shutil.disk_usage(models).free))
            quant = get_model(models, fetched)
    else:
        quant = get_model(models, fetched)
    log(f"model ready to load at {time.time() - started:.0f} s")
    apply_remembered_fit()

    # Job envelopes add a small identity/path wrapper around the original 4 MiB payload.
    proxy = start_stream_proxy(OLLAMA, port=11435, max_request_bytes=4 * 1024 * 1024 + 1024)
    try:
        global OWNER_JOBS, WEB_ROUTES
        OWNER_JOBS = install_async_job_routes(proxy, max_job_seconds=7200, max_stream_seconds=300, control_token=CONTROL_KEY)
        # Web search and page reads for the chat run from this notebook's network.
        if "install_web_routes" in globals():
            install_web_routes(proxy, WEB_KEY)
            WEB_ROUTES = True
        tunnel = Background(start_tunnel)
        report("loading", "Loading the model onto the GPU")
        context = load_best()
        vision = False if not HAS_PROJECTOR else (True if KNOWN_VISION else sees_pictures(context))
        url = tunnel.result()
        log(f"up in {time.time() - started:.0f} s")
        serve(context, vision, quant, url)
    finally:
        proxy.shutdown()
        proxy.server_close()


if __name__ == "__main__":
    final_status = "COMPLETE"
    try:
        main()
    except Exception as err:
        final_status = "ERROR"
        message = public(f"{type(err).__name__}: {err}" if not isinstance(err, RuntimeError) else err)
        report("failed", message)
        sign_off(CURRENT_TARGET, "crashed", message)
        raise
    finally:
        if OPLOG is not None:
            OPLOG.finish(final_status, wait=6)
    sys.exit(0)

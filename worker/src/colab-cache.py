"""Read a persistent Google Drive or local Colab cache; stage writable Ollama/ComfyUI stores.

Large payload hashes are verified by the cache builder, not hashed again on every startup.
Discovery supports both a self-contained cache.json and modular Drive folders:
  <CACHE_DIR>/runtime/runtime.json   (shared Ollama + cloudflared)
  <CACHE_DIR>/images/images.json     (optional shared ComfyUI image models)
  <CACHE_DIR>/models/<profile>/cache.json  (per-profile chat model + projector)
Model, runtime and image staging fail independently with CacheError; callers retain
their normal download/install fallback. Nothing writes into the cache folder.
"""

import hashlib
import json
import os
import re
import shutil
import stat
import tarfile
import tempfile


class CacheError(ValueError):
    pass


_CACHE_COPY_BLOCK = 4 * 1024 * 1024
_CACHE_RELEASE_BYTES = 32 * 1024 * 1024


def _version_tuple(version):
    return tuple(int(part) for part in re.findall(r"\d+", str(version or "")))


def _cache_release_written(handle, offset, length):
    """Flush written copy bytes to disk and drop them from Linux page cache (best effort)."""
    if length <= 0:
        return
    try:
        handle.flush()
        os.fdatasync(handle.fileno())
        os.posix_fadvise(handle.fileno(), offset, length, os.POSIX_FADV_DONTNEED)
    except (AttributeError, OSError):
        pass


def _cache_relative(value):
    if not isinstance(value, str) or not value or "\\" in value:
        raise CacheError("cache path must be a relative POSIX path")
    if value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        raise CacheError("absolute cache path")
    if any(part in ("", ".", "..") for part in value.split("/")):
        raise CacheError("unsafe cache path")
    return value


def _cache_inside(root, relative):
    root = os.path.realpath(root)
    path = os.path.realpath(os.path.join(root, _cache_relative(relative)))
    try:
        contained = os.path.commonpath((root, path)) == root
    except ValueError:
        contained = False
    if not contained:
        raise CacheError("cache path escapes its root")
    return path


def _cache_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _cache_file(cache, entry, *, hash_small=False):
    if not isinstance(entry, dict):
        raise CacheError("invalid cache file descriptor")
    size, digest = entry.get("size"), entry.get("sha256")
    if type(size) is not int or size < 0 or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise CacheError("invalid cache file size or digest")
    path = _cache_inside(cache["root"], entry.get("path"))
    if not os.path.isfile(path) or os.path.getsize(path) != size:
        raise CacheError("cache file missing or truncated: " + entry["path"])
    if hash_small:
        if size > 1024 * 1024:
            raise CacheError("cache metadata exceeds 1 MiB")
        if _cache_hash(path) != digest:
            raise CacheError("cache metadata digest mismatch: " + entry["path"])
    return path


def _cache_model(cache):
    model = cache["manifest"].get("model")
    if not isinstance(model, dict):
        raise CacheError("model cache metadata missing")
    if not isinstance(model.get("name"), str) or not re.fullmatch(r"[A-Za-z0-9_.-]+", model["name"]):
        raise CacheError("invalid model name")
    if not all(isinstance(model.get(key), str) and model[key] for key in ("repo", "revision", "quant")):
        raise CacheError("model identity is incomplete")
    files = model.get("files")
    if not isinstance(files, list) or not (2 <= len(files) <= 4) or any(not isinstance(item, dict) for item in files):
        raise CacheError("model cache needs model and config files (with optional projector and params)")
    by_role = {item.get("role"): item for item in files}
    allowed_roles = {"model", "projector", "config", "params"}
    if len(by_role) != len(files) or not {"model", "config"}.issubset(by_role) or not set(by_role).issubset(allowed_roles):
        raise CacheError("invalid model cache roles")
    paths = {role: _cache_file(cache, item, hash_small=role in ("config", "params")) for role, item in by_role.items()}
    manifest_path = _cache_inside(cache["root"], model.get("manifest"))
    if not os.path.isfile(manifest_path) or os.path.getsize(manifest_path) > 1024 * 1024:
        raise CacheError("model manifest missing or too large")
    if _cache_hash(manifest_path) != model.get("manifest_sha256"):
        raise CacheError("model manifest digest mismatch")
    with open(manifest_path, encoding="utf-8") as source:
        manifest = json.load(source)
    if not isinstance(manifest, dict):
        raise CacheError("invalid Ollama manifest")
    role_media = {
        "model": "application/vnd.ollama.image.model",
        "projector": "application/vnd.ollama.image.projector",
        "params": "application/vnd.ollama.image.params",
    }
    expected_types = {role: media_type for role, media_type in role_media.items() if role in by_role}
    layers = manifest.get("layers")
    if manifest.get("schemaVersion") != 2 or not isinstance(layers, list) or len(layers) != len(expected_types):
        raise CacheError("unsupported Ollama manifest")
    for role, media_type in expected_types.items():
        entry = by_role[role]
        matches = [layer for layer in layers if isinstance(layer, dict) and layer.get("mediaType") == media_type]
        if len(matches) != 1 or matches[0].get("digest") != "sha256:" + entry["sha256"] or matches[0].get("size") != entry["size"]:
            raise CacheError("Ollama manifest layer does not match cache")
    config = manifest.get("config", {})
    if not isinstance(config, dict) or config.get("digest") != "sha256:" + by_role["config"]["sha256"] or config.get("size") != by_role["config"]["size"]:
        raise CacheError("Ollama manifest config does not match cache")
    return model, by_role, paths, manifest_path


def _load_cache_json(root, filename):
    root = os.path.realpath(root)
    metadata = _cache_inside(root, filename)
    if os.path.getsize(metadata) > 1024 * 1024:
        raise CacheError("cache metadata exceeds 1 MiB")
    with open(metadata, encoding="utf-8") as source:
        manifest = json.load(source)
    if not isinstance(manifest, dict) or type(manifest.get("schema")) is not int or manifest["schema"] != 1:
        raise CacheError("unsupported cache schema")
    return {"root": root, "manifest": manifest}


def validate_cache(root, *, repo, quant, model_name, cache_id=None):
    cache = _load_cache_json(root, "cache.json")
    manifest = cache["manifest"]
    if not isinstance(manifest.get("cache_id"), str) or not manifest["cache_id"]:
        raise CacheError("cache identity missing")
    if cache_id is not None and manifest["cache_id"] != cache_id:
        raise CacheError("cache identity mismatch")
    model, _, _, _ = _cache_model(cache)
    if (model["repo"], model["quant"], model["name"]) != (repo, quant, model_name):
        raise CacheError("cached model identity mismatch")
    return cache


def _walk_cache_dirs(input_root, max_depth):
    if type(max_depth) is not int or not 0 <= max_depth <= 3:
        raise ValueError("cache search depth must be between zero and three")
    if not input_root or not os.path.isdir(input_root):
        return
    input_root = os.path.realpath(input_root)
    for directory, children, files in os.walk(input_root, followlinks=False):
        relative = os.path.relpath(directory, input_root)
        depth = 0 if relative == "." else len(relative.split(os.sep))
        children[:] = sorted(children) if depth < max_depth else []
        yield directory, files


def discover_cache(input_root="/content/drive/MyDrive/heretic-qwen-cache", *, repo, quant, model_name, cache_id=None, max_depth=3):
    """Find a matching cache.json no more than three directory levels below input_root."""
    for directory, files in _walk_cache_dirs(input_root, max_depth):
        if "cache.json" not in files:
            continue
        try:
            return validate_cache(directory, repo=repo, quant=quant, model_name=model_name, cache_id=cache_id)
        except (CacheError, OSError, ValueError, TypeError):
            continue
    return None


def validate_runtime_cache(cache, *, ollama_version=None, min_ollama_version=None, cloudflared_version=None):
    runtime = cache["manifest"].get("runtime")
    if not isinstance(runtime, dict) or runtime.get("platform") != "linux-amd64":
        raise CacheError("unsupported cached runtime platform")
    components = {}
    for name, expected_version in (("ollama", ollama_version), ("cloudflared", cloudflared_version)):
        entry = runtime.get(name)
        if not isinstance(entry, dict) or not isinstance(entry.get("version"), str) or not entry["version"]:
            raise CacheError("cached runtime version missing")
        if expected_version is not None and entry["version"] != expected_version:
            raise CacheError("cached runtime version mismatch")
        if name == "ollama" and min_ollama_version is not None and _version_tuple(entry["version"]) < _version_tuple(min_ollama_version):
            raise CacheError("cached runtime version too old")
        components[name] = _cache_file(cache, entry)
    executable = _cache_relative(runtime["ollama"].get("executable"))
    return components, executable


def discover_runtime_cache(input_root="/content/drive/MyDrive/heretic-qwen-cache", *, ollama_version=None, min_ollama_version=None, cloudflared_version=None, max_depth=3):
    """Find a valid runtime cache (standalone runtime.json or bundled cache.json)."""
    for filename in ("runtime.json", "cache.json"):
        for directory, files in _walk_cache_dirs(input_root, max_depth):
            if filename not in files:
                continue
            try:
                cache = _load_cache_json(directory, filename)
                validate_runtime_cache(cache, ollama_version=ollama_version, min_ollama_version=min_ollama_version, cloudflared_version=cloudflared_version)
                return cache
            except (CacheError, OSError, ValueError, TypeError):
                continue
    return None


def _cache_copy_atomic(source, destination):
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=".cache-", dir=os.path.dirname(destination))
    os.close(handle)
    try:
        shutil.copyfile(source, temporary)
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _cache_copy_large(source, destination, expected_size, on_chunk=None):
    """Stream a large cached blob to local SSD, skipping if already present and matching size."""
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    if os.path.isfile(destination) and not os.path.islink(destination) and os.path.getsize(destination) == expected_size:
        if on_chunk:
            on_chunk(expected_size)
        return
    if os.path.lexists(destination) and not os.path.islink(destination):
        raise CacheError("cache staging would replace an existing file: " + destination)
    handle, temporary = tempfile.mkstemp(prefix=".cache-blob-", dir=os.path.dirname(destination))
    os.close(handle)
    try:
        written = released = 0
        with open(source, "rb") as src, open(temporary, "wb") as dst:
            while True:
                block = src.read(_CACHE_COPY_BLOCK)
                if not block:
                    break
                dst.write(block)
                written += len(block)
                if on_chunk:
                    on_chunk(len(block))
                if written - released >= _CACHE_RELEASE_BYTES:
                    _cache_release_written(dst, released, written - released)
                    released = written
            _cache_release_written(dst, released, written - released)
        if written != expected_size:
            raise CacheError("cached file copy size mismatch: " + os.path.basename(source))
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _cache_output_root(cache, path):
    path, source = os.path.realpath(path), os.path.realpath(cache["root"])
    try:
        common = os.path.commonpath((source, path))
        inside_source = common == source or common == path
    except ValueError:
        inside_source = False
    if inside_source:
        raise CacheError("writable staging must be outside the immutable cache")
    return path


def _cache_destination(root, relative):
    relative = _cache_relative(relative)
    parent, name = relative.rsplit("/", 1) if "/" in relative else (None, relative)
    directory = _cache_inside(root, parent) if parent else root
    return os.path.join(directory, name)


def _cache_link(source, destination, created):
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    if os.path.lexists(destination):
        if os.path.islink(destination) and os.path.realpath(destination) == os.path.realpath(source):
            return
        raise CacheError("cache staging would replace an existing file: " + destination)
    os.symlink(source, destination)
    created.append(destination)


def stage_cached_model(cache, writable_models, *, copy_blobs=False, on_progress=None):
    """Return the installed manifest path; large blobs are symlinked or streamed to local SSD."""
    model, entries, sources, manifest = _cache_model(cache)
    writable_models = _cache_output_root(cache, writable_models)
    created = []
    large_roles = [role for role in ("model", "projector") if role in entries]
    total = sum(entries[role]["size"] for role in large_roles)
    copied = 0

    def advance(chunk):
        nonlocal copied
        copied += chunk
        if on_progress and total > 0:
            on_progress(min(copied, total), total)

    try:
        for role in large_roles:
            target = _cache_destination(writable_models, "blobs/sha256-" + entries[role]["sha256"])
            if copy_blobs:
                _cache_copy_large(sources[role], target, entries[role]["size"], on_chunk=advance)
            else:
                _cache_link(sources[role], target, created)
        for small_role in ("config", "params"):
            if small_role in entries:
                _cache_copy_atomic(sources[small_role], _cache_destination(writable_models, "blobs/sha256-" + entries[small_role]["sha256"]))
        target = _cache_destination(writable_models, "manifests/registry.ollama.ai/library/" + model["name"] + "/latest")
        _cache_copy_atomic(manifest, target)
        return target
    except Exception:
        for path in reversed(created):
            os.unlink(path)
        raise


def install_cached_runtime(cache, writable_runtime, *, ollama_version=None, min_ollama_version=None, cloudflared_version=None):
    """Extract the cached runtime locally and return absolute {ollama, cloudflared} paths."""
    components, executable = validate_runtime_cache(cache, ollama_version=ollama_version, min_ollama_version=min_ollama_version, cloudflared_version=cloudflared_version)
    writable_runtime = _cache_output_root(cache, writable_runtime)
    os.makedirs(writable_runtime, exist_ok=True)
    staged = tempfile.mkdtemp(prefix="cached-runtime-", dir=os.path.abspath(writable_runtime))
    try:
        with tarfile.open(components["ollama"], "r:") as archive:
            if not hasattr(tarfile, "data_filter"):
                raise CacheError("safe cached-runtime extraction requires tarfile.data_filter")
            archive.extractall(staged, filter="data")
        ollama = _cache_inside(staged, executable)
        if not os.path.isfile(ollama):
            raise CacheError("cached Ollama executable missing")
        cloudflared = os.path.join(staged, "cloudflared")
        _cache_copy_atomic(components["cloudflared"], cloudflared)
        for path in (ollama, cloudflared):
            os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        return {"ollama": ollama, "cloudflared": cloudflared}
    except Exception:
        shutil.rmtree(staged)
        raise


def validate_image_cache(cache, *, repo=None, revision=None):
    """Validate images separately, so an unusable image cache cannot reject chat."""
    images = cache["manifest"].get("images")
    if not isinstance(images, dict) or not all(isinstance(images.get(k), str) and images[k] for k in ("repo", "revision")):
        raise CacheError("image cache identity missing")
    if (repo is not None and images["repo"] != repo) or (revision is not None and images["revision"] != revision):
        raise CacheError("image cache identity mismatch")
    files = images.get("files")
    if not isinstance(files, list) or not files:
        raise CacheError("image cache files missing")
    targets = set()
    for entry in files:
        _cache_file(cache, entry)
        source_path = _cache_relative(entry.get("source_path"))
        folder = entry.get("folder")
        if not isinstance(folder, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", folder):
            raise CacheError("invalid ComfyUI model folder")
        target = (folder, source_path.rsplit("/", 1)[-1])
        if target in targets:
            raise CacheError("duplicate image cache destination")
        targets.add(target)
    return images


def discover_image_cache(input_root="/content/drive/MyDrive/heretic-qwen-cache", *, repo=None, revision=None, max_depth=3):
    """Find a valid image cache (standalone images.json or bundled cache.json)."""
    for filename in ("images.json", "cache.json"):
        for directory, files in _walk_cache_dirs(input_root, max_depth):
            if filename not in files:
                continue
            try:
                cache = _load_cache_json(directory, filename)
                validate_image_cache(cache, repo=repo, revision=revision)
                return cache
            except (CacheError, OSError, ValueError, TypeError):
                continue
    return None


def stage_cached_images(cache, comfy_models, *, repo=None, revision=None, copy_files=False, on_progress=None):
    """Return {HuggingFace_source_path: local_path} for staged ComfyUI model files."""
    images = validate_image_cache(cache, repo=repo, revision=revision)
    comfy_models = _cache_output_root(cache, comfy_models)
    result, created = {}, []
    total = sum(entry["size"] for entry in images["files"])
    copied = 0

    def advance(chunk):
        nonlocal copied
        copied += chunk
        if on_progress and total > 0:
            on_progress(min(copied, total), total)

    try:
        for entry in images["files"]:
            source = _cache_file(cache, entry)
            target = _cache_destination(comfy_models, entry["folder"] + "/" + entry["source_path"].rsplit("/", 1)[-1])
            if copy_files:
                _cache_copy_large(source, target, entry["size"], on_chunk=advance)
            else:
                _cache_link(source, target, created)
            result[entry["source_path"]] = target
        return result
    except Exception:
        for path in reversed(created):
            os.unlink(path)
        raise

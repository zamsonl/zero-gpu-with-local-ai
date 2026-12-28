"""Offline Colab notebook, GPU auto-profile, Drive cache and cache-builder tests."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("colab_builder", ROOT / "tools/build-colab-notebook.py")
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
KEY = "fixture-private-relay-key-0123456789"


def namespace(extra_config=None):
    cfg = {"RELAY": "https://relay.example.invalid", "USE_DRIVE_CACHE": False, **(extra_config or {})}
    result = {"__name__": "colab_under_test", "COLAB_RUNTIME_SOURCE": builder.shared_runtime_source(), "COLAB_CONFIG": cfg}
    exec(compile((ROOT / "src/colab-server.py").read_text(encoding="utf-8"), "<adapter>", "exec"), result)
    return result


class ColabNotebookTests(unittest.TestCase):
    def setUp(self):
        self.adapter = namespace()
        self.runtime = self.adapter["configured_runtime"](KEY)

    def test_both_notebooks_match_builder_compile_and_have_no_outputs_or_credentials(self):
        for filename, factory in (
            ("heretic-qwen-colab.ipynb", builder.notebook),
            ("heretic-qwen-colab-cache.ipynb", builder.cache_builder_notebook),
        ):
            nb = json.loads((ROOT / "public/notebooks" / filename).read_text(encoding="utf-8"))
            self.assertEqual(nb, factory())
            for cell in nb["cells"]:
                if cell["cell_type"] == "code":
                    self.assertEqual(cell["outputs"], [])
                    self.assertIsNone(cell["execution_count"])
                    compile("".join(cell["source"]), f"<{filename}>", "exec")
            text = "".join("".join(c["source"]) for c in nb["cells"])
            self.assertNotIn(KEY, text)

        server_nb = json.loads((ROOT / "public/notebooks/heretic-qwen-colab.ipynb").read_text(encoding="utf-8"))
        source = "".join(server_nb["cells"][-1]["source"])
        self.assertIn('userdata.get("QWEN_RELAY_KEY")', source)
        self.assertIn("getpass.getpass(", source)
        self.assertIn("Google Drive", "".join(server_nb["cells"][0]["source"]))
        self.assertNotIn("kaggle", "".join(server_nb["cells"][0]["source"]).lower())

        cache_nb = json.loads((ROOT / "public/notebooks/heretic-qwen-colab-cache.ipynb").read_text(encoding="utf-8"))
        cache_src = "".join(cache_nb["cells"][-1]["source"])
        self.assertIn("build_cache(", cache_src)
        self.assertIn("Comfy-Org/Qwen-Image-2.1", cache_src)

    def test_auto_profile_picks_model_by_colab_gpu_vram(self):
        select = self.adapter["select_profile"]
        t4 = select([("Tesla T4", 15109)], requested="auto")
        self.assertEqual((t4["key"], t4["model_size"], t4["quant"], t4["contexts"][0], t4["batch_size"], t4["author"], t4["gpu_name"]), ("9b-q6", "9B", "Q6_K", 32768, 128, "HauhauCS", "T4 16GB"))

        l4 = select([("NVIDIA L4", 22700)], requested="auto")
        self.assertEqual((l4["key"], l4["model_size"], l4["quant"], l4["contexts"][0], l4["batch_size"], l4["author"], l4["gpu_name"]), ("muse-iq4", "30B", "IQ4_XS", 131072, 256, "AtomicChat", "L4 24GB"))
        self.assertEqual(l4["family"], "muse-glimmer")
        self.assertFalse(l4["gated"])
        self.assertTrue(l4["has_projector"])

        a100_40 = select([("NVIDIA A100-SXM4-40GB", 40500)], requested="auto")
        self.assertEqual((a100_40["key"], a100_40["model_size"], a100_40["quant"], a100_40["contexts"][0], a100_40["batch_size"], a100_40["author"], a100_40["gpu_name"]), ("muse-q6", "30B", "Q6_K", 262144, 256, "AtomicChat", "A100 40GB"))
        self.assertEqual(a100_40["family"], "muse-glimmer")
        self.assertFalse(a100_40["gated"])
        self.assertTrue(a100_40["has_projector"])
        self.assertFalse(a100_40["allow_host_engram"])

        a100_80 = select([("NVIDIA A100-SXM4-80GB", 81000)], requested="auto")
        self.assertEqual((a100_80["key"], a100_80["model_size"], a100_80["quant"], a100_80["contexts"][0], a100_80["batch_size"], a100_80["author"], a100_80["gpu_name"]), ("muse-q8", "30B", "Q8_0", 262144, 512, "AtomicChat", "A100 80GB"))
        self.assertTrue(a100_80["has_projector"])
        self.assertFalse(a100_80["gated"])

        g4_96 = select([("NVIDIA RTX PRO 6000 Blackwell Server Edition", 95000)], requested="auto")
        self.assertEqual((g4_96["key"], g4_96["model_size"], g4_96["quant"], g4_96["contexts"][0], g4_96["batch_size"], g4_96["author"], g4_96["gpu_name"]), ("muse-q8", "30B", "Q8_0", 262144, 512, "AtomicChat", "G4 (RTX PRO 6000 96GB)"))
        self.assertTrue(g4_96["has_projector"])
        self.assertFalse(g4_96["gated"])

        # Explicit HauhauCS Qwen4 and Muse RCO T4 profiles still resolve properly.
        h8 = select([("NVIDIA A100-SXM4-80GB", 81000)], requested="hauhau-q8")
        self.assertEqual((h8["key"], h8["quant"], h8["author"], h8["family"]), ("hauhau-q8", "Q8_K_P", "HauhauCS", "qwen4exp"))
        h5 = select([("NVIDIA A100-SXM4-40GB", 40500)], requested="hauhau-q5")
        self.assertEqual((h5["key"], h5["quant"], h5["author"], h5["family"]), ("hauhau-q5", "Q5_K_P", "HauhauCS", "qwen4exp"))
        rco = select([("Tesla T4", 15109)], requested="muse-rco")
        self.assertEqual((rco["key"], rco["quant"], rco["author"], rco["family"], rco["has_projector"]), ("muse-rco", "IQ3_S_RCO", "AtomicChat", "muse-glimmer", False))

        # Explicit Orcarouter profile still resolves as gated text-only Qwen4.
        orca = select([("NVIDIA A100-SXM4-40GB", 40500)], requested="orcarouter-31g")
        self.assertEqual((orca["key"], orca["quant"], orca["author"]), ("orcarouter-31g", "Mix-31G", "orcarouter"))
        self.assertTrue(orca["gated"])
        self.assertFalse(orca["has_projector"])
        self.assertTrue(orca["allow_host_engram"])

    def test_manual_profile_override_and_vram_preflight(self):
        select = self.adapter["select_profile"]
        iq3 = select([("Tesla T4", 15109)], requested="27b-iq3", max_context=16384)
        self.assertEqual((iq3["key"], iq3["quant"], iq3["contexts"]), ("27b-iq3", "IQ3_M", [16384, 8192]))

        with self.assertRaisesRegex(RuntimeError, "No GPU found"):
            select([], requested="auto")
        with patch.dict("os.environ", {"COLAB_TPU_ADDR": "grpc://10.0.0.2:8470"}):
            with self.assertRaisesRegex(RuntimeError, r"TPU.*G4, A100, L4, or T4"):
                select([], requested="auto")
        with self.assertRaisesRegex(RuntimeError, "cannot fit"):
            select([("Tesla T4", 15109)], requested="27b-q5")
        with self.assertRaisesRegex(RuntimeError, "cannot fit"):
            select([("Tesla T4", 15109)], requested="qwen4-q5")
        with self.assertRaisesRegex(ValueError, "Choose PROFILE"):
            select([("Tesla T4", 15109)], requested="unknown-profile")
        with self.assertRaisesRegex(ValueError, "Choose CONTEXT"):
            select([("Tesla T4", 15109)], requested="auto", max_context=12345)

    def test_registration_reports_colab_model_size_control_key_jobs_and_vision(self):
        selected = self.adapter["select_profile"]([("NVIDIA A100-SXM4-40GB", 40500)], requested="auto")
        runtime = self.adapter["configured_runtime"](KEY, selected)
        runtime.update({
            "relay": Mock(return_value={}),
            "report": Mock(),
            "log": Mock(),
            "PICTURES": Mock(),
            "requests_served": Mock(return_value=0),
            "MAX_RUNTIME_S": 0,
        })
        runtime["serve"](262144, True, "Q6_K", "https://fixture.trycloudflare.com")
        registration = runtime["relay"].call_args_list[0].args[2]
        self.assertEqual(registration["host"], "colab")
        self.assertEqual(registration["model_size"], "30B")
        self.assertEqual(registration["gpu_name"], "A100 40GB")
        self.assertEqual(registration["model_name"], "Muse Glimmer 1.5 30B Uncensored")
        self.assertEqual(registration["model_author"], "AtomicChat")
        self.assertEqual(registration["model_family"], "muse-glimmer")
        self.assertEqual(registration["quant"], "Q6_K")
        self.assertEqual(registration["profile_key"], "muse-q6")
        self.assertAlmostEqual(registration["gpu_vram_gib"], 39.6, delta=0.2)
        self.assertEqual(registration["num_ctx"], 262144)
        self.assertEqual(registration["num_batch"], 256)
        self.assertTrue(registration["vision"])
        self.assertTrue(registration["control"])
        self.assertTrue(registration["job_control"])
        self.assertEqual(len(registration["control_key"]), 64)
        self.assertEqual(registration["inference_transport"], "jobs-v1")
        runtime["PICTURES"].prepare.assert_called_once()
        runtime["PICTURES"].stop.assert_called_once()

    def test_profiles_match_cache_builder_and_switch_handler_noop_and_desired_profile(self):
        cache_ns = {"__name__": "cache_builder_test"}
        exec(compile((ROOT / "src/colab-cache-builder.py").read_text(encoding="utf-8"), "<cache-builder>", "exec"), cache_ns)
        for key in ("muse-q8", "muse-q6", "muse-q5", "muse-iq4", "muse-rco", "hauhau-q8", "hauhau-q6", "hauhau-q5", "hauhau-q4", "openuncensored-q8", "openuncensored-q6", "orcarouter-31g", "orcarouter-33g", "27b-q5", "27b-q4", "9b-q6"):
            self.assertIn(key, self.adapter["PROFILES"])
            self.assertIn(key, cache_ns["PROFILES"])
            srv = self.adapter["PROFILES"][key]
            bld = cache_ns["PROFILES"][key]
            self.assertEqual((srv["repo"], srv["revision"], srv["quant"]), (bld["repo"], bld["revision"], bld["quant"]))
            srv_files = [(name, sha, size) for name, sha, size in srv["files"]]
            bld_files = [(src, sha, size) for _role, src, _cached, size, sha in bld["files"]]
            self.assertEqual(srv_files, bld_files)

        machine = [("NVIDIA A100-SXM4-80GB", 81000)]
        selected = self.adapter["select_profile"](machine, requested="auto")
        runtime = self.adapter["configured_runtime"](KEY, selected)
        runtime.update({"relay": Mock(return_value={}), "log": Mock()})
        handler = self.adapter["make_switch_handler"](runtime, machine, runtime["_base_download"], runtime["_base_signed"], selected)
        # Switching to the already-active auto model is an immediate no-op.
        res = handler("auto", "https://fixture.trycloudflare.com", {"context": 262144, "vision": True, "quant": "Q8_0"})
        self.assertTrue(res["ok"])
        self.assertEqual(res["profile_key"], "muse-q8")
        self.assertEqual(runtime["relay"].call_args.args[1], "/_relay/model-status")
        self.assertEqual(runtime["relay"].call_args.args[2]["state"], "ready")
        # Verify Muse Glimmer 1.5 Ollama manifest config + params layer.
        with tempfile.TemporaryDirectory() as tmp:
            models = Path(tmp) / "ollama-models"
            (models / "blobs").mkdir(parents=True)
            m_sha, p_sha = "1" * 64, "2" * 64
            runtime["http"] = Mock(return_value={})
            runtime["install_manifest"](
                str(models),
                [("Muse-Glimmer-1.5-30B-Uncensored-Q8_0.gguf", m_sha, 100), ("mmproj.gguf", p_sha, 50)],
                "Q8_0",
            )
            manifest = json.loads((models / "manifests/registry.ollama.ai/library/qwen3.8-hauhau/latest").read_text("utf-8"))
            self.assertEqual(
                [l["mediaType"] for l in manifest["layers"]],
                ["application/vnd.ollama.image.model", "application/vnd.ollama.image.projector", "application/vnd.ollama.image.params"],
            )
            cfg_sha = manifest["config"]["digest"].split(":", 1)[1]
            cfg = json.loads((models / "blobs" / f"sha256-{cfg_sha}").read_text("utf-8"))
            self.assertEqual((cfg["model_family"], cfg["renderer"], cfg["parser"], cfg["requires"]), ("muse-glimmer", "glimmer-1.5", "glimmer", "0.40.25"))
            self.assertEqual(cfg["capabilities"], ["completion", "vision", "tools", "thinking"])
            params_sha = manifest["layers"][2]["digest"].split(":", 1)[1]
            params = json.loads((models / "blobs" / f"sha256-{params_sha}").read_text("utf-8"))
            self.assertEqual(params, {"temperature": 1, "top_k": 64, "top_p": 0.95})
        # Requesting a profile that does not fit returns ok=False and reports failed.
        t4_machine = [("Tesla T4", 15109)]
        t4_sel = self.adapter["select_profile"](t4_machine, requested="auto")
        t4_rt = self.adapter["configured_runtime"](KEY, t4_sel)
        t4_rt.update({"relay": Mock(return_value={}), "log": Mock()})
        t4_handler = self.adapter["make_switch_handler"](t4_rt, t4_machine, t4_rt["_base_download"], t4_rt["_base_signed"], t4_sel)
        bad = t4_handler("hauhau-q8", "https://fixture.trycloudflare.com", {"context": 32768, "vision": True, "quant": "Q6_K"})
        self.assertFalse(bad["ok"])
        self.assertEqual(t4_rt["relay"].call_args.args[2]["state"], "failed")

    def test_exact_gpu_fit_failure_never_falls_back_to_cpu_or_lower_quant(self):
        runtime = self.runtime
        runtime.update({"load": Mock(return_value=False), "report": Mock(), "log": Mock()})
        with self.assertRaisesRegex(RuntimeError, "no CPU fallback"):
            runtime["load_best"]()
        self.assertEqual([call.args[0] for call in runtime["load"].call_args_list], [32768, 24576, 16384, 8192])
        fallback = Mock()
        runtime.update({"pull_fallback": fallback})
        future = Mock()
        future.result.side_effect = OSError("unavailable")
        with self.assertRaises(RuntimeError):
            runtime["get_model"]("/unused", future)
        fallback.assert_not_called()

    def test_chat_and_images_switch_the_same_gpu_with_original_context_restored(self):
        runtime = self.runtime
        pictures = Mock()
        pictures.error = None
        pictures.ready = threading.Event()
        pictures.ready.set()
        runtime.update({"report_mode": Mock(), "unload_chat_model": Mock(), "load": Mock(return_value=True), "log": Mock()})
        self.assertTrue(runtime["switch_to_pictures"](pictures, "target", 32768))
        runtime["unload_chat_model"].assert_called_once()
        pictures.start.assert_called_once()
        runtime["switch_to_chat"](pictures, "target", 32768)
        pictures.stop.assert_called_once()
        runtime["load"].assert_called_once_with(32768)

    def test_finished_image_bytes_use_colab_key_in_header_not_url(self):
        runtime = self.runtime
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.read.return_value = b"{}"
        with patch.object(runtime["urllib"].request, "urlopen", return_value=response) as open_url:
            runtime["upload"]("/_relay/image-result?id=fixture", b"png-data", "image/png")
        request = open_url.call_args.args[0]
        self.assertEqual(request.get_header("X-relay-key"), KEY)
        self.assertIsNone(request.get_header("X-launch-token"))
        self.assertNotIn(KEY, request.full_url)
        self.assertEqual(request.data, b"png-data")

    def test_bad_key_stops_before_gpu_checks_and_finishes_logs(self):
        runtime = self.runtime
        reporter = Mock()
        reporter.secrets = ()
        runtime.update({
            "NotebookLogReporter": Mock(return_value=reporter),
            "report": Mock(),
            "log": Mock(),
            "relay": Mock(side_effect=HTTPError("https://fixture", 401, "unauthorized", {}, None)),
        })
        self.adapter.update({"relay_key": lambda: KEY, "configured_runtime": lambda key, profile=None: runtime, "preflight": Mock()})
        self.adapter["main"]()
        self.adapter["preflight"].assert_not_called()
        self.assertIn("rejected the key", runtime["report"].call_args.args[1])
        reporter.finish.assert_called_once_with("ERROR", wait=6)

    def test_modular_drive_cache_discovery_and_copy_staging(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            drive_cache = root / "heretic-qwen-cache"
            runtime_dir = drive_cache / "runtime"
            model_dir = drive_cache / "models" / "9b-q6"
            runtime_dir.mkdir(parents=True)
            model_dir.mkdir(parents=True)

            # Build minimal valid modular runtime.json + models/9b-q6/cache.json
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w:") as tf:
                info = tarfile.TarInfo("bin/ollama")
                info.size = 4
                tf.addfile(info, io.BytesIO(b"bin!"))
            tar_bytes = buf.getvalue()
            (runtime_dir / "ollama-linux-amd64.tar").write_bytes(tar_bytes)
            cf_bytes = b"cf-bin"
            (runtime_dir / "cloudflared").write_bytes(cf_bytes)
            (runtime_dir / "runtime.json").write_text(json.dumps({
                "schema": 1,
                "runtime": {
                    "platform": "linux-amd64",
                    "ollama": {"version": "0.40.11", "path": "ollama-linux-amd64.tar", "size": len(tar_bytes), "sha256": hashlib.sha256(tar_bytes).hexdigest(), "executable": "bin/ollama"},
                    "cloudflared": {"version": "2026.10.3", "path": "cloudflared", "size": len(cf_bytes), "sha256": hashlib.sha256(cf_bytes).hexdigest()},
                },
            }), encoding="utf-8")

            m_bytes, p_bytes, c_bytes = b"model-weights-9b", b"proj-9b", b'{"model_format":"gguf"}'
            m_sha, p_sha, c_sha = (hashlib.sha256(b).hexdigest() for b in (m_bytes, p_bytes, c_bytes))
            (model_dir / "chat-model.gguf").write_bytes(m_bytes)
            (model_dir / "chat-projector.gguf").write_bytes(p_bytes)
            (model_dir / "config.json").write_bytes(c_bytes)
            ollama_manifest = json.dumps({
                "schemaVersion": 2,
                "config": {"digest": "sha256:" + c_sha, "size": len(c_bytes)},
                "layers": [
                    {"mediaType": "application/vnd.ollama.image.model", "digest": "sha256:" + m_sha, "size": len(m_bytes)},
                    {"mediaType": "application/vnd.ollama.image.projector", "digest": "sha256:" + p_sha, "size": len(p_bytes)},
                ],
            }).encode()
            (model_dir / "manifest.json").write_bytes(ollama_manifest)
            (model_dir / "cache.json").write_text(json.dumps({
                "schema": 1,
                "cache_id": "colab-cache-v1-9b-q6-test",
                "model": {
                    "name": "qwen3.8-hauhau",
                    "repo": self.runtime["REPO"],
                    "revision": "0a41c68809d375475f954be12ba7c40efa56c2a9",
                    "quant": "Q6_K",
                    "manifest": "manifest.json",
                    "manifest_sha256": hashlib.sha256(ollama_manifest).hexdigest(),
                    "files": [
                        {"role": "model", "path": "chat-model.gguf", "size": len(m_bytes), "sha256": m_sha},
                        {"role": "projector", "path": "chat-projector.gguf", "size": len(p_bytes), "sha256": p_sha},
                        {"role": "config", "path": "config.json", "size": len(c_bytes), "sha256": c_sha},
                    ],
                },
            }), encoding="utf-8")

            found_rt = self.runtime["discover_runtime_cache"](str(drive_cache))
            self.assertIsNotNone(found_rt)
            extracted = self.runtime["install_cached_runtime"](found_rt, str(root / "rt-out"))
            self.assertTrue(Path(extracted["ollama"]).is_file())
            self.assertTrue(Path(extracted["cloudflared"]).is_file())

            found_model = self.runtime["discover_cache"](str(drive_cache), repo=self.runtime["REPO"], quant="Q6_K", model_name="qwen3.8-hauhau")
            self.assertIsNotNone(found_model)
            progress_calls = []
            dest = root / "local-models"
            manifest_path = self.runtime["stage_cached_model"](found_model, str(dest), copy_blobs=True, on_progress=lambda a, b: progress_calls.append((a, b)))
            self.assertTrue(Path(manifest_path).is_file())
            self.assertEqual((dest / "blobs" / f"sha256-{m_sha}").read_bytes(), m_bytes)
            self.assertEqual(progress_calls[-1], (len(m_bytes) + len(p_bytes), len(m_bytes) + len(p_bytes)))

    def test_qwen4_text_only_cache_native_manifest_and_engram_gpu_fit(self):
        selected = self.adapter["select_profile"]([("NVIDIA A100-SXM4-40GB", 40500)], requested="orcarouter-31g")
        runtime = self.adapter["configured_runtime"](KEY, selected)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1. Verify native Qwen4 Ollama manifest + params layer written without projector
            models = root / "ollama-models"
            (models / "blobs").mkdir(parents=True)
            model_bytes = b"qwen4-weights"
            model_sha = hashlib.sha256(model_bytes).hexdigest()
            runtime["http"] = Mock(return_value={})
            runtime["install_manifest"](str(models), [("Qwen4-35B-A3B-abliterated-Mix-31G.gguf", model_sha, len(model_bytes))], "Mix-31G")
            manifest = json.loads((models / "manifests/registry.ollama.ai/library/qwen3.8-hauhau/latest").read_text("utf-8"))
            layer_types = [l["mediaType"] for l in manifest["layers"]]
            self.assertEqual(layer_types, ["application/vnd.ollama.image.model", "application/vnd.ollama.image.params"])
            cfg_sha = manifest["config"]["digest"].split(":", 1)[1]
            cfg = json.loads((models / "blobs" / f"sha256-{cfg_sha}").read_text("utf-8"))
            self.assertEqual((cfg["model_family"], cfg["renderer"], cfg["parser"], cfg["requires"]), ("qwen4exp", "qwen4", "qwen4", "0.40.21"))

            # 2. Verify text-only Qwen4 cache (model + config + params, no projector) validates & stages cleanly
            cache_dir = root / "drive-cache" / "models" / "orcarouter-31g"
            cache_dir.mkdir(parents=True)
            (cache_dir / "chat-model.gguf").write_bytes(model_bytes)
            cfg_bytes = (models / "blobs" / f"sha256-{cfg_sha}").read_bytes()
            (cache_dir / "config.json").write_bytes(cfg_bytes)
            params_sha = manifest["layers"][1]["digest"].split(":", 1)[1]
            params_bytes = (models / "blobs" / f"sha256-{params_sha}").read_bytes()
            (cache_dir / "params.json").write_bytes(params_bytes)
            manifest_bytes = json.dumps(manifest).encode("utf-8")
            (cache_dir / "manifest.json").write_bytes(manifest_bytes)
            (cache_dir / "cache.json").write_text(json.dumps({
                "schema": 1,
                "cache_id": "colab-cache-v2-orcarouter-31g-test",
                "model": {
                    "name": "qwen3.8-hauhau",
                    "repo": selected["repo"],
                    "revision": selected["revision"],
                    "quant": "Mix-31G",
                    "manifest": "manifest.json",
                    "manifest_sha256": hashlib.sha256(manifest_bytes).hexdigest(),
                    "files": [
                        {"role": "model", "path": "chat-model.gguf", "size": len(model_bytes), "sha256": model_sha},
                        {"role": "config", "path": "config.json", "size": len(cfg_bytes), "sha256": cfg_sha},
                        {"role": "params", "path": "params.json", "size": len(params_bytes), "sha256": params_sha},
                    ],
                },
            }), encoding="utf-8")
            found = runtime["discover_cache"](str(root / "drive-cache"), repo=selected["repo"], quant="Mix-31G", model_name="qwen3.8-hauhau")
            self.assertIsNotNone(found)
            staged_models = root / "staged-models"
            staged_manifest = runtime["stage_cached_model"](found, str(staged_models), copy_blobs=True)
            self.assertTrue(Path(staged_manifest).is_file())
            self.assertEqual((staged_models / "blobs" / f"sha256-{params_sha}").read_bytes(), params_bytes)

            # 3. Verify ALLOW_HOST_ENGRAM accepts full transformer GPU offload even when Engram sits in Host RAM
            ollama_log = root / "ollama.log"
            ollama_log.write_text("", encoding="utf-8")
            runtime["OLLAMA_LOG"] = str(ollama_log)
            runtime["log"] = Mock()

            def fake_http_full(method, url, body=None, **kw):
                if url.endswith("/api/generate"):
                    with ollama_log.open("a", encoding="utf-8") as f:
                        f.write("llm_load_tensors: offloaded 41/41 layers to GPU\n")
                    return {}
                return {"models": [{"name": "qwen3.8-hauhau:latest", "size_vram": 26_000_000_000, "size": 41_000_000_000}]}

            runtime["http"] = fake_http_full
            self.assertTrue(runtime["load"](98304))

            # Partial transformer offload (e.g. 30/41) must still be rejected
            def fake_http_partial(method, url, body=None, **kw):
                if url.endswith("/api/generate"):
                    with ollama_log.open("a", encoding="utf-8") as f:
                        f.write("llm_load_tensors: offloaded 30/41 layers to GPU\n")
                    return {}
                return {"models": [{"name": "qwen3.8-hauhau:latest", "size_vram": 20_000_000_000, "size": 41_000_000_000}]}

            runtime["http"] = fake_http_partial
            self.assertFalse(runtime["load"](98304))

    def test_gated_orcarouter_uses_hf_token_only_for_huggingface_requests(self):
        selected = self.adapter["select_profile"]([("NVIDIA A100-SXM4-40GB", 40500)], requested="orcarouter-31g")
        runtime = self.adapter["configured_runtime"](KEY, selected, token="hf_fixture_secret_token")
        fake_sha = "a" * 64
        tree_resp = Mock()
        tree_resp.__enter__ = Mock(return_value=tree_resp)
        tree_resp.__exit__ = Mock(return_value=False)
        tree_resp.read.return_value = json.dumps([
            {"path": "Qwen4-35B-A3B-abliterated-Mix-31G.gguf", "lfs": {"oid": fake_sha, "size": 30881001728}},
        ]).encode("utf-8")
        redirect_resp = Mock()
        redirect_resp.__enter__ = Mock(return_value=redirect_resp)
        redirect_resp.__exit__ = Mock(return_value=False)
        redirect_resp.geturl.return_value = "https://cdn-lfs.hf.co/signed/model.gguf"

        with patch.object(self.adapter["urllib"].request, "urlopen", side_effect=[tree_resp, redirect_resp]) as open_url:
            files = runtime["model_files"]("Mix-31G")
            cdn = runtime["signed_url"]("Qwen4-35B-A3B-abliterated-Mix-31G.gguf")
        self.assertEqual(files, [("Qwen4-35B-A3B-abliterated-Mix-31G.gguf", fake_sha, 30881001728)])
        self.assertEqual(cdn, "https://cdn-lfs.hf.co/signed/model.gguf")
        for call in open_url.call_args_list:
            req = call.args[0]
            self.assertTrue(req.full_url.startswith("https://huggingface.co/"))
            self.assertEqual(req.get_header("Authorization"), "Bearer hf_fixture_secret_token")
            self.assertNotIn("Authorization", req.headers)
            self.assertEqual(req.unredirected_hdrs.get("Authorization"), "Bearer hf_fixture_secret_token")

    def test_shared_image_repository_and_workflow_match_runtime(self):
        runtime = self.runtime
        source = (ROOT / "src/colab-runtime.py").read_text(encoding="utf-8")
        cache_builder = {}
        exec(compile((ROOT / "src/colab-cache-builder.py").read_text(encoding="utf-8"), "<cache-builder>", "exec"), cache_builder)
        self.assertEqual(runtime["IMAGE_REPO"], "Comfy-Org/Qwen-Image-2.1")
        self.assertIn(runtime["IMAGE_REPO"], source)
        self.assertEqual(runtime["IMAGE_REPO"], cache_builder["IMAGE_REPO"])
        self.assertEqual(runtime["IMAGE_REVISION"], cache_builder["IMAGE_REVISION"])
        self.assertEqual(len(runtime["IMAGE_FILES"]), 4)
        self.assertEqual(runtime["image_files"](), cache_builder["IMAGE_FILES"])
        for _folder, name in runtime["IMAGE_FILES"]:
            self.assertTrue(name.endswith(".safetensors"), name)
        runtime_hf = self.adapter["configured_runtime"](KEY, token="hf_fixture_secret_token")
        redirect_resp = Mock()
        redirect_resp.__enter__ = Mock(return_value=redirect_resp)
        redirect_resp.__exit__ = Mock(return_value=False)
        redirect_resp.geturl.return_value = "https://cdn-lfs.hf.co/signed/image.safetensors"
        with patch.object(self.adapter["urllib"].request, "urlopen", return_value=redirect_resp) as open_url:
            cdn = runtime_hf["signed_url"](runtime_hf["IMAGE_FILES"][0][1], runtime_hf["IMAGE_REPO"])
        self.assertEqual(cdn, "https://cdn-lfs.hf.co/signed/image.safetensors")
        req = open_url.call_args.args[0]
        self.assertIn(f"/{runtime_hf['IMAGE_REVISION']}/", req.full_url)
        self.assertNotIn("Authorization", req.headers)
        self.assertNotIn("Authorization", req.unredirected_hdrs)
        self.assertIn("switch_to_pictures", runtime)
        self.assertIn("run_job", runtime)
        self.assertIn("sees_pictures", runtime)

    def test_stale_cached_ollama_binary_and_fatal_pretokenizer_error_fail_fast(self):
        # 1. Cached binary reporting 0.40.11 must be rejected when MIN_OLLAMA_VERSION=0.40.21, triggering normal install
        selected = self.adapter["select_profile"]([("NVIDIA A100-SXM4-80GB", 81000)], requested="auto")
        runtime = self.adapter["configured_runtime"](KEY, selected)
        with tempfile.TemporaryDirectory(prefix="qwen-ver-test-") as tmp:
            fake_bin = Path(tmp) / "ollama"
            fake_bin.write_bytes(b"bin")
            fake_cf = Path(tmp) / "cloudflared"
            fake_cf.write_bytes(b"cf")
            runtime.update({
                "install_cached_runtime": Mock(return_value={"ollama": str(fake_bin), "cloudflared": str(fake_cf)}),
                "sh": Mock(),
                "report": Mock(),
                "log": Mock(),
            })
            old_proc = Mock(stdout="ollama version is 0.40.11\n", stderr="")
            with patch.object(runtime["subprocess"], "run", return_value=old_proc), \
                 patch.object(runtime["shutil"], "which", return_value=None), \
                 patch.object(runtime["os"].path, "exists", return_value=True):
                runtime["install"]({"root": tmp, "manifest": {}}, runtime_root=tmp)
            commands = "\n".join(c.args[0] for c in runtime["sh"].call_args_list)
            self.assertIn("https://ollama.com/install.sh", commands)
            self.assertTrue(any("0.40.11" in str(c.args[0]) for c in runtime["log"].call_args_list))

        # 2. Fatal pre-tokenizer error stops immediately on first context instead of retrying 9 contexts
        runtime["load"] = Mock(side_effect=RuntimeError("Ollama model load failed (HTTP 500): unknown pre-tokenizer type: 'muse-glimmer'"))
        with self.assertRaisesRegex(RuntimeError, r"unknown pre-tokenizer.*0\.40\.25"):
            runtime["load_best"]()
        self.assertEqual(runtime["load"].call_count, 1)

    def test_cache_builder_range_download_and_muse_config(self):
        ns = {"__name__": "cache_builder_under_test"}
        exec(compile((ROOT / "src/colab-cache-builder.py").read_text(encoding="utf-8"), "<cache-builder>", "exec"), ns)
        payload = bytes((i * 7 + 3) % 256 for i in range(40))
        expected_sha = hashlib.sha256(payload).hexdigest()

        class _RangeResp:
            def __init__(self, data):
                self._buf = io.BytesIO(data)

            def read(self, n=-1):
                return self._buf.read(n)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_urlopen(req, timeout=180):
            rng = req.get_header("Range")
            self.assertTrue(rng and rng.startswith("bytes="))
            start_s, end_s = rng[len("bytes="):].split("-")
            start, end = int(start_s), int(end_s)
            return _RangeResp(payload[start : end + 1])

        ns["RANGE_CHUNK_BYTES"] = 16
        ns["_fresh_range_url"] = lambda u, s, auth_token="": u
        with tempfile.TemporaryDirectory(prefix="qwen-cb-range-") as tmp:
            dest = Path(tmp) / "cache" / "artifact.bin"
            scratch = Path(tmp) / "scratch"
            with patch.object(ns["urllib"].request, "urlopen", side_effect=fake_urlopen):
                out = ns["download_verified"]("https://example.invalid/artifact.bin", dest, len(payload), expected_sha, scratch)
            self.assertEqual(Path(out).read_bytes(), payload)

        with_vision = json.loads(
            ns["ollama_config_bytes"]("AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF", "Q6_K", "a" * 64, "b" * 64, family="muse-glimmer")
        )
        self.assertEqual(with_vision["model_family"], "muse-glimmer")
        self.assertEqual(with_vision["renderer"], "glimmer-1.5")
        self.assertEqual(with_vision["parser"], "glimmer")
        self.assertEqual(with_vision["requires"], ns["OLLAMA_VERSION"])
        self.assertIn("vision", with_vision["capabilities"])

        text_only = json.loads(
            ns["ollama_config_bytes"]("AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF", "IQ3_S_RCO", "a" * 64, None, family="muse-glimmer")
        )
        self.assertNotIn("vision", text_only["capabilities"])

    def test_cancel_event_stops_boot_progress_and_download_cleanup(self):
        runtime = self.runtime
        runtime["report"] = Mock()
        runtime["log"] = Mock()
        runtime["signed_url"] = Mock(return_value="https://example.invalid/model.gguf")
        runtime["CANCEL"].set()
        runtime["boot_progress"](10, 100)
        runtime["report"].assert_not_called()

        with tempfile.TemporaryDirectory(prefix="qwen-cancel-dl-") as tmp:
            dest = Path(tmp) / "model.gguf"
            partial = Path(str(dest) + "-partial")
            with self.assertRaises(InterruptedError):
                runtime["download"](
                    [("model.gguf", "abc", 1024)],
                    lambda _name, _sha: str(dest),
                    on_progress=runtime["boot_progress"],
                    workers=2,
                )
            self.assertFalse(partial.exists())
            self.assertFalse(dest.exists())
            runtime["report"].assert_not_called()

    def test_pictures_prepare_retries_after_failure_and_clear_blobs_keeps_shared_shas(self):
        runtime = self.runtime
        with tempfile.TemporaryDirectory(prefix="qwen-pic-retry-") as tmp:
            pics = runtime["Pictures"](tmp)
            calls = [0]

            def flaky():
                calls[0] += 1
                if calls[0] == 1:
                    pics.error = "temporary network glitch"
                pics.ready.set()

            pics._prepare = flaky
            pics.prepare()
            pics.ready.wait(timeout=2)
            self.assertEqual(calls[0], 1)
            self.assertEqual(pics.error, "temporary network glitch")
            pics.prepare()
            pics.ready.wait(timeout=2)
            self.assertEqual(calls[0], 2)
            self.assertIsNone(pics.error)
            pics.prepare()
            pics.ready.wait(timeout=2)
            self.assertEqual(calls[0], 2)

            blobs = Path(tmp) / "blobs"
            blobs.mkdir()
            kept = blobs / "sha256-keep123"
            stale = blobs / "sha256-stale456"
            kept.write_bytes(b"proj")
            stale.write_bytes(b"old")
            self.adapter["_clear_local_model_blobs"](tmp, keep_shas=("keep123",))
            self.assertTrue(kept.exists())
            self.assertFalse(stale.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)

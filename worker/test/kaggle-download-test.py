"""The notebook's parallel model download (download() in src/kaggle-server.py) writes the file
exactly, and releases what it writes from memory as it goes: on Kaggle the written data otherwise
stays in the session's memory and a 20 GB model got the session killed (exit code 137, 2026-12-02).
A local HTTP server stands in for Hugging Face; RELEASE_BYTES and CHUNK_BYTES are shrunk."""
import ast
import hashlib
import http.server
import os
import pathlib
import tempfile
import threading
import unittest

SOURCE = (pathlib.Path(__file__).resolve().parents[1] / "src" / "kaggle-server.py").read_text(encoding="utf-8")
TREE = ast.parse(SOURCE.replace("__LAUNCH_TOKEN__", "'x'"))
NAMES = {"download", "release_written"}
NODES = [n for n in TREE.body if isinstance(n, ast.FunctionDef) and n.name in NAMES]
DATA = os.urandom(5 * 1024 * 1024 + 12345)


class Files(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        start, end = map(int, self.headers["Range"].split("=")[1].split("-"))
        part = DATA[start:end + 1]
        self.send_response(206)
        self.send_header("Content-Length", str(len(part)))
        self.end_headers()
        self.wfile.write(part)


class DownloadReleaseTest(unittest.TestCase):
    def test_file_is_exact_and_every_byte_is_released_once(self):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Files)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        released = []
        lock = threading.Lock()
        import time
        import urllib.error
        import urllib.request
        ns = {"os": os, "threading": threading, "time": time, "urllib": urllib, "REPO": "owner/repo", "USER_AGENT": "test",
              "DOWNLOAD_WORKERS": 4, "CHUNK_BYTES": 1024 * 1024, "RELEASE_BYTES": 256 * 1024,
              "log": lambda message: None, "boot_progress": lambda *a: None,
              "signed_url": lambda name, repo=None: "http://127.0.0.1:%d/file" % server.server_address[1]}
        exec(compile(ast.Module(body=NODES, type_ignores=[]), "download", "exec"), ns)
        real = ns["release_written"]

        def spy(f, offset, length):
            if length > 0:
                with lock:
                    released.append((offset, length))
            real(f, offset, length)

        ns["release_written"] = spy
        try:
            with tempfile.TemporaryDirectory() as folder:
                dest = os.path.join(folder, "model.gguf")
                ns["download"]([("model.gguf", "sha", len(DATA))], lambda name, sha: dest, on_progress=lambda *a: None)
                with open(dest, "rb") as f:
                    self.assertEqual(hashlib.sha256(f.read()).hexdigest(), hashlib.sha256(DATA).hexdigest())
        finally:
            server.shutdown()
            server.server_close()
        # Every byte released exactly once, in pieces no bigger than a chunk.
        covered = sorted(released)
        position = 0
        for offset, length in covered:
            self.assertEqual(offset, position)
            position += length
        self.assertEqual(position, len(DATA))
        self.assertGreater(len(released), len(DATA) // (1024 * 1024))


class ModelsDirTest(unittest.TestCase):
    """The model and Ollama go on a real disk, not a RAM disk that counts against the session's memory."""

    def pick(self, kinds, free):
        import types
        nodes = [n for n in TREE.body if (isinstance(n, ast.FunctionDef) and n.name == "models_dir")
                 or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) == "RAM_FILESYSTEMS" for t in n.targets))]
        logs = []
        fake_os = types.SimpleNamespace(path=types.SimpleNamespace(isdir=lambda d: d in kinds, join=os.path.join), makedirs=lambda *a, **k: None)
        fake_shutil = types.SimpleNamespace(disk_usage=lambda d: types.SimpleNamespace(free=free[d], total=free[d]))
        ns = {"os": fake_os, "shutil": fake_shutil, "filesystem_type": lambda d: kinds[d], "log": logs.append}
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "models_dir", "exec"), ns)
        path, room = ns["models_dir"]()
        return path, room, logs

    def test_a_ram_disk_is_skipped_when_a_real_disk_exists(self):
        path, room, logs = self.pick({"/tmp": "tmpfs", "/root": "overlay"}, {"/tmp": 900e9, "/root": 60e9})
        self.assertTrue(path.startswith("/root"), path)
        self.assertEqual(room, 60e9)
        self.assertTrue(any("/tmp: tmpfs" in line for line in logs), logs)

    def test_the_largest_real_disk_wins_and_a_ram_disk_is_the_last_resort(self):
        self.assertTrue(self.pick({"/tmp": "ext4", "/root": "overlay"}, {"/tmp": 2000e9, "/root": 60e9})[0].startswith("/tmp"))
        self.assertTrue(self.pick({"/tmp": "tmpfs"}, {"/tmp": 30e9})[0].startswith("/tmp"))


if __name__ == "__main__":
    unittest.main()

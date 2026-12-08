"""Regenerate Advanced Setup Colab notebooks with blank relay configuration and empty outputs."""
from pathlib import Path
import shutil
import subprocess
import sys

DEST = Path(__file__).resolve().parents[1]
subprocess.run([sys.executable, str(DEST / "worker/tools/build-colab-notebook.py"), "--public"], check=True)
(DEST / "notebooks/advanced").mkdir(parents=True, exist_ok=True)
shutil.copyfile(DEST / "worker/public/notebooks/heretic-qwen-colab.ipynb", DEST / "notebooks/advanced/colab.ipynb")
shutil.copyfile(DEST / "worker/public/notebooks/heretic-qwen-colab-cache.ipynb", DEST / "notebooks/advanced/colab-cache.ipynb")

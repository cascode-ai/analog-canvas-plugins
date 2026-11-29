"""Exercise the archive's offline install in a fresh environment before running tests."""
import os
import subprocess
import sys
import tempfile
import venv
from pathlib import Path

with tempfile.TemporaryDirectory() as directory:
    venv.EnvBuilder(with_pip=True).create(directory)
    python = Path(directory) / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    subprocess.run([python, "-m", "pip", "--isolated", "install", "--no-index",
                    "--find-links", "wheelhouse", "virtuoso-bridge==1.0.0"], check=True)
    subprocess.run([python, "-m", "unittest", "discover", "-s", "tests", "-v"], check=True)

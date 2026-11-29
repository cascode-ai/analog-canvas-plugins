"""Build the pinned Bridge wheel and collect wheels for offline installation."""
import os
import subprocess
import sys
from pathlib import Path

BRIDGE = "git+https://github.com/Arcadia-1/virtuoso-bridge-lite.git@378f0b640451d82bf6bccf8ece687aa27b1dcafe"
WHEELS = Path("wheelhouse")
# Native wheels vary by Python ABI. Pure Python dependencies are shared.
NATIVE = ["pydantic-core==2.33.2", "PyYAML==6.0.2"]
PURE = [
    "annotated-types==0.7.0", "beautifulsoup4==4.13.4", "eval-type-backport==0.2.2",
    "markdownify==1.1.0", "pydantic==2.11.9", "python-dotenv==1.1.1",
    "six==1.17.0", "soupsieve==2.7", "typing-extensions==4.14.1", "typing-inspection==0.4.1",
]


def pip(*args):
    subprocess.run([sys.executable, "-m", "pip", *args], check=True)


if __name__ == "__main__":
    WHEELS.mkdir(exist_ok=True)
    # A previous build may have used a different dependency or Bridge pin.
    for wheel in WHEELS.glob("*.whl"):
        wheel.unlink()
    os.environ.setdefault("SOURCE_DATE_EPOCH", "315532800")
    pip("wheel", "--no-deps", "--wheel-dir", str(WHEELS), BRIDGE)
    download = ["download", "--only-binary=:all:", "--no-deps", "--dest", str(WHEELS)]
    pip(*download, *PURE)
    for minor in range(9, 14):
        pip(*download, "--platform", "manylinux2014_x86_64", "--implementation", "cp",
            "--python-version", f"3.{minor}", "--abi", f"cp3{minor}", *NATIVE)
    # Test the same offline installation on the developer's build platform.
    if sys.platform != "linux":
        pip(*download, *NATIVE)

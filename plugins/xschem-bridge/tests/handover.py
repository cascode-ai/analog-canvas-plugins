"""Offline MCP upgrade and restore. Use two intact, separately acquired release sets."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from native import bridge, load, replay

PINS = {
    "0.17.164": "70169dab0ee9b35ab3a7a6e1da7eeec3ac27d8c54151400ec35e307a6070010f",
    "0.17.167": "032424474cdde4186335e67c63082c3893a11de11b34b2bb4536eaf1802045af",
}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def select(base, dest, version):
    sums = base / "SHA256SUMS.txt"
    if sha(sums) != PINS[version]:
        raise ValueError("Release checksum manifest mismatch")
    entries = {name: digest for digest, name in (row.split() for row in sums.read_text().splitlines())}
    archive = base / f"analog-canvas-mcp-server-{version}.tgz"
    bundle = base / f"analog-canvas-headless-{version}.mjs"
    for file in (archive, bundle, base / "interfaces.json"):
        if sha(file) != entries[file.name]:
            raise ValueError(f"Wrong asset {file.name}")
    dest.mkdir()
    subprocess.run(["tar", "-xmzf", archive, "-C", dest], check=True)
    os.environ.update(CANVAS_MCP=str(dest / "package/bin/analog-canvas-mcp.mjs"),
                      ANALOG_CANVAS_HEADLESS=str(bundle))
    return load(base / "interfaces.json")["interfaces"]


def main(old, newer, out):
    start = time.monotonic()
    out.mkdir()
    records = {}
    for label, base, version in [("baseline", old, "0.17.164"), ("upgrade", newer, "0.17.167"),
                                 ("restore", old, "0.17.164")]:
        phase = out / label
        phase.mkdir()
        interfaces = select(base, phase / "runtime", version)
        entry = replay(phase, "lowpass")
        records[label] = dict(interfaces=interfaces, **entry)
        project = phase / "lowpass/source/project.icproj.json"
        if label == "baseline":
            original, digest = project, sha(project)
        elif label == "upgrade":
            upgraded = project
            bridge("export", original, "--bench", phase / "legacy")
            bridge("compare", phase / "legacy/canvas.spi", phase / "lowpass/source/canvas.spi")
        else:
            bridge("export", upgraded, "--bench", phase / "returned")
            bridge("compare", phase / "returned/canvas.spi", phase / "lowpass/source/canvas.spi")
            bridge("export", original, "--bench", phase / "recovered")
            bridge("compare", phase / "recovered/canvas.spi", phase / "lowpass/source/canvas.spi")
        print(label, version, entry["gainDb"], flush=True)
    if sha(original) != digest or len({row["canvasSHA256"] for row in records.values() if isinstance(row, dict)}) != 1:
        raise RuntimeError("Original or output changed")
    records.update(elapsedSeconds=time.monotonic()-start, originalSHA256=digest,
                   outputBytes=sum(f.stat().st_size for f in out.rglob("*") if f.is_file()))
    (out / "handover.json").write_text(json.dumps(records, indent=2) + "\n")


if __name__ == "__main__":
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))

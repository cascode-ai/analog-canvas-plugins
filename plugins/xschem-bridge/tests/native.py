"""Replay only the reviewed examples and the bridge's output in a fresh directory."""
from pathlib import Path
import hashlib
import json
import math
import os
import re
import resource
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
EX = ROOT / "examples"


def run(cwd, *args, fail=False):
    proc = subprocess.run(args, cwd=cwd, text=True, capture_output=True, timeout=180)
    log = proc.stdout + proc.stderr
    if bool(proc.returncode) != fail or (not fail and re.search(r"error:|unable to open|not found", log, re.I)):
        raise RuntimeError(f"{args} returned {proc.returncode}\n{log}")
    return log


def bridge(*args, fail=False):
    return run(ROOT, "node", "bridge.mjs", *args, fail=fail)


def native(directory, top, out):
    rc = ["--rcfile", os.environ["XSCHEM_RC"]] if os.getenv("XSCHEM_RC") else []
    log = run(directory, "xschem", *rc, "-n", "-x", "-q", "-s", "-o", out, top + ".sch")
    (out / "xschem.log").write_text(log)
    return out / (top + ".spice")


def circuit(path):
    body = path.read_text().replace("**.subckt", ".subckt").replace("**.ends", ".ends")
    return "\n".join(line for line in body.splitlines() if not line.startswith("*") and line != ".end")


def gain(path, folder):
    deck = "AC check\n" + circuit(path) + """
V1 src 0 AC 1
XDUT src out 0 lowpass
.control
ac dec 10 1 1e6
let magdb = db(v(out))
meas ac gain find magdb at=1000
quit
.endc
.end
"""
    file = folder / "measure.cir"
    file.write_text(deck)
    log = run(folder, "ngspice", "-n", "-b", file)
    (folder / "measure.log").write_text(log)
    value = float(re.search(r"gain\s*=\s*(\S+)", log).group(1))
    expected = -10 * math.log10(1 + (2 * math.pi * 1000 * 10000 * 1e-8)**2)
    if not -2 <= value <= -1 or abs(value - expected) > 0.001:
        raise ValueError(f"gain {value} outside Spec or analytic reference")
    return value


def load(path):
    return json.loads(path.read_text())


def replay(out, top):
    root = out / top
    root.mkdir()
    first = native(EX, top, root)
    bridge("compare", EX / (top+".spice"), first)
    src = root / "source"
    dst = root / "return"
    back = root / "reopened"
    bench = top == "lowpass"
    bridge("import", EX / (top+".sch"), first, *([EX / "bench.json"] if bench else []), src)
    bridge("export", src / "project.icproj.json", *(["--bench"] if bench else []), dst)
    second = native(dst, top, dst)
    bridge("compare", first, second)
    bridge("import", dst / (top+".sch"), second, *([dst / "bench.json"] if bench else []), back)
    bridge("compare", first, back / "canvas.spi")
    source = load(src / "report.json")
    report = {"mcp": source["mcp"], "projectVersion": source["projectVersion"],
              "initial": source["geometry"], "export": load(dst / "report.json")["geometry"],
              "return": load(back / "report.json")["geometry"],
              "diagnostics": [v["verify"]["total"] for d in (src, dst, back)
                              for v in load(d / "report.json")["checks"]],
              "canvasSHA256": hashlib.sha256((back / "canvas.spi").read_bytes()).hexdigest()}
    if bench:
        if load(EX / "bench.json") != load(dst / "bench.json"):
            raise ValueError("Testbench changed")
        report["gainDb"] = [gain(path, folder) for path, folder in
                            [(first, root), (src / "canvas.spi", src), (second, dst), (back / "canvas.spi", back)]]
    return report


if __name__ == "__main__":
    started = time.monotonic()
    target = Path(sys.argv[1]).resolve()
    target.mkdir()
    summary = {}
    for cell in sys.argv[2:] or ["amp", "wrapper", "five", "lowpass"]:
        if cell not in ("amp", "wrapper", "five", "lowpass"):
            raise ValueError(cell)
        summary[cell] = replay(target, cell)
        print(cell, summary[cell], flush=True)
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    summary["resources"] = {"elapsedSeconds": time.monotonic()-started, "maxChildKiB": usage.ru_maxrss,
                            "childCpuSeconds": usage.ru_utime+usage.ru_stime,
                            "bytes": sum(f.stat().st_size for f in target.rglob("*") if f.is_file())}
    (target / "native.json").write_text(json.dumps(summary, indent=2) + "\n")

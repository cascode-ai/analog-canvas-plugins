"""Backend-independent serial orchestration and CLI wiring.

Target sessions belong to adapters. There are no SSH commands, PDK rules or
schematic edits here. Unknown native outcomes are recorded, never auto-retried.
"""
import argparse
import datetime
import json
from pathlib import Path

from common import read_json, write_json, select_cells
from virtuoso import Virtuoso


def import_one(backend, source, emit):
    """Same single-circuit operation for CLI and batch; never selects or retries."""
    cell = source["cellName"]
    emit("cell-start", cell)
    result = backend.import_one(source)
    emit("cell-saved", cell, result=result)
    verification = backend.verify_one(source, result)
    emit("cell-readback", cell, verification=verification)
    if verification.get("passed") is not True:
        raise ValueError("Saved circuit verification failed: " + cell)
    emit("cell-complete", cell)
    return result, verification


def run_batch(sources, backend, output):
    sources = list(sources)
    select_cells({"circuits": sources})
    root = Path(output).resolve()
    root.mkdir(parents=True, exist_ok=True)
    previous = [name for name in (
        "execution-status.json", "import-journal.jsonl", "import-result.json",
        "aether_hes_import_result.json", "aether_hes_readback.json",
        "aether_hes_geometry_audit.json",
    ) if (root / name).exists()]
    if previous:
        raise FileExistsError("Existing execution evidence must be preserved: " + ", ".join(previous))
    # A failed or interrupted attempt must be inspected, not silently overwritten.
    with (root / "import-attempt.json").open("x", encoding="utf-8") as handle:
        json.dump({"backend": backend.name, "cells": [s["cellName"] for s in sources]}, handle)
    state = {"backend": backend.name, "phase": "preflight", "passed": False,
             "expectedCircuitCount": len(sources), "saved": [], "verified": [],
             "failures": [], "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
    write_json(root / "execution-status.json", state)

    def emit(phase, cell=None, **details):
        state.update(phase=phase, cellName=cell)
        if phase == "cell-saved":
            state["saved"].append(details["result"])
        if phase == "cell-readback":
            state["verified"].append({"cellName": cell, **details["verification"]})
        with (root / "import-journal.jsonl").open("a", encoding="utf-8") as handle:
            handle.write(json.dumps({"phase": phase, "cellName": cell, **details}) + "\n")
            handle.flush()
        write_json(root / "execution-status.json", state)

    backend.emit = emit
    try:
        for source in sources:
            emit("preflight", source["cellName"])
            backend.preflight(source)
        emit("opening-target")
        backend.open()
        for source in sources:
            import_one(backend, source, emit)
        state.update(phase="complete", passed=True, cellName=None)
    except BaseException as error:
        state["failures"].append({"cellName": state.get("cellName"),
                                  "phase": state["phase"], "error": str(error)})
        state.update(phase="failed", passed=False)
        raise
    finally:
        state["finishedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        write_json(root / "execution-status.json", state)
        write_json(root / "import-result.json", state)
    return state


def main(argv=None, *, single=False):
    parser = argparse.ArgumentParser(description="Import one circuit" if single else "Import circuits serially")
    parser.add_argument("--backend", choices=["virtuoso"], help=argparse.SUPPRESS)
    parser.add_argument("--input", type=Path, required=True, help="Prepared target manifest JSON")
    parser.add_argument("--output", type=Path, required=True, help="Bundle or result directory with no previous import attempt")
    parser.add_argument("--cell", action="append", help="Exact cell name; repeat only for batch")
    parser.add_argument("--process-map", required=True, type=Path, help="Virtuoso Bridge process map")
    parser.add_argument("--process", required=True, help="One explicit process from the process map")
    parser.add_argument("--env", required=True, type=Path, help="Explicit Virtuoso Bridge connection environment")
    parser.add_argument("--profile", help="Virtuoso Bridge server/session profile")
    args = parser.parse_args(argv)
    spec = read_json(args.input)
    backend = Virtuoso(spec, read_json(args.process_map), args.process,
                       env_file=args.env, profile=args.profile)
    sources = select_cells(backend.manifest, args.cell, single=single)
    backend.schedule(sources)
    result = run_batch(sources, backend, args.output)
    print(json.dumps({"passed": result["passed"], "circuits": len(result["verified"]),
                      "output": str(args.output)}, indent=2))

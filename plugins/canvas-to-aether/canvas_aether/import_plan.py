"""Save selected Cells once, then reopen each schematic for database readback."""

import argparse
import json
import os
from pathlib import Path

from .native import Aether
from .prepare import identifier, read_json


def selected_cells(plan, selected):
    if plan.get("schema") != "canvas-to-aether-plan-v1":
        raise ValueError("Expected a canvas-to-aether-plan-v1 file from prepare.py")
    cells = plan["circuits"]
    names = [identifier(cell["cellName"]) for cell in cells]
    if not cells or len(set(names)) != len(cells):
        raise ValueError("Expected unique, nonempty plan Cells")
    if len(set(selected)) != len(selected) or set(selected) - set(names):
        raise ValueError("Duplicate or unknown --cell selection")
    return [cell for cell in cells if not selected or cell["cellName"] in selected]


def execute(plan, selected, parent, output, api):
    cells = selected_cells(plan, selected)
    backend = Aether(api, plan["targetLibrary"], parent, plan["technology"])
    for cell in cells:
        backend.preflight(cell)

    # Keep evidence and reservations across interruptions, including a failed save.
    output = Path(output)
    output.mkdir(parents=True, exist_ok=False)
    reservation = backend.library_parent / (".canvas-aether-" + backend.library + ".lock")
    with reservation.open("x", encoding="utf-8") as lock:
        lock.write(str(output.resolve()) + "\n")
    with (output / "journal.jsonl").open("x", encoding="utf-8") as journal:
        def record(phase, cell=None, **details):
            journal.write(json.dumps({"phase": phase, "cell": cell, **details}) + "\n")
            journal.flush()
            os.fsync(journal.fileno())

        backend.emit = record
        name = None
        try:
            record("open-library", library=backend.library, technology=backend.technology,
                   cells=[cell["cellName"] for cell in cells])
            backend.open()
            for cell in cells:
                name = cell["cellName"]
                record("start", name)
                result = backend.import_one(cell)
                record("saved", name, result=result)
                checked = backend.verify_one(cell, result)
                record("readback", name, verification=checked)
                if checked.get("passed") is not True:
                    raise ValueError(f"Saved schematic failed readback: {name}")
            record("complete")
        except BaseException as error:
            record("failed", name, error=str(error))
            raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--cell", action="append", default=[], help="Exact target Cell (default: all)")
    parser.add_argument("--library-parent", required=True, type=Path, help="Absolute existing library parent")
    parser.add_argument("--results", required=True, type=Path, help="New evidence directory")
    args = parser.parse_args(argv)
    try:
        import pyAether
    except ImportError as error:
        parser.exit(1, f"Start this command in the licensed PyAether environment: {error}\n")
    execute(read_json(args.plan), args.cell, args.library_parent, args.results, pyAether)

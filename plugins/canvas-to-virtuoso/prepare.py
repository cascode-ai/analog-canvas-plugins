"""Prepare a Virtuoso Bridge schematic from Canvas eda-source exports offline."""
import argparse
from collections import Counter
from pathlib import Path

from common import read_json, write_json
from virtuoso import SOURCE_SCHEMA, bridge_api, plan_circuit, prepare_manifest, unmapped_devices


def combine(parser, paths):
    """Canvas exports one Cell per file; a batch manifest holds every selected Cell."""
    circuits = []
    for path in paths:
        source = read_json(path)
        if source.get("schema") != SOURCE_SCHEMA or not isinstance(source.get("circuits"), list):
            parser.error(f"{path}: expected a Canvas {SOURCE_SCHEMA} file")
        circuits.extend(source["circuits"])
    duplicates = sorted(name for name, count in Counter(
        circuit.get("cellName") for circuit in circuits).items() if count > 1)
    if duplicates:
        parser.error("Cells appear in more than one input: " + ", ".join(map(str, duplicates)))
    return {"schema": SOURCE_SCHEMA, "circuits": circuits}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, action="append",
                        help="Canvas eda-source v2 JSON; repeat for several Cells")
    parser.add_argument("--process-map", required=True, type=Path)
    parser.add_argument("--process", required=True)
    parser.add_argument("--output", required=True, type=Path, help="New bundle directory")
    args = parser.parse_args()

    manifest = prepare_manifest(combine(parser, args.input))
    mapping = bridge_api().load_process_map(args.process_map)
    if args.process not in mapping["processes"]:
        parser.error(f"Unknown process: {args.process}")
    # Name every unmapped device of every Cell, so one pass completes the map.
    unmapped = [problem for problem in (unmapped_devices(circuit, mapping, args.process)
                                        for circuit in manifest["circuits"]) if problem]
    if unmapped:
        parser.error("; ".join(unmapped))

    rows = []
    for circuit in manifest["circuits"]:
        prepared, layout = plan_circuit(circuit, mapping, args.process)
        rows.append({"cellName": circuit["cellName"], "devices": len(prepared["instances"]),
                     "geometryAudit": layout["geometryAudit"]})

    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "schematic.json", manifest)
    write_json(args.output / "preflight.json", {"backend": "virtuoso", "passed": True,
               "nativeImportPerformed": False, "circuits": rows})


if __name__ == "__main__":
    main()

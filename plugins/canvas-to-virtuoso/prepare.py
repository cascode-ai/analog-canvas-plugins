"""Prepare a Virtuoso Bridge schematic from a Canvas eda-source export offline."""
import argparse
from pathlib import Path

from common import read_json, write_json
from virtuoso import bridge_api, plan_circuit, prepare_manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path, help="Canvas eda-source v1 JSON")
    parser.add_argument("--process-map", required=True, type=Path)
    parser.add_argument("--process", required=True)
    parser.add_argument("--output", required=True, type=Path, help="New bundle directory")
    args = parser.parse_args()

    manifest = prepare_manifest(read_json(args.input))
    mapping = bridge_api().load_process_map(args.process_map)
    if args.process not in mapping["processes"]:
        parser.error(f"Unknown process: {args.process}")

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

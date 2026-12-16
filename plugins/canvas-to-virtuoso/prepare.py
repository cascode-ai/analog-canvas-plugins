"""Prepare a Virtuoso Bridge schematic from a Canvas Project offline."""
import argparse
from pathlib import Path

from bridge_v3 import BRIDGE_SCHEMA_V2
from common import write_json
from project_source import load_project
from virtuoso import (attach_project_properties, bridge_api, child_symbols,
                      device_key, plan_circuit, prepare_v3_manifest, process_devices,
                      project_process_map, unmapped_devices)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, required=True, help="Canvas .icproj.json file")
    parser.add_argument("--canvas-mcp", type=Path, required=True)
    parser.add_argument("--process-map", required=True, type=Path)
    parser.add_argument("--process", required=True)
    parser.add_argument("--output", required=True, type=Path, help="New bundle directory")
    args = parser.parse_args(argv)

    if not args.project.name.endswith(".icproj.json"):
        parser.error("Expected a .icproj.json Project")
    try:
        mapping = bridge_api().load_process_map(args.process_map)
        cells, bindings, originals = load_project(args.project, args.canvas_mcp.resolve())
        manifest = prepare_v3_manifest(cells, bindings)
        write_bundle(manifest, mapping, args.process, args.output, originals)
    except (OSError, ValueError) as error:
        parser.error(str(error))


def write_bundle(manifest, mapping, process, output, originals):
    if process not in mapping["processes"]:
        raise ValueError(f"Unknown process: {process}")
    # Name every unmapped device of every Cell, so one pass completes the map.
    unmapped = [problem for problem in (unmapped_devices(circuit, mapping, process)
                                        for circuit in manifest["circuits"]) if problem]
    if unmapped:
        raise ValueError("; ".join(unmapped))

    if originals is not None:
        attach_project_properties(manifest, originals, mapping, process)
        mapping = project_process_map(manifest, mapping, process)
    if manifest["schema"] == BRIDGE_SCHEMA_V2:
        child_symbols(manifest["circuits"], mapping, process)

    devices = process_devices(mapping, process)
    rows = []
    for circuit in manifest["circuits"]:
        try:
            prepared, layout = plan_circuit(circuit, mapping, process)
        except ValueError as error:
            raise ValueError(f"{circuit['cellName']}: {error}")
        row = {"cellName": circuit["cellName"], "devices": len(prepared["instances"]),
               "geometryAudit": layout["geometryAudit"]}
        if originals is not None:
            row["mosParameterWrites"] = [
                {"instanceId": item["id"], "reference": item["reference"],
                 "drivers": {name: devices[device_key(item)]["parameterMap"][name] for name in item["sourceParameters"]}}
                for item in prepared["instances"] if item["deviceClass"] == "mos"
            ]
        rows.append(row)

    output.mkdir(parents=True, exist_ok=False)
    write_json(output / "schematic.json", manifest)
    write_json(output / "preflight.json", {"backend": "virtuoso", "passed": True,
               "nativeImportPerformed": False, "circuits": rows})


if __name__ == "__main__":
    main()

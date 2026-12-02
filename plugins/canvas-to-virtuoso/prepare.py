"""Prepare a Virtuoso Bridge schematic from Canvas eda-source exports offline."""
import argparse
from collections import Counter
from pathlib import Path

from bridge_v3 import BRIDGE_SCHEMA_V2, read_bindings
from common import read_json, write_json
from eda_source_v3 import SOURCE_SCHEMA_V3, assemble_cells
from project_source import load_project
from virtuoso import (SOURCE_SCHEMA, attach_project_properties, bridge_api, child_symbols,
                      device_key, plan_circuit, prepare_manifest, prepare_v3_manifest, process_devices,
                      project_process_map, unmapped_devices)


def load_projection(path):
    try:
        return read_json(path)
    except (OSError, ValueError) as error:
        raise ValueError(f"{path}: {error}") from error


def combine(paths, binding_paths):
    """Load each selected Cell and return a preflighted Bridge manifest."""
    inputs, schema = [], None
    for path in paths:
        source = load_projection(path)
        version = source.get("schema") if isinstance(source, dict) else None
        if version not in (SOURCE_SCHEMA, SOURCE_SCHEMA_V3) or not isinstance(source.get("circuits"), list):
            raise ValueError(f"{path}: expected a Canvas {SOURCE_SCHEMA} or {SOURCE_SCHEMA_V3} file")
        if schema is not None and version != schema:
            raise ValueError(f"{path}: use the same EDA Source version for every Cell in the batch")
        schema = version
        inputs.append((path, source))
    if schema == SOURCE_SCHEMA_V3:
        bindings = read_bindings((path, load_projection(path)) for path in binding_paths)
        return prepare_v3_manifest(assemble_cells(inputs), bindings)
    if binding_paths:
        raise ValueError("--reverse-bindings requires EDA Source v3")
    circuits = []
    for path, source in inputs:
        for index, circuit in enumerate(source["circuits"]):
            if (not isinstance(circuit, dict) or not isinstance(circuit.get("cellName"), str)
                    or not circuit["cellName"]):
                raise ValueError(f"{path}: circuits[{index}].cellName must be a nonempty string")
            circuits.append(circuit)
    duplicates = sorted(name for name, count in Counter(
        circuit.get("cellName") for circuit in circuits).items() if count > 1)
    if duplicates:
        raise ValueError("Cells appear in more than one input: " + ", ".join(duplicates))
    return prepare_manifest({"schema": SOURCE_SCHEMA, "circuits": circuits})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--input", type=Path, action="append",
                        help="Canvas eda-source v2 or v3 JSON. Repeat for several Cells.")
    inputs.add_argument("--project", type=Path, help="Canvas Project with the authored instance parameters")
    parser.add_argument("--canvas-mcp", type=Path, help="Path to the Canvas MCP entry point for Project export")
    parser.add_argument("--reverse-bindings", default=[], type=Path, action="append",
                        help="Reverse-bindings JSON with native member names for v3 arrays. Repeat as needed.")
    parser.add_argument("--process-map", required=True, type=Path)
    parser.add_argument("--process", required=True)
    parser.add_argument("--output", required=True, type=Path, help="New bundle directory")
    args = parser.parse_args(argv)

    if args.project and (args.canvas_mcp is None or args.reverse_bindings):
        parser.error("--project requires --canvas-mcp and uses bindings embedded in the Project")
    if args.canvas_mcp and not args.project:
        parser.error("--canvas-mcp requires --project")

    try:
        mapping = bridge_api().load_process_map(args.process_map)
        if args.project:
            cells, bindings, originals = load_project(args.project, args.canvas_mcp.resolve())
            manifest = prepare_v3_manifest(cells, bindings)
        else:
            manifest = combine(args.input, args.reverse_bindings)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    if args.process not in mapping["processes"]:
        parser.error(f"Unknown process: {args.process}")
    # Name every unmapped device of every Cell, so one pass completes the map.
    unmapped = [problem for problem in (unmapped_devices(circuit, mapping, args.process)
                                        for circuit in manifest["circuits"]) if problem]
    if unmapped:
        parser.error("; ".join(unmapped))

    try:
        if args.project:
            attach_project_properties(manifest, originals, mapping, args.process)
            mapping = project_process_map(manifest, mapping, args.process)
        if manifest["schema"] == BRIDGE_SCHEMA_V2:
            child_symbols(manifest["circuits"], mapping, args.process)
    except ValueError as error:
        parser.error(str(error))

    devices = process_devices(mapping, args.process)
    rows = []
    for circuit in manifest["circuits"]:
        try:
            prepared, layout = plan_circuit(circuit, mapping, args.process)
        except ValueError as error:
            parser.error(f"{circuit['cellName']}: {error}")
        row = {"cellName": circuit["cellName"], "devices": len(prepared["instances"]),
               "geometryAudit": layout["geometryAudit"]}
        if args.project:
            row["mosParameterWrites"] = [
                {"instanceId": item["id"], "reference": item["reference"],
                 "drivers": {name: devices[device_key(item)]["parameterMap"][name] for name in item["sourceParameters"]}}
                for item in prepared["instances"] if item["deviceClass"] == "mos"
            ]
        rows.append(row)

    args.output.mkdir(parents=True, exist_ok=False)
    write_json(args.output / "schematic.json", manifest)
    write_json(args.output / "preflight.json", {"backend": "virtuoso", "passed": True,
               "nativeImportPerformed": False, "circuits": rows})


if __name__ == "__main__":
    main()

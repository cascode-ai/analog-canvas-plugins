"""Build fresh Virtuoso child symbols from one Canvas Project and its v3 exports."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from common import write_json
from project_source import embedded_cells, export_project_cell, verified_occurrences
from eda_source_v3 import keyed


PIN_TOLERANCE = 1e-5
DIRECTIONS = {"input": "input", "output": "output", "inout": "inputOutput", "inputOutput": "inputOutput"}
NATIVE_NAME = re.compile(r"[^<>,():\s]+(?:<(-?[0-9]+)(?::(-?[0-9]+))?>)?")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def point(value):
    xy = (value["x"], value["y"]) if isinstance(value, dict) else value
    if len(xy) != 2 or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in xy):
        raise ValueError(f"Invalid artwork point: {value!r}")
    return tuple(xy)


def member_names(name, width):
    match = NATIVE_NAME.fullmatch(name)
    if not match:
        raise ValueError(f"Unsupported native terminal name: {name!r}")
    if match[2] is None:
        return [name]
    first, last = int(match[1]), int(match[2])
    if abs(last - first) + 1 != width:
        raise ValueError(f"{name}: range differs from declared width {width}")
    step = 1 if first <= last else -1
    prefix = name.split("<", 1)[0]
    return [f"{prefix}<{i}>" for i in range(first, last + step, step)]


def child_calls(project):
    result = {}
    definitions = project.get("defaults", {}).get("instancesByType", {})
    for document in project["documents"]:
        for instance in document.get("instances", []):
            target = (instance.get("target") or instance.get("netlist", {}).get("binding")
                      or definitions.get(instance.get("type", instance.get("symbolId")), {}).get("target") or {})
            if target.get("kind") == "subcircuit":
                result[document["id"], instance["id"]] = target["childDocumentId"]
    return result


def input_circuits(paths):
    circuits = {}
    for path in paths:
        source = read_json(path)
        if source.get("schema") != "analog-canvas-eda-source-v3":
            raise ValueError(f"{path} is not an EDA Source v3 file")
        for circuit in source["circuits"]:
            key = circuit["sourceDocumentId"]
            if key in circuits:
                raise ValueError(f"Multiple v3 circuits describe document {key!r}")
            circuits[key] = circuit
    return circuits


def match_port(document_terminal, wire_port, artwork_pin):
    name = document_terminal["name"]
    source_members = (document_terminal.get("signal") or {}).get("members") or [document_terminal]
    declared = [(m["id"], m["name"]) for m in source_members]
    exported = [(m["id"], m["name"]) for m in wire_port["members"]]
    if wire_port["name"] != name or declared != exported:
        raise ValueError(f"{name}: v3 port or member identities differ from the Project")
    names = [name for _, name in declared]
    if member_names(name, len(names)) != names:
        raise ValueError(f"{name}: the native range does not express the recorded member order {names}")
    drawn_members = [m["name"] for m in artwork_pin.get("signalMembers", [])]
    if drawn_members and drawn_members != names:
        raise ValueError(f"{name}: the artwork has a different bit order")
    direction = DIRECTIONS.get(document_terminal["direction"])
    if direction is None or DIRECTIONS.get(wire_port["direction"]) != direction:
        raise ValueError(f"{name}: v3 and Project formal directions differ")
    return {
        "id": document_terminal["id"],
        "name": name,
        "direction": direction,
        "members": names,
        "at": artwork_pin["at"],
        "side": artwork_pin.get("direction"),
        "showName": artwork_pin.get("presentation", {}).get("showName", True),
    }


def embedded_cdf_orders(project, calls):
    document_names = {document["id"]: document["name"] for document in project["documents"]}
    result = {}
    documents = keyed(project["documents"], "id", "Project documents")
    defaults = project.get("defaults", {}).get("instancesByType", {})
    externals = keyed(project.get("externalSubcircuitDefinitions", []), "id", "external subcircuits")
    for parent, (envelope, location) in embedded_cells(project, documents, "Project").items():
        parts = {i["id"]: i for i in documents[parent]["instances"] if (parent, i["id"]) in calls}
        for identity, (binding, instance) in verified_occurrences(envelope, parts, defaults, externals, location).items():
            destination = calls.get((parent, identity))
            if destination is None:
                continue
            if instance["cell"] != document_names[destination]:
                raise ValueError("Embedded child CDF evidence names a different master")
            mapping = binding.get("pinMap") or {}
            orders = result.setdefault(destination, {})
            for simulator in instance.get("simulationInfo", {}).get("simulators", []):
                name = simulator["name"]
                terminals = simulator.get("termOrder")
                if name not in ("spectre", "auCdl", "hspiceD") or not terminals:
                    continue
                order = [mapping.get(pin, pin) for pin in terminals]
                previous = orders.setdefault(name, order)
                if previous != order:
                    raise ValueError(f"{instance['cell']}: callers disagree about the {name} CDF order")
    return result


def reconcile_cdf_order(order, formals, context):
    """Keep recorded CDF slot order and use authoritative current interface names."""
    normalized, repaired = [], {}
    for name in order:
        actual = name
        if name not in formals:
            base = name.split("<", 1)[0]
            matches = [
                port for port in formals
                if name.endswith(">") and ":" in name and
                   port.endswith(">") and ":" in port and port.split("<", 1)[0] == base
            ]
            if len(matches) != 1:
                raise ValueError(f"{context}: embedded CDF term {name!r} has no unique formal port")
            actual, = matches
            repaired[name] = actual
        normalized.append(actual)
    if len(normalized) != len(formals) or set(normalized) != set(formals):
        raise ValueError(f"{context}: embedded CDF misses or duplicates a formal port")
    return normalized, repaired


def make_plan(project_file, eda_files, output_library, grid, scale, mcp=None):
    if not (math.isfinite(grid) and grid > 0 and math.isfinite(scale) and scale > 0):
        raise ValueError("The target grid and source-to-grid scale must be positive")
    contents = project_file.read_bytes()
    project = json.loads(contents)
    if mcp is None:
        v3 = input_circuits(eda_files)
    else:
        with TemporaryDirectory(prefix="canvas-symbols-") as directory:
            workspace = Path(directory)
            (workspace / "project.icproj.json").write_bytes(contents)
            exports = []
            for i, doc in enumerate(project["documents"]):
                output = workspace / f"export-{i}.json"
                export_project_cell(mcp.resolve(), workspace, doc["id"], output)
                exports.append(output)
            v3 = input_circuits(exports)
    calls = child_calls(project)
    needed = set(calls.values())
    captured_orders = embedded_cdf_orders(project, calls)
    found = set()
    cells = []
    for document in project["documents"]:
        child_id = document["id"]
        if child_id not in needed:
            continue
        cell = document["name"]
        if child_id in found or child_id not in v3 or v3[child_id]["cellName"] != cell:
            raise ValueError(f"{cell}: expected one v3 circuit with document ID {child_id}")
        found.add(child_id)
        artwork = document.get("presentation", {}).get("cellSymbol", {}).get("artwork")
        if not artwork:
            raise ValueError(f"{cell}: the Project has no embedded custom symbol")
        symbol = artwork["symbol"]
        formal = keyed(document["netlist"]["terminals"], "id", f"{cell} formal terminals")
        expected_ids = list(formal)
        exported_ports = v3[child_id]["ports"]
        if expected_ids != [p["id"] for p in exported_ports]:
            raise ValueError(f"{cell}: v3 changed the Project formal port order")
        art_pins = keyed(symbol["pins"], "name", f"{cell} symbol pins")
        drawing = {terminal["terminalId"]: art_pins[terminal["pinName"]] for terminal in artwork["terminals"]}
        if (len(drawing) != len(artwork["terminals"]) or set(formal) != set(drawing) or
                len({p["name"] for p in drawing.values()}) != len(art_pins) or len(formal) != len(art_pins)):
            raise ValueError(f"{cell}: symbol drawing does not bind each formal terminal once")
        if document["netlist"].get("formalParameters"):
            raise ValueError(f"{cell}: this helper needs typed CDF evidence for formal parameters")
        ports = [match_port(formal[p["id"]], p, drawing[p["id"]]) for p in exported_ports]
        formal_order = [port["name"] for port in ports]
        embedded_orders, repairs = {}, {}
        for simulator, order in captured_orders.get(child_id, {}).items():
            embedded_orders[simulator], updated = reconcile_cdf_order(order, formal_order, f"{cell} {simulator}")
            if updated:
                repairs[simulator] = updated
        cells.append({
            "cellName": cell, "sourceDocumentId": child_id, "ports": ports,
            "termOrder": formal_order, "viewBox": symbol["viewBox"],
            "cdfTermOrders": {"spectre": formal_order, **embedded_orders},
            "cdfRangeReconciliations": repairs,
            "cdfOrderBasis": "embedded Project OA evidence" if "spectre" in embedded_orders else "v3 formal order",
            "primitives": symbol.get("primitives", []),
        })
    if found != needed or not cells:
        raise ValueError(f"Missing actual child Cells: {sorted(needed - found)}")
    return {
        "schema": "canvas-project-native-child-symbols-v1",
        "outputLibrary": output_library, "gridUnit": grid, "sourceScaleInGridUnits": scale,
        "projectSha256": hashlib.sha256(contents).hexdigest(),
        "cells": cells,
    }


def skill_string(text):
    from virtuoso_bridge.virtuoso.ops import q

    return q(text)


def skill_list(values):
    return "list(" + " ".join(skill_string(s) for s in values) + ")"


def symbol_commands(cell, factor, grid):
    from virtuoso_bridge.virtuoso.symbol import (
        symbol_create_line, symbol_create_pin, symbol_create_polygon,
        symbol_create_selection_box, symbol_set_term_order,
    )

    def target(value):
        x, y = point(value)
        return x * factor, -y * factor

    commands = []
    for item in cell["primitives"]:
        if item["kind"] == "line":
            commands.append(symbol_create_line("device", "drawing", [target(item["from"]), target(item["to"])]))
        elif item["kind"] == "polygon":
            vertices = [target(p) for p in item["points"]]
            if item.get("fill") in (None, "none"):
                commands.append(symbol_create_line("device", "drawing", [*vertices, vertices[0]]))
            else:
                commands.append(symbol_create_polygon("device", "drawing", vertices))
        else:
            raise ValueError(f"{cell['cellName']}: unsupported artwork primitive {item['kind']!r}")
    for port in cell["ports"]:
        x, y = target(port["at"])
        dx, dy = {
            "west": (grid, 0), "east": (-grid, 0), "north": (0, -grid), "south": (0, grid),
        }.get(port["side"], (grid, 0))
        commands.append(symbol_create_pin(
            port["name"], x, y,
            direction=port["direction"], half_size=grid / 2,
            label=port["showName"], label_x=x + dx, label_y=y + dy,
            label_justification="centerRight" if dx < 0 else "centerLeft",
        ))
    box = cell["viewBox"]
    left, top = target((box["x"], box["y"]))
    right, bottom = target((box["x"] + box["width"], box["y"] + box["height"]))
    commands.append(symbol_create_selection_box(left, bottom, right, top))
    commands.append(symbol_set_term_order(cell["termOrder"]))
    commands.append("cv~>portOrder = " + skill_list(cell["termOrder"]))
    return commands


def emit_create(plan):
    from virtuoso_bridge.virtuoso.symbol import symbol_check

    lib = skill_string(plan["outputLibrary"])
    factor = plan["gridUnit"] * plan["sourceScaleInGridUnits"]
    lines = [f'unless(ddGetObj({lib}) error("Target library does not exist"))']
    for cell in plan["cells"]:
        name = skill_string(cell["cellName"])
        lines.append(f'when(ddGetObj({lib} {name}) error("Target child Cell already exists"))')
    for cell in plan["cells"]:
        name = skill_string(cell["cellName"])
        sim_info = " ".join(
            f"'{name} list(nil 'termOrder {skill_list(order)})"
            for name, order in cell["cdfTermOrders"].items()
        )
        lines.extend([
            "let((cv cdf entry)",
            f'  cv = dbOpenCellViewByType({lib} {name} "symbol" "schematicSymbol" "w")',
            '  unless(cv error("Cannot create target symbol"))',
            "  unwindProtect(progn(",
            *["    " + command for command in symbol_commands(cell, factor, plan["gridUnit"])],
            "    " + symbol_check(),
            '    unless(dbSave(cv) error("Cannot save target symbol"))',
            "  ) dbClose(cv))",
            f"  entry = ddGetObj({lib} {name})",
            "  cdf = cdfGetBaseCellCDF(entry)",
            "  unless(cdf cdf = cdfCreateBaseCellCDF(entry))",
            '  unless(cdf error("Cannot create target cell CDF"))',
            f"  cdf->simInfo = list(nil {sim_info})",
            '  cdfSaveCDF(cdf)',
            f'  printf("VB_PROJECT_SYMBOL_SAVED %s\\n" {name})',
            ")",
        ])
    return "\n".join(lines) + "\n"


def emit_readback(plan):
    lib = skill_string(plan["outputLibrary"])
    factor = plan["gridUnit"] * plan["sourceScaleInGridUnits"]
    lines = []
    for cell in plan["cells"]:
        name = skill_string(cell["cellName"])
        order = skill_list(cell["termOrder"])
        lines.extend([
            "let((cv cdf terminal fig box x y expectedX expectedY)",
            f'  cv = dbOpenCellViewByType({lib} {name} "symbol" "schematicSymbol" "r")',
            '  unless(cv error("Cannot reopen created symbol"))',
            "  unwindProtect(progn(",
            f'  unless(length(cv~>terminals) == {len(cell["ports"])} &&',
            f'    equal(schGetPinOrder(cv) {order}) && equal(cv~>termOrder {order}) error("Formal order changed"))',
            f"  cdf = cdfGetBaseCellCDF(ddGetObj({lib} {name}))",
            '  unless(cdf error("Target CDF missing"))',
        ])
        for simulator, cdf_order in cell["cdfTermOrders"].items():
            lines.append(
                f'  unless(equal(cdf->simInfo->{simulator}->termOrder {skill_list(cdf_order)}) '
                f'error("{simulator} CDF terminal order changed"))'
            )
        for port in cell["ports"]:
            term = skill_string(port["name"])
            direction = skill_string(port["direction"])
            x, y = point(port["at"])
            connections = skill_list(port["members"])
            lines.extend([
                f'  terminal = car(setof(trm cv~>terminals trm~>name == {term}))',
                f'  unless(terminal && terminal~>direction == {direction} &&',
                f'    if(terminal~>numBits terminal~>numBits 1) == {len(port["members"])} && equal(dbProduceMemName(terminal~>name) {connections})',
                '    error("Terminal direction, width, or member order changed"))',
                "  fig = car(car(terminal~>pins)~>figs)",
                '  unless(fig error("No native terminal figure"))',
                "  box = fig~>bBox",
                "  x = (xCoord(car(box)) + xCoord(cadr(box))) / 2.0",
                "  y = (yCoord(car(box)) + yCoord(cadr(box))) / 2.0",
                f"  expectedX = {x*factor:.15g}",
                f"  expectedY = {-y*factor:.15g}",
                f'  unless(abs(x - expectedX) <= {PIN_TOLERANCE:g} && abs(y - expectedY) <= {PIN_TOLERANCE:g}',
                '    error("Native symbol pin center differs from the Project placement"))',
                f'  printf("VB_PROJECT_PIN %s|%s|%.12g|%.12g|%L\\n" {name} {term} x y dbProduceMemName(terminal~>name))',
            ])
        lines.extend(["  ) dbClose(cv))", ")"])
    return "\n".join(lines) + "\n"


def readback_offsets(plan, transcript):
    """Convert independently measured OA pin centers to process-map grid units."""
    result = {cell["cellName"]: {} for cell in plan["cells"]}
    expected = {(c["cellName"], p["name"]): point(p["at"]) for c in plan["cells"] for p in c["ports"]}
    factor = plan["gridUnit"] * plan["sourceScaleInGridUnits"]
    for line in transcript.splitlines():
        marker = "VB_PROJECT_PIN "
        if not line.removeprefix("\\o ").startswith(marker):
            continue
        cell, name, x, y, _ = line.split(marker, 1)[1].split("|", 4)
        if (cell, name) not in expected:
            raise ValueError(f"{cell}.{name}: unexpected pin readback")
        if name in result[cell]:
            raise ValueError(f"{cell}.{name}: duplicated pin readback")
        px, py = expected[cell, name]
        measured = [float(x), float(y)]
        if not all(math.isfinite(value) and abs(value - target) <= PIN_TOLERANCE
                   for value, target in zip(measured, (px * factor, -py * factor))):
            raise ValueError(f"{cell}.{name}: measured pin position differs from the Project placement")
        result[cell][name] = [round(value / plan["gridUnit"], 9) for value in measured]
    for cell in plan["cells"]:
        name = cell["cellName"]
        if set(result[name]) != set(cell["termOrder"]):
            raise ValueError(f"{name}: incomplete pin readback")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    projections = parser.add_mutually_exclusive_group(required=True)
    projections.add_argument("--eda", type=Path, nargs="+", help="Matching per-Cell EDA Source v3 exports")
    projections.add_argument("--canvas-mcp", type=Path, help="Export each Cell from this Project with Canvas MCP")
    parser.add_argument("--library", required=True)
    parser.add_argument("--grid-unit", type=float, required=True)
    parser.add_argument("--source-scale-in-grid-units", type=float, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--plan-only", action="store_true")
    parser.add_argument("--readback-log", type=Path)
    args = parser.parse_args()
    plan = make_plan(args.project, args.eda, args.library, args.grid_unit, args.source_scale_in_grid_units, args.canvas_mcp)
    args.out.mkdir(parents=True, exist_ok=True)
    write_json(args.out / "child-symbols.plan.json", plan)
    if args.readback_log:
        write_json(args.out / "child-pin-offsets.json", readback_offsets(plan, args.readback_log.read_text(encoding="utf-8-sig")))
    if not args.plan_only:
        (args.out / "create-project-symbols.il").write_text(emit_create(plan), encoding="utf-8")
        (args.out / "read-project-symbols.il").write_text(emit_readback(plan), encoding="utf-8")
    print(f'{len(plan["cells"])} design-child symbols planned for {args.library}')


if __name__ == "__main__":
    main()

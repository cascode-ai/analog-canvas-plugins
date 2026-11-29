"""Translate an eda-source Cell into a checked PyAether import plan."""

import argparse
import copy
import json
import math
import re
from pathlib import Path

from .geometry import build_layout, ORIENTATION_BY_SOURCE
from .profile import validate_profile
from .values import literal, number


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", value):
        raise ValueError(f"Invalid Aether library or Cell name: {value!r}")
    return value


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def bounded(value, rule, name):
    if rule.get("positive") and value <= 0:
        raise ValueError(f"{name} must be positive")
    if rule.get("integer") and value != value.to_integral_value():
        raise ValueError(f"{name} must be an integer")
    if "min" in rule and value < number(rule["min"]):
        raise ValueError(f"{name} below minimum {rule['min']}")
    if "max" in rule and value > number(rule["max"]):
        raise ValueError(f"{name} above maximum {rule['max']}")
    return value


def parameters(item, mapping):
    raw = item["sourceParameters"]
    rules = mapping["inputs"]
    unknown = sorted(set(raw) - rules.keys())
    if unknown:
        raise ValueError("unmapped source parameters: " + ", ".join(unknown))
    values = {}
    for name, rule in rules.items():
        value = raw.get(name, rule.get("default"))
        if value is None:
            if rule.get("optional") and name not in raw:
                continue
            raise ValueError(f"missing source parameter {name}")
        if "equals" in rule:
            if value != rule["equals"]:
                raise ValueError(f"{name} must equal {rule['equals']}")
            continue
        quantity = rule.get("quantity")
        unit = item.get("sourceLengthUnit") if quantity == "length" else "m"
        values[name] = bounded(number(value, unit, quantity), rule, name)

    writes, expected = [], {}
    for rule in mapping["outputs"]:
        field = rule["field"]
        if "literal" in rule:
            result = rule["literal"]
        else:
            name = rule["source"]
            if name not in values and rules[name].get("optional"):
                continue
            value = values[name]
            if "divideBy" in rule:
                divisor = values[rule["divideBy"]]
                if not divisor:
                    raise ValueError(f"{field}: zero divisor")
                value /= divisor
            result = literal(bounded(value * number(rule.get("scale", 1)), rule, field))
        if rule.get("write", True):
            writes.append([field, result])
        if rule.get("check", True):
            expected[field] = result
    return {"writes": writes, "expected": expected}


def map_instance(item, devices):
    kind = item["kind"] if item["deviceClass"] == "mos" else item["deviceClass"]
    model = item.get("sourceTarget")
    specific = devices.get(f"{kind}:{model}") if model else None
    mapping = specific or devices.get(kind)
    if (mapping is None or (model and not specific and model not in mapping.get("models", []))
            or ("models" in mapping and model not in mapping["models"])):
        raise ValueError(f"missing device mapping for {kind} {model or ''}".strip())
    if item.get("sourceExpandedFrom") and item.get("expansionProfile") != "cmos-inverter-w1u-l150n-v1":
        raise ValueError("unknown subcircuit expansion profile")
    lib, cell = mapping["master"].split("/")
    pins = mapping["pins"]
    nodes = item["nodes"]
    node_names = [n["pinName"] for n in nodes]
    offsets = mapping["pinOffsets"]
    if sorted(node_names) != sorted(pins):
        raise ValueError(f"pin mapping mismatch: source {node_names}, configured {list(pins)}")
    if sorted(pins.values()) != sorted(offsets):
        raise ValueError("each target pin must have a unique name and offset")
    if not all(isinstance(xy, list) and len(xy) == 2 and all(type(x) is int for x in xy)
               for xy in offsets.values()):
        raise ValueError("target pin offsets must be pairs of integer database units")
    anchors = mapping["anchorPins"]
    if len(anchors) != 2 or len(set(anchors)) != 2 or not set(anchors) <= pins.keys():
        raise ValueError("anchorPins must name two distinct source pins")
    if mapping["symbolBasis"] not in ORIENTATION_BY_SOURCE.values():
        raise ValueError("unsupported symbolBasis")
    item.update(targetLibrary=identifier(lib), targetCell=identifier(cell),
                symbolBasis=mapping["symbolBasis"], pinOffsets=offsets,
                anchorPins=[pins[name] for name in anchors], parameterPlan=parameters(item, mapping))
    for node in nodes:
        node["pinName"] = pins[node["pinName"]]
    if "sourcePinPositions" in item:
        item["sourcePinPositions"] = {pins[k]: v for k, v in item["sourcePinPositions"].items()}
    return pins


def native_names(cell):
    # Aether disallows slashes. Preserve both spellings, including collisions.
    names = set(cell["nets"]) | {p["name"] for p in cell["ports"]}
    occupied, mapping = set(names), {}
    for name in sorted(n for n in names if "/" in n):
        base = name.replace("/", "_slash_")
        target = base
        suffix = 0
        while target in occupied:
            suffix += 1
            target = f"{base}_{suffix}"
        occupied.add(target)
        mapping[name] = target

    def rewrite(value):
        if isinstance(value, list):
            for child in value:
                rewrite(child)
        elif isinstance(value, dict):
            if "netName" in value:
                for key, original in (("netName", "sourceNetName"), ("name", "sourceTerminalName")):
                    if value.get(key) in mapping:
                        value[original] = value[key]
                        value[key] = mapping[value[key]]
            for child in value.values():
                rewrite(child)
    rewrite(cell)
    cell["nets"] = [mapping.get(name, name) for name in cell["nets"]]
    cell["nativeNameMap"] = mapping


def prepare(source, profile, library):
    if source.get("schema") != "analog-canvas-eda-source-v2" or source.get("rejected"):
        raise ValueError("Expected a complete analog-canvas-eda-source-v2 export")
    validate_profile(profile)
    cells = copy.deepcopy(source["circuits"])
    for cell in cells:
        override = profile.get("cellNames", {}).get(cell["sourceDocumentId"])
        if override is not None:
            cell["cellName"] = identifier(override)
    names = [identifier(c["cellName"]) for c in cells]
    if not cells or len(set(names)) != len(names):
        raise ValueError("Expected unique, nonempty source Cells")
    spacing = profile["spacingFactor"]
    if not math.isfinite(spacing) or spacing <= 0:
        raise ValueError("Invalid spacingFactor")
    problems = []
    for cell in cells:
        mappings = {}
        references = set()
        nets = set(cell["nets"])
        if len(nets) != len(cell["nets"]):
            raise ValueError(f"{cell['cellName']}: duplicate net")
        for item in cell["instances"]:
            ref = item["reference"]
            try:
                if ref in references:
                    raise ValueError("duplicate device reference")
                references.add(ref)
                if any(n["netName"] not in nets for n in item["nodes"]):
                    raise ValueError("terminal references an unknown net")
                mappings[ref] = map_instance(item, profile["devices"])
            except (ValueError, KeyError, TypeError, ArithmeticError) as error:
                problems.append(f"{cell['cellName']}/{ref}: {error}")
        if problems:
            continue
        geometry = cell["sourceGeometry"]
        for short in geometry.get("localBulkShorts", []):
            for key in ("bulkPinName", "sourcePinName"):
                short[key] = mappings[short["reference"]][short[key]]
        for label in geometry.get("localBulkLabels", []):
            label["pinName"] = mappings[label["reference"]][label["pinName"]]
        for port in [*cell["ports"], *geometry["portOccurrences"], *geometry.get("localBulkLabels", [])]:
            port["direction"] = "inout"
        if any(port.get("synthesized") for port in geometry["portOccurrences"]):
            raise ValueError(f"{cell['cellName']}: synthesized graphical port")
        cell["geometryPolicy"] = {"name":"hes-symbol-pitch-v1", "spacingFactor":spacing}
        native_names(cell)
        layout = build_layout(cell)
        if layout["geometryAudit"]["afterViolationCount"]:
            raise ValueError(f"{cell['cellName']}: geometry constraints failed")
    if problems:
        raise ValueError("\n".join(problems))
    return {"schema":"canvas-to-aether-plan-v1", "technology":identifier(profile["technology"]),
            "targetLibrary":identifier(library), "circuits":cells}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--source", type=Path, action="append", help="Public eda-source v2 JSON (repeat for batch)")
    inputs.add_argument("--project", type=Path, help="Canvas Project file to open with the local MCP")
    parser.add_argument("--document", action="append", help="Exact Canvas document ID for --project")
    parser.add_argument("--profile", type=Path, default=Path(__file__).resolve().parents[1] / "hes.json")
    parser.add_argument("--library", required=True)
    parser.add_argument("--output", type=Path, required=True, help="New import plan JSON")
    args = parser.parse_args()
    if bool(args.project) != bool(args.document):
        parser.error("--project requires --document; --source already contains the selected Cells")
    try:
        if args.project:
            from .project import export_cell
            sources = [export_cell(args.project, document) for document in args.document]
        else:
            sources = [read_json(path) for path in args.source]
        profile = read_json(args.profile)
        plans = [prepare(source, profile, args.library) for source in sources]
        plan = plans[0]
        plan["circuits"] = [cell for batch in plans for cell in batch["circuits"]]
        names = [cell["cellName"] for cell in plan["circuits"]]
        if len(set(names)) != len(names):
            raise ValueError("Duplicate target Cell name across selected inputs")
        text = json.dumps(plan, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
        with args.output.open("x", encoding="utf-8") as handle:
            handle.write(text)
    except (ValueError, KeyError, TypeError, RuntimeError, ArithmeticError, OSError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

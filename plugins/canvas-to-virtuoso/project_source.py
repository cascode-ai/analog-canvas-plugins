"""Project-scoped parameter intent and checksum-verified source occurrence evidence."""

import hashlib
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from bridge_v3 import read_bindings, REVERSE_BINDINGS
from common import read_json
from eda_source_v3 import SOURCE_SCHEMA_V3, assemble_cells, keyed, object_at, rows_at, text_at


PROJECT_POLICY = "project-mos-drivers-v1"
SOURCE_PREFIX = "virtuoso-source/"


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _netlist(part, at):
    return object_at(part.get("netlist", {}), f"{at}.netlist")


def _authored_parameters(part, defaults, at):
    # Project compaction shares identical parameter objects between occurrences.
    # A local object replaces the entire shared value, including when empty.
    part = {**defaults.get(part.get("type"), {}), **part}
    params = object_at(part.get("parameters", _netlist(part, at).get("parameters", {})), f"{at}.parameters")
    result = {}
    for name, value in params.items():
        if value is not None and value != "":
            key = name.casefold()
            if key in result:
                raise ValueError(f"{at}.parameters[{name}]: duplicate MOS driver {key}")
            result[key] = text_at(value, f"{at}.parameters[{name}]")
    return result


def _cdf_parameters(params, at):
    # Canvas wraps expressions for SPICE. The delimiters are not part of the
    # corresponding CDF value, even when the current Project edits it.
    return {name: text_at(value[1:-1], f"{at}.sourceParameters[{name}]")
            if value.startswith("{") and value.endswith("}") else value
            for name, value in params.items()}


def _identity(part, defaults, externals, at):
    symbol = text_at(part.get("type") or part.get("symbolId"), f"{at}.symbolId")
    target = part.get("target") or _netlist(part, at).get("binding") or defaults.get(symbol, {}).get("target")
    result = {"symbolId": symbol, "target": target}
    if target and object_at(target, f"{at}.target").get("kind") == "external-subcircuit":
        name = externals.get(target.get("definitionId"), {}).get("name")
        result["externalName"] = text_at(name, f"{at}.externalName")
    return result


def embedded_cells(project, documents, at):
    files = object_at(project.get("source", {}), f"{at}.source").get("files", [])
    result = {}
    for row in rows_at(files, f"{at}.source.files"):
        path = text_at(row.get("path"), f"{at}.source.files.path")
        if not path.startswith(SOURCE_PREFIX):
            continue
        location = f"{at}.source.files[{path}]"
        content = object_at(row.get("content"), f"{location}.content")
        value = text_at(content.get("text"), f"{location}.content.text")
        if content.get("encoding") != "utf-8" or _sha(value.encode("utf-8")) != row.get("hash"):
            raise ValueError(f"{location}: source evidence checksum mismatch")
        try:
            envelope = object_at(json.loads(value), location)
        except json.JSONDecodeError as error:
            raise ValueError(f"{location}: malformed source evidence JSON: {error}") from error
        identity = text_at(envelope.get("documentId"), f"{location}.documentId")
        expected = SOURCE_PREFIX + _sha(json.dumps(identity, ensure_ascii=False).encode("utf-8")) + ".json"
        if (envelope.get("format") != "virtuoso-cell-source-v1" or path != expected
                or identity not in documents or identity in result):
            raise ValueError(f"{location}: source evidence must identify one current Cell")
        snapshot = object_at(envelope.get("snapshot"), f"{location}.snapshot")
        if snapshot.get("format") != "analog-agent.schematic" or snapshot.get("schemaVersion") != 1:
            raise ValueError(f"{location}: unsupported schematic snapshot")
        result[identity] = envelope, location
    return result


def verified_occurrences(envelope, parts, defaults, externals, location):
    snapshot = envelope["snapshot"]
    sources = keyed(snapshot.get("instances"), "id", f"{location}.snapshot.instances")
    symbols = keyed(snapshot.get("symbols"), "id", f"{location}.snapshot.symbols")
    arrays = (snapshot.get("nativeConnectivity") or {}).get("instances", [])
    groups = keyed(arrays, "id", f"{location}.snapshot.nativeConnectivity.instances")
    result, used = {}, set()
    for identity, row in keyed(envelope.get("instances"), "instanceId", f"{location}.instances").items():
        at = f"{location}.instances[{identity}]"
        if identity not in parts or row.get("canvasIdentity") != _identity(parts[identity], defaults, externals, at):
            # A deletion or a changed master cannot claim the old occurrence's properties.
            continue
        source_id = text_at(row.get("sourceInstanceId"), f"{at}.sourceInstanceId")
        source = sources.get(source_id)
        member = text_at(row.get("memberName"), f"{at}.memberName")
        if not source or member not in groups.get(source_id, {}).get("members", [source.get("name")]):
            raise ValueError(f"{at}: no such source occurrence/member")
        if (source_id, member) in used:
            raise ValueError(f"{at}: two current instances claim the same source member")
        used.add((source_id, member))
        pins = set()
        for owner in (source, symbols.get(source.get("symbolId"), {})):
            pins.update(keyed(owner.get("terminals", []), "name", f"{at}.sourceTerminals"))
        pin_map = object_at(row.get("pinMap"), f"{at}.pinMap")
        if (set(pin_map) != pins or not all(isinstance(pin, str) and pin for pin in pin_map.values())
                or len(set(pin_map.values())) != len(pin_map)):
            raise ValueError(f"{at}: source member pin map differs from the captured interface")
        result[identity] = row, source
    return result


# The released 0.17.167 engine exposes v3 through local MCP. New engines
# project the parsed Project directly without a public file tool.
PROJECT_CELL = r'''
import {readFileSync, writeFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const [workspace, id, output] = process.argv.slice(1)
const engine = await import(pathToFileURL(process.env.ANALOG_CANVAS_HEADLESS))
if (!engine.projectCellForPlugin) process.exit(78)
const project = engine.parseProject(readFileSync(workspace + '/project.icproj.json','utf8'))
const result = engine.projectCellForPlugin(project,id)
if (result.status !== 'ready') throw Error(JSON.stringify(result.diagnostics))
writeFileSync(output, JSON.stringify(result.source), {flag:'wx'})
'''


def export_project_cell(mcp, workspace, doc_id, output):
    try:
        result = subprocess.run(
            ["node", "--input-type=module", "-e", PROJECT_CELL, "--", str(workspace), doc_id, str(output)],
            encoding="utf-8", capture_output=True, timeout=180)
        if result.returncode == 78:
            result = subprocess.run(
                ["node", str(mcp), "--local", str(workspace), "--http", "export_file"],
                input=json.dumps({"artifact": "eda-source-v3", "documentId": doc_id, "outputPath": str(output)}),
                encoding="utf-8", errors="replace", capture_output=True, timeout=180, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ValueError(f"{doc_id}: could not run the Canvas MCP exporter: {error}") from error
    if result.returncode or not output.is_file():
        raise ValueError(f"{doc_id}: Canvas MCP could not export EDA Source v3: {result.stderr or result.stdout}")
    data = object_at(read_json(output), f"{doc_id}: EDA Source")
    if data.get("schema") != SOURCE_SCHEMA_V3:
        raise ValueError(f"{doc_id}: Canvas MCP must support EDA Source v3")
    return data


def load_project(path, mcp):
    """Export and check the same frozen Project bytes used for parameter intent."""
    project_bytes = path.read_bytes()
    project = object_at(json.loads(project_bytes), str(path))
    documents = keyed(project.get("documents"), "id", f"{path}.documents")
    source = embedded_cells(project, documents, str(path))
    defaults = object_at(project.get("defaults", {}), f"{path}.defaults").get("instancesByType", {})
    externals = keyed(project.get("externalSubcircuitDefinitions", []), "id", f"{path}.externalSubcircuitDefinitions")
    inputs, resolved, originals = [], [], {}
    with TemporaryDirectory(prefix="canvas-project-") as directory:
        workspace = Path(directory)
        (workspace / "project.icproj.json").write_bytes(project_bytes)
        for index, (doc_id, doc) in enumerate(documents.items()):
            at = f"{path}.documents[{doc_id}]"
            data = export_project_cell(mcp, workspace, doc_id, workspace / f"export-{index}.json")
            circuits = rows_at(data.get("circuits"), f"{at}.circuits")
            if len(circuits) != 1 or circuits[0].get("sourceDocumentId") != doc_id:
                raise ValueError(f"{at}: exporter returned a different Cell")
            raw = circuits[0]
            parts = keyed(doc.get("instances"), "id", f"{at}.instances")
            projected = keyed(raw.get("instances"), "id", f"{at}.export.instances")
            if unexpected := projected.keys() - parts.keys():
                raise ValueError(f"{at}: projected instances absent from the Project: {sorted(unexpected)}")
            evidence = {}
            if doc_id in source:
                envelope, location = source[doc_id]
                evidence = verified_occurrences(envelope, {key: parts[key] for key in projected}, defaults, externals, location)
            groups = {member: group["id"] for group in doc.get("instanceGroups", []) for member in group["memberIds"]}
            rows = []
            for identity, item in projected.items():
                here = f"{at}.instances[{identity}]"
                if item["deviceClass"] == "mos":
                    item["sourceParameters"] = _authored_parameters(parts[identity], defaults, here)
                    item["persistMappedParameters"] = bool(item["sourceParameters"])
                parameters = object_at(item.get("sourceParameters"), f"{here}.sourceParameters")
                item["sourceParameters"] = _cdf_parameters(parameters, here)
                if identity in evidence:
                    row, snapshot_instance = evidence[identity]
                    rows.append({**row, "current": {"groupId": groups.get(identity), "reference": item["reference"]}})
                    originals[(doc_id, identity)] = snapshot_instance
            inputs.append((at, data))
            resolved.append({"documentId": doc_id, "resolved": rows})
    bindings = read_bindings([(str(path), {"format": REVERSE_BINDINGS, "documents": resolved})])
    return assemble_cells(inputs), bindings, originals


def target_master(device):
    return {"library": device["library"], "cell": device["cell"], "view": device.get("view", "symbol")}


def stored_properties(original, device, item, at):
    """Read approved stored exceptions for the verified occurrence, without effective CDF fallbacks."""
    properties = keyed(original.get("properties"), "name", f"{at}.source.properties")
    result = {}
    if properties.get("nlAction", {}).get("value") == "ignore":
        result["nlAction"] = "ignore"
    lvs = properties.get("lvsIgnore", {})
    if lvs.get("type", "") in ("boolean", "bool"):
        value = lvs.get("value")
        if type(value) is bool:
            result["lvsIgnore"] = value
        elif isinstance(value, str) and value.upper() in ("TRUE", "FALSE"):
            result["lvsIgnore"] = value.upper() == "TRUE"
        else:
            raise ValueError(f"{at}.source.properties.lvsIgnore: expected a stored boolean")
    if all(original.get(field) == value for field, value in target_master(device).items()):
        allow = device.get("storedCdfParameters", [])
        if not isinstance(allow, list) or not all(isinstance(name, str) and name for name in allow):
            raise ValueError(f"{at}: storedCdfParameters needs a list of CDF names")
        # A driver omitted by the user stays at the target default. Its old
        # stored value cannot get back in through the exception allowlist.
        cdf = {}
        drivers = {target: source for source, target in device.get("parameterMap", {}).items()}
        dependencies = device.get("storedCdfParameterDrivers", {})
        if not isinstance(dependencies, dict) or any(
            name not in allow or name in drivers or not isinstance(driver, str) or driver not in drivers
            for name, driver in dependencies.items()
        ):
            raise ValueError(f"{at}: storedCdfParameterDrivers must link saved aliases to mapped CDF drivers")
        parameters = {**item.get("sourceParameters", {}), **device.get("parameterOverrides", {})}
        for name in allow:
            if name in properties and name not in drivers:
                if name in dependencies:
                    driver = dependencies[name]
                    if parameters.get(drivers[driver]) != properties.get(driver, {}).get("value"):
                        continue
                value = properties[name].get("value")
                if not isinstance(value, str) or properties[name].get("type") != "string":
                    raise ValueError(f"{at}.source.properties[{name}]: expected a stored CDF string")
                cdf[name] = value
        if cdf:
            result["cdf"] = cdf
    return result

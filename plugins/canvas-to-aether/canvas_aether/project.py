"""Select one Cell with the released local Canvas MCP exporter."""

import json
import os
from pathlib import Path
import subprocess
import tempfile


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


def export_cell(project, document):
    mcp = os.environ.get("CANVAS_MCP")
    if not mcp:
        raise ValueError("Set CANVAS_MCP to the released analog-canvas-mcp.mjs entry point")
    with tempfile.TemporaryDirectory() as folder:
        workspace = Path(folder)
        (workspace / "project.icproj.json").write_bytes(project)
        output = workspace / "source.json"
        request = {"artifact": "eda-source-v3", "documentId": document, "outputPath": str(output)}
        try:
            result = subprocess.run(
                ["node", "--input-type=module", "-e", PROJECT_CELL, "--", folder, document, str(output)],
                capture_output=True, encoding="utf-8", timeout=300)
            if result.returncode == 78:
                result = subprocess.run(
                    ["node", mcp, "--local", folder, "--http", "export_file"],
                    input=json.dumps(request), capture_output=True, encoding="utf-8", timeout=300,
                )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("Canvas export_file timed out") from error
        if result.returncode:
            raise RuntimeError(f"Canvas export_file failed: {(result.stderr or result.stdout).strip()}")
        if result.stdout:
            response = json.loads(result.stdout)
            answer = json.loads(response["content"][0]["text"])
            if response.get("isError") or not answer.get("ok") or not output.is_file():
                raise RuntimeError(f"Canvas could not export eda-source for {document}: {answer}")
        source = json.loads(output.read_text(encoding="utf-8"))
        cells = source.get("circuits", [])
        if len(cells) != 1 or cells[0].get("sourceDocumentId") != document:
            raise ValueError(f"Canvas returned a different Cell than requested: {document}")
        if source.get("schema") != "analog-canvas-eda-source-v3":
            raise ValueError("Expected a v3 Cell projection")
        return {"circuits": [scalar_cell(cells[0])]}


def scalar_cell(cell):
    """Resolve v3 identities for the scalar PyAether planner."""
    geometry = cell["sourceGeometry"]
    if cell["instanceGroups"] or any(len(p["members"]) != 1 for p in cell["ports"]):
        raise ValueError("Aether requires scalar ports and individual instances")
    nets = {n["id"]: n["netlistName"] for n in cell["nets"]}
    cell["nets"] = list(nets.values())
    ports = {p["id"]: p for p in cell["ports"]}
    for p in ports.values():
        p["netName"] = nets[p["members"][0]["netId"]]
    for p in geometry["portOccurrences"]:
        port = ports[p["portId"]]
        p.update(name=port["name"], direction=port["direction"], netName=port["netName"],
                 sourcePosition=p["sourcePoint"])
    for item in cell["instances"]:
        item["sourcePinPositions"] = {n["pinName"]: n["sourcePoint"] for n in item["nodes"]}
        if len(item["sourcePinPositions"]) != len(item["nodes"]):
            raise ValueError("Aether requires scalar terminals")
        for n in item["nodes"]:
            n["netName"] = nets[n["netId"]]
    connected = set()
    for key in ("internalNetMarkers", "junctions", "routes", "contacts", "unrouted"):
        for row in geometry[key]:
            if "members" in row:
                raise ValueError("Aether does not support bus geometry")
            row["netName"] = nets[row["netId"]]
            if "sourcePoint" in row:
                row["sourcePosition"] = row["sourcePoint"]
            points = ([row["start"], *row["steps"]] if key == "routes" else row.get("endpoints", []))
            for endpoint in points:
                if key != "unrouted" and endpoint["kind"] == "terminal":
                    connected.add((endpoint["instanceId"], endpoint["pinName"]))
                if endpoint["kind"] == "port":
                    endpoint["instanceId"] = endpoint["occurrenceId"]
    geometry["localBulkShorts"] = []
    geometry["localBulkLabels"] = []
    for item in cell["instances"]:
        if item["deviceClass"] != "mos":
            continue
        pins = {node["pinName"]: node for node in item["nodes"]}
        if "B" not in pins or (item["id"], pins["B"]["sourcePinName"]) in connected:
            continue
        bulk = pins["B"]["netName"]
        if bulk == pins["S"]["netName"]:
            geometry["localBulkShorts"].append(dict(reference=item["reference"], netName=bulk,
                                                     bulkPinName="B", sourcePinName="S"))
        else:
            port = next((p for p in ports.values() if p["netName"] == bulk), None)
            if port is None:
                raise ValueError(f"{item['reference']}: draw the bulk connection before Aether import")
            geometry["localBulkLabels"].append(dict(reference=item["reference"], netName=bulk,
                                                     pinName="B", name=port["name"], direction=port["direction"]))
    return cell

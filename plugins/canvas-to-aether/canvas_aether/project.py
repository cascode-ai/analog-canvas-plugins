"""Select one Cell with the released local Canvas MCP exporter."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def export_cell(project, document):
    mcp = os.environ.get("CANVAS_MCP")
    if not mcp:
        raise ValueError("Set CANVAS_MCP to the released analog-canvas-mcp.mjs entry point")
    with tempfile.TemporaryDirectory() as folder:
        workspace = Path(folder)
        shutil.copyfile(project, workspace / "project.icproj.json")
        output = workspace / "source.json"
        request = {"artifact": "eda-source", "documentId": document, "outputPath": str(output)}
        try:
            result = subprocess.run(
                ["node", mcp, "--local", folder, "--http", "export_file"],
                input=json.dumps(request), capture_output=True, encoding="utf-8", timeout=300,
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError("Canvas export_file timed out") from error
        if result.returncode:
            raise RuntimeError(f"Canvas export_file failed: {(result.stderr or result.stdout).strip()}")
        response = json.loads(result.stdout)
        answer = json.loads(response["content"][0]["text"])
        if response.get("isError") or not answer.get("ok") or not output.is_file():
            raise RuntimeError(f"Canvas could not export eda-source for {document}: {answer}")
        source = json.loads(output.read_text(encoding="utf-8"))
        cells = source.get("circuits", [])
        if len(cells) != 1 or cells[0].get("sourceDocumentId") != document:
            raise ValueError(f"Canvas returned a different Cell than requested: {document}")
        return source

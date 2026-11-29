"""Print the SPICE netlist of a Canvas Project file, read by the Canvas MCP in local mode.

Usage: python canvas_netlist.py <project.icproj.json>

CANVAS_MCP names the Canvas MCP entry point (bin/analog-canvas-mcp.mjs) and
ANALOG_CANVAS_HEADLESS its headless bundle, both from one Canvas MCP release.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def read_netlist(project_file):
    """Return the netlist of the Project's top Cell as SPICE text."""
    with tempfile.TemporaryDirectory() as workspace:
        shutil.copyfile(project_file, Path(workspace) / "project.icproj.json")
        completed = subprocess.run(
            ["node", os.environ["CANVAS_MCP"], "--local", workspace, "--http", "netlist_code"],
            input=json.dumps({"action": "read"}),
            capture_output=True,
            text=True,
            check=True,
            timeout=300,
        )
    answer = json.loads(json.loads(completed.stdout)["content"][0]["text"])
    if not answer.get("ok"):
        raise RuntimeError(f"Canvas MCP refused to read the netlist: {answer.get('error', answer)}")
    return answer["netlist"]["text"]


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    print(read_netlist(sys.argv[1]), end="")

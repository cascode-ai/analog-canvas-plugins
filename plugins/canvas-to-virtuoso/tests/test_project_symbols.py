"""Exercise the shipped symbol compiler with an authored child and ordered bus."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from build_project_symbols import readback_offsets


PLUGIN = Path(__file__).resolve().parents[1]


class SymbolCompilerTest(unittest.TestCase):
    def test_public_command_writes_new_cell_and_independent_readback_programs(self):
        members = [{"id": "lo", "name": "B<0>"}, {"id": "hi", "name": "B<1>"}]
        port = {"id": "b", "name": "B<0:1>", "direction": "input"}
        drawing = {"viewBox": {"x": -2, "y": -2, "width": 4, "height": 4},
                   "pins": [{"name": "landing", "at": [2, -1], "direction": "east"}],
                   "primitives": [{"kind": "line", "from": [0, 0], "to": [2, -1]}]}
        project = {"documents": [
            {"id": "parent", "instances": [{"id": "i", "type": "block",
                                           "target": {"kind": "subcircuit", "childDocumentId": "child"}}]},
            {"id": "child", "name": "custom", "netlist": {"terminals": [{**port, "signal": {"members": members}}]},
             "presentation": {"cellSymbol": {"artwork": {"symbol": drawing,
                 "terminals": [{"terminalId": "b", "pinName": "landing"}]}}}}]}
        project["documents"][0]["name"] = "top"
        projection = {"schema": "analog-canvas-eda-source-v3", "circuits": [{
            "sourceDocumentId": "child", "cellName": "custom", "ports": [{**port, "members": members}]}]}
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for name, value in (("project.json", project), ("child.json", projection)):
                (root / name).write_text(json.dumps(value))
            command = [sys.executable, str(PLUGIN / "build_project_symbols.py"), "project.json",
                       "--eda", "child.json", "--library", "scratch", "--grid-unit", "0.5",
                       "--source-scale-in-grid-units", "2", "--out", "symbols"]
            subprocess.run(command, cwd=root, check=True, capture_output=True)
            stage = root / "symbols"
            create = (stage / "create-project-symbols.il").read_text()
            self.assertLess(create.index("Target child Cell already exists"), create.index("dbOpenCellViewByType"))
            self.assertIn("CDF terminal order changed", (stage / "read-project-symbols.il").read_text())
            log = "VB_PROJECT_PIN custom|B<0:1>|2|1|(B<0> B<1>)"
            (root / "reopen.log").write_text(log)
            subprocess.run(command + ["--plan-only", "--readback-log", "reopen.log"], cwd=root, check=True,
                           capture_output=True)
            self.assertEqual(json.loads((stage / "child-pin-offsets.json").read_text()), {"custom": {"B<0:1>": [4, 2]}})
            plan = json.loads((stage / "child-symbols.plan.json").read_text())
            for x in ("3", "nan", "inf"):
                with self.subTest(x=x), self.assertRaisesRegex(ValueError, "position differs"):
                    readback_offsets(plan, log.replace("|2|", f"|{x}|"))

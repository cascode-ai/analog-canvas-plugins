"""Exercise the shipped symbol compiler with an authored child and ordered bus."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from build_project_symbols import readback_offsets, symbol_plan, emit_create, emit_readback


PLUGIN = Path(__file__).resolve().parents[1]


class SymbolCompilerTest(unittest.TestCase):
    def test_symbol_plan_writes_new_cell_and_independent_readback_programs(self):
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
            plan = symbol_plan(project, {"child": projection["circuits"][0]}, "scratch", 0.5, 2, json.dumps(project).encode())
            stage = root / "symbols"
            stage.mkdir()
            (stage / "create-project-symbols.il").write_text(emit_create(plan))
            (stage / "read-project-symbols.il").write_text(emit_readback(plan))
            create = (stage / "create-project-symbols.il").read_text()
            self.assertLess(create.index("Target child Cell already exists"), create.index("dbOpenCellViewByType"))
            self.assertIn("CDF terminal order changed", (stage / "read-project-symbols.il").read_text())
            log = "VB_PROJECT_PIN custom|B<0:1>|2|1|(B<0> B<1>)"
            (root / "reopen.log").write_text(log)
            self.assertEqual(readback_offsets(plan, log), {"custom": {"B<0:1>": [4, 2]}})

            for x in ("3", "nan", "inf"):
                with self.subTest(x=x), self.assertRaisesRegex(ValueError, "position differs"):
                    readback_offsets(plan, log.replace("|2|", f"|{x}|"))

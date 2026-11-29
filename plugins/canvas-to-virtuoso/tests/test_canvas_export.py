"""The plugin upgrade check exercises the public MCP exporter and the real Bridge planner."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


# Two INVD1 and a DFQD1 on their CDF terminal order, each master's offsets as
# its symbol draws them (y up).
STANDARD_CELLS = {
    "subcircuit:INVD1": {"library": "stdcells", "cell": "INVD1", "view": "symbol",
                         "pinOffsets": {"ZN": [20, 0], "I": [-20, 0], "VSS": [0, -20], "VDD": [0, 20]}},
    "subcircuit:DFQD1": {"library": "stdcells", "cell": "DFQD1", "view": "symbol",
                         "pinOffsets": {"D": [-40, 10], "CP": [-40, -10], "Q": [40, 0], "VDD": [0, 30],
                                        "VSS": [0, -30]}},
}


class CanvasExportTest(unittest.TestCase):
    def export(self, root, project):
        """The released Canvas MCP's eda-source for the Project's top Cell."""
        shutil.copyfile(HERE / project, root / "project.icproj.json")
        top = json.loads((HERE / project).read_text())["topDocumentId"]
        projection = root / "source.json"
        request = {"artifact": "eda-source", "documentId": top, "outputPath": str(projection)}
        exported = subprocess.run(
            ["node", os.environ["CANVAS_MCP"], "--local", str(root), "--http", "export_file"],
            input=json.dumps(request), capture_output=True, text=True, timeout=180,
        )
        self.assertEqual(exported.returncode, 0, exported.stderr or exported.stdout)
        self.assertTrue(projection.is_file(), exported.stdout)
        return projection

    def prepare(self, projection, mapping, bundle):
        return subprocess.run([sys.executable, str(HERE.parent / "prepare.py"), "--input", str(projection),
                               "--process-map", str(mapping), "--process", "demo", "--output", str(bundle)],
                              capture_output=True, text=True)

    def test_released_canvas_divider_prepares_for_virtuoso(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            projection = self.export(root, "divider.icproj.json")
            bundle = root / "bundle"
            prepared = self.prepare(projection, HERE / "demo-process.json", bundle)
            self.assertEqual(prepared.returncode, 0, prepared.stderr)
            manifest = json.loads((bundle / "schematic.json").read_text())
            circuit, = manifest["circuits"]
            connectivity = {part["reference"]: {pin["pinName"]: pin["netName"] for pin in part["nodes"]}
                            for part in circuit["instances"]}
            self.assertEqual(connectivity, {"R1": {"P": "in", "N": "out"},
                                           "R2": {"P": "out", "N": "VSS"},
                                           "V1": {"P": "in", "N": "VSS"}})
            r1 = next(part for part in circuit["instances"] if part["reference"] == "R1")
            self.assertEqual(r1["sourceParameters"]["value"], "1k")
            self.assertEqual(r1["sourcePosition"], {"x": 260, "y": 80})
            self.assertEqual(r1["sourcePinPositions"]["P"], {"x": 260, "y": 60})
            report = json.loads((bundle / "preflight.json").read_text())
            self.assertTrue(report["passed"])
            self.assertFalse(report["nativeImportPerformed"])
            self.assertEqual(report["circuits"][0]["devices"], 3)
            self.assertEqual(report["circuits"][0]["geometryAudit"]["afterViolationCount"], 0)

    def test_released_canvas_standard_cells_prepare_on_their_masters(self):
        # virtuoso-to-canvas 0.2.0-rc.1 converted this Project from the standard-cell snapshot of its
        # standard-cell-binding test: one declaration per OA master, in CDF terminal order, no body.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            projection = self.export(root, "standard-cells.icproj.json")
            missing = self.prepare(projection, HERE / "demo-process.json", root / "unmapped")
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("missing process-map devices subcircuit:DFQD1 (I2), subcircuit:INVD1 (I0, I1)",
                          missing.stderr)
            self.assertFalse((root / "unmapped").exists())

            mapping = json.loads((HERE / "demo-process.json").read_text())
            mapping["processes"]["demo"]["devices"].update(STANDARD_CELLS)
            (root / "map.json").write_text(json.dumps(mapping))
            bundle = root / "bundle"
            prepared = self.prepare(projection, root / "map.json", bundle)
            self.assertEqual(prepared.returncode, 0, prepared.stderr)
            manifest = json.loads((bundle / "schematic.json").read_text())
            circuit, = manifest["circuits"]
            calls = {part["reference"]: (part["deviceClass"], [(pin["pinName"], pin["netName"]) for pin in part["nodes"]])
                     for part in circuit["instances"]}
            self.assertEqual(calls, {
                "I0": ("subcircuit:INVD1", [("ZN", "B"), ("I", "A"), ("VSS", "VSS"), ("VDD", "VDD")]),
                "I1": ("subcircuit:INVD1", [("ZN", "D"), ("I", "B"), ("VSS", "VSS"), ("VDD", "VDD")]),
                "I2": ("subcircuit:DFQD1", [("D", "D"), ("CP", "CLK"), ("Q", "Q"), ("VDD", "VDD"), ("VSS", "VSS")]),
            })
            report = json.loads((bundle / "preflight.json").read_text())
            self.assertTrue(report["passed"])
            self.assertEqual(report["circuits"][0]["devices"], 3)
            self.assertEqual(report["circuits"][0]["geometryAudit"]["afterViolationCount"], 0)

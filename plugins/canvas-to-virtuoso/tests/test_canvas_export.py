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


class CanvasExportTest(unittest.TestCase):
    def test_released_canvas_divider_prepares_for_virtuoso(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copyfile(HERE / "divider.icproj.json", root / "project.icproj.json")
            projection = root / "source.json"
            request = {"artifact": "eda-source", "documentId": "main", "outputPath": str(projection)}
            exported = subprocess.run(
                ["node", os.environ["CANVAS_MCP"], "--local", directory, "--http", "export_file"],
                input=json.dumps(request), capture_output=True, text=True, timeout=180,
            )
            self.assertEqual(exported.returncode, 0, exported.stderr or exported.stdout)
            self.assertTrue(projection.is_file(), exported.stdout)
            bundle = root / "bundle"
            subprocess.run([sys.executable, str(HERE.parent / "prepare.py"), "--input", str(projection),
                            "--process-map", str(HERE / "demo-process.json"), "--process", "demo",
                            "--output", str(bundle)], check=True)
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

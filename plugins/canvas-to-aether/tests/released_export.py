"""Release gate: exercise the actual pinned MCP, including a non-top Cell."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ReleasedExport(unittest.TestCase):
    def test_rejects_per_cell_source(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "plan.json"
            result = subprocess.run([sys.executable, str(ROOT / "prepare.py"), "--source",
                str(ROOT / "tests/fixtures/eda-source.json"), "--library", "smoke", "--output", str(output)],
                capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(output.exists())

    def test_prepares_non_top_divider(self):
        project = json.loads((ROOT / "tests/fixtures/divider.icproj.json").read_text(encoding="utf-8"))
        child = copy.deepcopy(project["documents"][0])
        child.update(id="child-divider", name="selected_divider")
        child["netlist"]["name"] = child["name"]
        child.pop("sourceBinding", None)
        project["documents"].append(child)
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            input_path = work / "two-cells.icproj.json"
            input_path.write_text(json.dumps(project), encoding="utf-8")
            output = work / "plan.json"
            run = subprocess.run(
                [sys.executable, "-B", str(ROOT / "prepare.py"), "--project", str(input_path),
                 "--document", child["id"], "--library", "smoke", "--output", str(output)],
                capture_output=True, text=True, timeout=320,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            cell, = json.loads(output.read_text(encoding="utf-8"))["circuits"]
            self.assertEqual((cell["sourceDocumentId"], cell["cellName"]), (child["id"], child["name"]))
            devices = {i["reference"]: i for i in cell["instances"]}
            self.assertEqual(set(devices), {"R1", "R2", "V1"})
            self.assertEqual(devices["R1"]["targetCell"], "res")
            self.assertEqual({n["pinName"]: n["netName"] for n in devices["R1"]["nodes"]},
                             {"P": "in", "N": "out"})


if __name__ == "__main__":
    unittest.main()

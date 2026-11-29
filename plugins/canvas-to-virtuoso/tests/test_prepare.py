"""Canvas exports one Cell per eda-source file; preparation combines them for a batch."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from test_virtuoso import process_map, source_projection

PREPARE = Path(__file__).resolve().parent.parent / "prepare.py"


def cell(name):
    projection = source_projection()
    projection["circuits"][0]["cellName"] = name
    return projection


class PrepareTest(unittest.TestCase):
    def prepare(self, root, *sources):
        inputs = []
        for index, source in enumerate(sources):
            path = root / f"cell-{index}.json"
            path.write_text(json.dumps(source))
            inputs += ["--input", str(path)]
        (root / "map.json").write_text(json.dumps(process_map()))
        return subprocess.run([sys.executable, str(PREPARE), *inputs, "--process-map", str(root / "map.json"),
                               "--process", "demo", "--output", str(root / "bundle")],
                              capture_output=True, text=True)

    def test_each_exported_cell_joins_one_batch_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.prepare(root, cell("ota"), cell("bias"))
            self.assertEqual(run.returncode, 0, run.stderr)
            manifest = json.loads((root / "bundle/schematic.json").read_text())
            report = json.loads((root / "bundle/preflight.json").read_text())
        self.assertEqual([c["cellName"] for c in manifest["circuits"]], ["ota", "bias"])
        self.assertEqual([c["cellName"] for c in report["circuits"]], ["ota", "bias"])

    def test_repeated_cell_and_foreign_format_write_nothing(self):
        hes = copy.deepcopy(cell("bias"))
        hes["schema"] = "analog-canvas-hes-pyaether-import-v8"
        for sources, message in (((cell("ota"), cell("ota")), "more than one input: ota"),
                                 ((cell("ota"), hes), "expected a Canvas analog-canvas-eda-source-v1")):
            with self.subTest(message=message), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                run = self.prepare(root, *sources)
                self.assertEqual(run.returncode, 2)
                self.assertIn(message, run.stderr)
                self.assertFalse((root / "bundle").exists())

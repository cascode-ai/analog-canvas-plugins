"""The command accepts only Projects."""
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
    projection["schema"] = "analog-canvas-eda-source-v2"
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

    def test_rejects_per_cell_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.prepare(root, cell("ota"))
            self.assertNotEqual(run.returncode, 0)
            self.assertFalse((root / "bundle").exists())

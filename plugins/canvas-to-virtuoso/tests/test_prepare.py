"""Canvas exports one Cell per eda-source file; preparation combines them for a batch."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from test_virtuoso import call_projection, process_map, source_projection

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

    def test_repeated_port_annotations_do_not_become_overlapping_pins(self):
        source = cell("divider")
        circuit = source["circuits"][0]
        geometry = circuit["sourceGeometry"]

        def point(x, y):
            return {"x": x, "y": y}

        def occurrence(identifier, name, x, y):
            return {"occurrenceId": identifier, "name": name, "netName": name, "direction": "input",
                    "sourcePosition": point(x, y), "sourceTransform": {"rotation": 0, "mirror": "none"}}

        circuit["ports"] = [{"name": name, "netName": name, "direction": "input"} for name in "DGS"]
        geometry["portOccurrences"] = [
            occurrence("drawn-D", "D", 25, 30), occurrence("drawn-G", "G", 25, 40),
            occurrence("label-D", "D", 60, 30), occurrence("label-G", "G", 60, 30),
            occurrence("label-S", "S", 65, 60), occurrence("wired-G", "G", 65, 40),
            occurrence("anchored-G", "G", 70, 55),
        ]
        geometry["junctions"] = [{"id": "joint-G", "netName": "G", "sourcePosition": point(60, 55)}]
        geometry["annotationStubs"] = [
            {"annotationId": "label-D", "netName": "D", "start": point(40, 30), "end": point(60, 30)},
            {"annotationId": "label-G", "netName": "G", "start": point(60, 40), "end": point(60, 30)},
            {"annotationId": "label-S", "netName": "S", "start": point(40, 60), "end": point(65, 60)},
            {"annotationId": "wired-G", "netName": "G", "start": point(60, 40), "end": point(65, 40)},
            {"annotationId": "anchored-G", "netName": "G", "anchorJunctionId": "joint-G",
             "start": point(60, 55), "end": point(70, 55)},
        ]
        geometry["routes"] = [{"id": "wire-G", "netName": "G",
                               "start": {"kind": "terminal", "instanceId": "drawn-G", "pinName": "G",
                                         "sourcePoint": point(25, 40)},
                               "steps": [{"kind": "terminal", "instanceId": "wired-G", "pinName": "G",
                                          "sourcePoint": point(65, 40)}]}]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.prepare(root, source)
            self.assertEqual(run.returncode, 0, run.stderr)
            prepared = json.loads((root / "bundle/schematic.json").read_text())["circuits"][0]
        self.assertEqual([p["name"] for p in prepared["ports"]], ["D", "G", "S"])
        geometry = prepared["sourceGeometry"]
        self.assertEqual([p["occurrenceId"] for p in geometry["portOccurrences"]],
                         ["drawn-D", "drawn-G", "label-S", "wired-G", "anchored-G"])
        self.assertEqual([stub["annotationId"] for stub in geometry["annotationStubs"]],
                         ["label-S", "wired-G", "anchored-G"])
        self.assertEqual(geometry["routes"][0]["steps"][0]["kind"], "port")


    def test_every_cells_unmapped_devices_are_named_at_once(self):
        calls = call_projection()
        calls["circuits"][0]["cellName"] = "logic"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.prepare(root, calls, cell("ota"))
            self.assertEqual(run.returncode, 2)
            self.assertIn("logic: missing process-map devices subcircuit:DFQD1 (I1), subcircuit:INVD1 (I0), "
                          "subcircuit:buffer (X1)", run.stderr)
            self.assertFalse((root / "bundle").exists())
        mos = cell("bias")
        mos["circuits"][0]["instances"][0]["kind"] = "pmos"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = self.prepare(root, calls, mos)
            self.assertIn("logic: missing process-map devices", run.stderr)
            self.assertIn("; bias: missing process-map devices pmos (M1)", run.stderr)

    def test_repeated_cell_and_foreign_format_write_nothing(self):
        hes = copy.deepcopy(cell("bias"))
        hes["schema"] = "analog-canvas-hes-pyaether-import-v8"
        older = copy.deepcopy(cell("bias"))
        older["schema"] = "analog-canvas-eda-source-v1"
        for sources, message in (((cell("ota"), cell("ota")), "more than one input: ota"),
                                 ((cell("ota"), hes), "expected a Canvas analog-canvas-eda-source-v2"),
                                 ((cell("ota"), older), "expected a Canvas analog-canvas-eda-source-v2")):
            with self.subTest(message=message), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                run = self.prepare(root, *sources)
                self.assertEqual(run.returncode, 2)
                self.assertIn(message, run.stderr)
                self.assertFalse((root / "bundle").exists())

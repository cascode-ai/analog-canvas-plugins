import json
import unittest
from pathlib import Path

from canvas_aether.prepare import prepare
from canvas_aether.project import scalar_cell
from canvas_aether.geometry import build_layout, planned_wire_segments

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


class ConversionTest(unittest.TestCase):
    def setUp(self):
        self.source = read(FIXTURES / "eda-source.json")
        self.profile = read(ROOT / "hes.json")

    def test_hidden_body_uses_the_resolved_source_or_port(self):
        def project_body(net):
            return scalar_cell({
                "instanceGroups": [], "nets": [{"id": k, "netlistName": k} for k in ("s", "rail")],
                "ports": [{"id": "p", "members": [{"netId": "rail"}], "name": "VSS", "direction": "inout"}],
                "sourceGeometry": {key: [] for key in (
                    "portOccurrences", "internalNetMarkers", "junctions", "routes", "contacts", "unrouted")},
                "instances": [{"id": "mos", "deviceClass": "mos", "reference": "M1", "nodes": [
                    {"pinName": pin, "sourcePinName": pin, "netId": name, "sourcePoint": {"x": 1, "y": 1}}
                    for pin, name in (("S", "s"), ("B", net))]}],
            })["sourceGeometry"]

        self.assertEqual(project_body("s")["localBulkShorts"][0]["reference"], "M1")
        self.assertEqual(project_body("rail")["localBulkLabels"][0]["name"], "VSS")

    def test_matches_legacy_ota_and_rlc_outputs(self):
        result = prepare(self.source, self.profile, "acceptance")
        actual = []
        for cell in result["circuits"]:
            layout = build_layout(cell)
            actual.append({
                "name": cell["cellName"], "nets": cell["nets"],
                "instances": [[i["reference"], i["targetLibrary"], i["targetCell"],
                               i["nodes"], i["parameterPlan"]] for i in cell["instances"]],
                "placements": layout["placements"], "orientations": layout["orientations"],
                "ports": layout["ports"], "segments": list(planned_wire_segments(layout)),
            })
        self.assertEqual(json.loads(json.dumps(actual)), read(FIXTURES / "hes-expected.json"))

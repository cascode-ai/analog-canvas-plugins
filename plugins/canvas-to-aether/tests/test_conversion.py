import json
import unittest
from pathlib import Path

from canvas_aether.prepare import prepare
from canvas_aether.geometry import build_layout, planned_wire_segments

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


class ConversionTest(unittest.TestCase):
    def setUp(self):
        self.source = read(FIXTURES / "eda-source.json")
        self.profile = read(ROOT / "hes.json")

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

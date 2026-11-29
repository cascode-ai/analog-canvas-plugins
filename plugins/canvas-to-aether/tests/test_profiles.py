import copy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from types import SimpleNamespace

from canvas_aether.import_plan import execute, selected_cells
from canvas_aether.readback import saved_master
from canvas_aether.prepare import prepare, read_json
from canvas_aether.values import number

ROOT = Path(__file__).resolve().parents[1]


class ProfileAndBatchTest(unittest.TestCase):
    def setUp(self):
        self.source = read_json(ROOT / "tests/fixtures/eda-source.json")
        self.profile = read_json(ROOT / "hes.json")

    def plan(self):
        return prepare(self.source, self.profile, "converted")

    def test_other_pdk_model_needs_an_explicit_mapping(self):
        item = next(i for i in self.source["circuits"][0]["instances"] if i["reference"] == "M5")
        item["sourceTarget"] = "sky130_fd_pr__nfet_01v8"
        with self.assertRaisesRegex(ValueError, "M5: missing device mapping for nmos sky130_fd_pr__nfet_01v8"):
            self.plan()
        explicit = copy.deepcopy(self.profile["devices"]["nmos"])
        del explicit["models"]
        self.profile["devices"]["nmos:sky130_fd_pr__nfet_01v8"] = explicit
        mapped = next(i for i in self.plan()["circuits"][0]["instances"] if i["reference"] == "M5")
        self.assertEqual(mapped["targetCell"], "n_mos_a")

    def test_custom_model_param_and_bulk_contacts(self):
        dev = self.profile["devices"]["nmos"]
        custom = copy.deepcopy(dev)
        custom.update(master="demo/nfet", models=["special"])
        custom["pins"].update(B="body", S="source")
        for old, new in (("B", "body"), ("S", "source")):
            custom["pinOffsets"][new] = custom["pinOffsets"].pop(old)
        custom["outputs"].append({"field": "width_um", "source": "w", "scale": "1meg"})
        self.profile["devices"]["nmos:special"] = custom
        self.profile["cellNames"] = {"document-main": "mos_demo"}
        item = next(i for i in self.source["circuits"][0]["instances"] if i["reference"] == "M5")
        item["sourceTarget"] = "special"
        cell = self.plan()["circuits"][0]
        mapped = next(i for i in cell["instances"] if i["reference"] == "M5")
        self.assertEqual((cell["cellName"], mapped["targetLibrary"], mapped["targetCell"]),
                         ("mos_demo", "demo", "nfet"))
        self.assertIn("width_um", mapped["parameterPlan"]["expected"])
        short, = cell["sourceGeometry"]["localBulkShorts"]
        self.assertEqual((short["bulkPinName"], short["sourcePinName"]), ("body", "source"))

    def test_unmapped_model_and_unknown_parameter_identify_reference(self):
        self.source["circuits"][0]["instances"][0]["sourceTarget"] = "unmapped"
        self.source["circuits"][1]["instances"][0]["sourceParameters"]["unmapped"] = "7"
        with self.assertRaises(ValueError) as failed:
            self.plan()
        self.assertIn("ota/M1: missing device mapping", str(failed.exception))
        self.assertIn("unmapped source parameters: unmapped", str(failed.exception))

    def test_typo_in_output_and_physical_unit(self):
        self.profile["devices"]["nmos"]["outputs"][0]["chek"] = False
        with self.assertRaisesRegex(ValueError, "chek"):
            self.plan()
        self.assertEqual(number("1A", quantity="current"), 1)
        self.assertEqual(number("1F", quantity="capacitance"), 1)

    def test_no_replay_after_failed_readback(self):
        plan = self.plan()
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            evidence = parent / "results"
            backend = Mock(library_parent=parent, library="converted", technology="hes")
            backend.import_one.return_value = {"cellName": "ota"}
            backend.verify_one.return_value = {"passed": False}
            with patch("canvas_aether.import_plan.Aether", return_value=backend):
                with self.assertRaisesRegex(ValueError, "failed readback"):
                    execute(plan, [], parent, evidence, None)
                self.assertEqual(backend.preflight.call_count, 2)
                self.assertEqual(backend.import_one.call_count, 1)
                self.assertIn('"phase": "saved"', (evidence / "journal.jsonl").read_text())
                with self.assertRaises(FileExistsError):
                    execute(plan, [], parent, parent / "another-attempt", None)
                self.assertEqual(backend.open.call_count, 1)
            with self.assertRaisesRegex(ValueError, "unknown"):
                selected_cells(plan, ["absent"])

    def test_named_passive_requires_a_model_mapping(self):
        resistor = next(i for i in self.source["circuits"][1]["instances"] if i["deviceClass"] == "resistor")
        resistor.update(sourceTarget="poly_r", sourceInvocationKind="subcircuit")
        with self.assertRaisesRegex(ValueError, "missing device mapping for resistor poly_r"):
            self.plan()
        self.profile["devices"]["resistor:poly_r"] = dict(self.profile["devices"]["resistor"], master="pdk/poly")
        mapped = self.plan()["circuits"][1]["instances"]
        self.assertEqual(next(i for i in mapped if i["reference"] == resistor["reference"])["targetCell"], "poly")

    def test_late_malformed_cell_cannot_create_a_library(self):
        plan = self.plan()
        del plan["circuits"][-1]["instances"][0]["parameterPlan"]
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp)
            with self.assertRaisesRegex(ValueError, "invalid planned parameter"):
                execute(plan, [], parent, parent / "evidence", None)
            self.assertEqual(list(parent.iterdir()), [])

    def test_saved_master_requires_both_native_names(self):
        self.assertEqual(saved_master(SimpleNamespace(getLibName=lambda: "pdk", getCellName=lambda: "poly")),
                         ["pdk", "poly"])
        self.assertEqual(saved_master(SimpleNamespace(getMaster=lambda: SimpleNamespace(libName="pdk", cellName="mos"))),
                         ["pdk", "mos"])
        self.assertIsNone(saved_master(SimpleNamespace(cellName="poly")))

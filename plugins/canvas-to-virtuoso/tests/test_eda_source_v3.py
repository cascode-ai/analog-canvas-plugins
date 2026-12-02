"""Synthetic wire, Bridge planning, and public CLI regressions for v3."""

from copy import deepcopy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from bridge_v3 import BRIDGE_SCHEMA_V2, read_bindings, translate
from eda_source_v3 import assemble_cells
from virtuoso import Virtuoso, bridge_api, prepare_v3_manifest
from workflow import run_batch


ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures" / "eda-source-v3"


def fixture(name):
    return json.loads((FIXTURES / f"two-bit-{name}.eda-source.json").read_text(encoding="utf-8"))


def cell(source):
    return source["circuits"][0]


def assemble(parent, child):
    return assemble_cells([("parent.json", parent), ("child.json", child)])


def process_map():
    return {"schema": "virtuoso-bridge-process-map-v1", "gridUnit": 0.0625,
            "processes": {"demo": {"outputLibrary": "synthetic_work", "devices": {
                "subcircuit:vector_child": {"library": "synthetic_work", "cell": "vector_child",
                                            "view": "symbol", "pinOffsets": {"B<0:1>": [-50, 0]}}
            }}}}


def prepare_cli(root, parent, child, mapping):
    paths = {name: root / f"{name}.json" for name in ("parent", "child", "map")}
    for name, value in (("parent", parent), ("child", child), ("map", mapping)):
        paths[name].write_text(json.dumps(value), encoding="utf-8")
    return subprocess.run([sys.executable, str(ROOT.parent / "prepare.py"),
                           "--input", str(paths["parent"]), "--input", str(paths["child"]),
                           "--process-map", str(paths["map"]), "--process", "demo",
                           "--output", str(root / "bundle")], capture_output=True, text=True)


def route_endpoint(row, member=None):
    endpoint = {key: value for key, value in row.items() if key != "memberId"}
    if member is not None:
        endpoint["memberId"] = member
    return endpoint


def drawing_port(row):
    return next(point for point in row["endpoints"] if point["kind"] == "port")


class EdaSourceV3Test(unittest.TestCase):
    def setUp(self):
        self.parent, self.child = fixture("parent"), fixture("child")

    def test_prepare_cli_orders_parent_last_and_maps_bits_by_formal_id(self):
        # A reordered extraction row must not change the child's declared port order.
        cell(self.parent)["instances"][0]["nodes"].reverse()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = prepare_cli(root, self.parent, self.child, process_map())
            self.assertEqual(run.returncode, 0, run.stderr)
            manifest = json.loads((root / "bundle/schematic.json").read_text(encoding="utf-8"))
            report = json.loads((root / "bundle/preflight.json").read_text(encoding="utf-8"))
        expected = json.loads((FIXTURES / "expected-connectivity.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["schema"], BRIDGE_SCHEMA_V2)
        self.assertEqual([item["sourceDocumentId"] for item in manifest["circuits"]],
                         [expected["childDocumentId"], expected["parentDocumentId"]])
        call, = manifest["circuits"][1]["instances"]
        node, = call["nodes"]
        self.assertEqual(call["id"], expected["callId"])
        self.assertEqual(node["pinName"], "B<0:1>")
        self.assertEqual(node["netNames"], [lane["parent"]["name"] for lane in expected["lanes"]])
        self.assertEqual(manifest["circuits"][0]["ports"][0]["netNames"],
                         [lane["child"]["name"] for lane in expected["lanes"]])
        self.assertFalse(manifest["circuits"][1]["sourceGeometry"]["contacts"])
        self.assertTrue(report["passed"])
        self.assertFalse(report["nativeImportPerformed"])

    def test_invalid_width_and_wrong_generated_symbol_stop_before_bundle(self):
        parent = deepcopy(self.parent)
        cell(parent)["instances"][0]["nodes"].pop()
        bad_map = process_map()
        bad_map["processes"]["demo"]["devices"]["subcircuit:vector_child"]["cell"] = "another_cell"
        remapped_child = process_map()
        device = remapped_child["processes"]["demo"]["devices"]["subcircuit:vector_child"]
        device.update(pinMap={"B<0:1>": "B<1:0>"}, pinOffsets={"B<1:0>": [-50, 0]})
        cases = ((parent, process_map(), "parent.json", "call width"),
                 (self.parent, bad_map, "vector_parent/X1", "must target child symbol"),
                 (self.parent, remapped_child, "vector_parent/X1", "may not rename generated child pins"))
        for source, mapping, path, problem in cases:
            with self.subTest(problem=problem), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                run = prepare_cli(root, source, self.child, mapping)
                self.assertEqual(run.returncode, 2)
                self.assertIn(path, run.stderr)
                self.assertIn(problem, run.stderr)
                self.assertFalse((root / "bundle").exists())

    def test_missing_child_and_cycle_report_document_locations(self):
        with self.assertRaisesRegex(ValueError, "parent.json: vector_parent.*missing child export 'child'"):
            assemble_cells([("parent.json", self.parent)])
        call = deepcopy(cell(self.parent)["instances"][0])
        call.update(sourceSubcircuit={"kind": "cell", "name": "vector_parent", "documentId": "parent"})
        for node, port in zip(call["nodes"], cell(self.parent)["ports"][0]["members"]):
            node.update(netId="child-net-0", terminal={"id": "parent-port", "name": "A<1:0>", "memberId": port["id"]})
        cell(self.child)["instances"] = [call]
        with self.assertRaisesRegex(ValueError, "cycle: .*parent.json: vector_parent.*child.json: vector_child|"
                                                 "cycle: .*child.json: vector_child.*parent.json: vector_parent"):
            assemble(self.parent, self.child)

    def test_coincident_lanes_and_branch_aliases_keep_their_ids_and_scopes(self):
        source = cell(self.parent)
        high_net = next(net for net in source["nets"] if net["id"] == "parent-net-1")
        high_net["aliases"] = [{"name": "branch_high", "scope": "local"}]
        source["nets"].extend({"id": scope, "name": "CLK", "netlistName": "CLK", "scope": scope, "aliases": []}
                              for scope in ("local", "global"))
        geometry = source["sourceGeometry"]
        one, zero = geometry["unrouted"]
        lanes = []
        for i, row in enumerate((one, zero)):
            port = drawing_port(row)
            terminal = next(point for point in row["endpoints"] if point["kind"] == "terminal")
            lanes.append({"id": f"lane-{i}", "netId": row["netId"],
                          "startMemberId": port["memberId"], "endMemberId": terminal["memberId"]})
        start = drawing_port(one)
        end = next(point for point in one["endpoints"] if point["kind"] == "terminal")
        geometry["routes"].append({"id": "bus", "start": route_endpoint(start),
                                   "steps": [route_endpoint(end)], "members": lanes})
        for branch, row in zip(("high", "low"), (one, zero)):
            stop = {"x": 0, "y": 50 if branch == "high" else -50}
            geometry["junctions"].append({"id": branch, "netId": row["netId"], "sourcePoint": stop})
            geometry["routes"].append({"id": branch, "netId": row["netId"],
                                       "start": drawing_port(row),
                                       "steps": [{"kind": "junction", "junctionId": branch, "sourcePoint": stop}]})
        manifest = prepare_v3_manifest(assemble(self.parent, self.child), {})
        parent = manifest["circuits"][1]
        self.assertCountEqual(parent["nets"], ["A<1>", "A<0>", "CLK", "CLK!"])
        self.assertEqual(parent["netAliases"], {"A<1>": ["branch_high"]})
        bus, high, low = parent["sourceGeometry"]["routes"]
        self.assertEqual(bus["netNames"], ["A<1>", "A<0>"])
        self.assertEqual((high["netName"], low["netName"]), ("A<1>", "A<0>"))
        self.assertEqual(high["start"]["sourcePoint"], low["start"]["sourcePoint"])
        geometry["routes"][0]["members"][0]["endMemberId"] = "child-bit-1"
        with self.assertRaisesRegex(ValueError, r"routes\[bus\].*expected 'parent-net-1'"):
            assemble(self.parent, self.child)

    def test_internal_marker_resolves_to_named_junction_before_oa(self):
        source = cell(self.parent)
        source["nets"].append({"id": "internal", "name": "PWR", "netlistName": "PWR",
                               "scope": "global", "aliases": []})
        drawing = source["sourceGeometry"]
        point, stop = {"x": 0, "y": -50}, {"x": 100, "y": -50}
        drawing["internalNetMarkers"] = [{"occurrenceId": "power", "sourceSymbolId": "supply",
                                          "sourcePoint": point, "netId": "internal",
                                          "sourceTransform": {"rotation": 0, "mirror": "none"}}]
        drawing["junctions"].append({"id": "marker:power", "netId": "internal", "sourcePoint": stop})
        drawing["routes"].append({"id": "internal-wire", "netId": "internal",
                                  "start": {"kind": "port", "occurrenceId": "power", "sourcePoint": point},
                                  "steps": [{"kind": "junction", "junctionId": "marker:power", "sourcePoint": stop}]})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = prepare_cli(root, self.parent, self.child, process_map())
            self.assertEqual(run.returncode, 0, run.stderr)
            manifest = json.loads((root / "bundle/schematic.json").read_text(encoding="utf-8"))
        parent = manifest["circuits"][1]
        geometry = parent["sourceGeometry"]
        route, = geometry["routes"]
        converted = next(row for row in geometry["junctions"] if row["id"] == route["start"]["junctionId"])
        self.assertEqual((route["start"]["kind"], route["netName"]), ("junction", "PWR!"))
        self.assertNotEqual(converted["id"], route["steps"][0]["junctionId"])
        self.assertEqual((converted["netName"], converted["sourcePosition"]), ("PWR!", point))
        self.assertEqual(len(parent["ports"]), 1)
        drawing["internalNetMarkers"][0]["netId"] = "parent-net-0"
        with self.assertRaisesRegex(ValueError, r"routes\[internal-wire\].start.*expected 'internal'"):
            assemble(self.parent, self.child)

    def test_formal_ports_sharing_a_contact_preserve_target_pins_and_selected_member(self):
        source = cell(self.parent)
        point = {"x": 250, "y": 0}
        for name in ("P", "Q"):
            member = f"child-{name}"
            child_port = cell(self.child)["ports"][0]
            cell(self.child)["ports"].append({**child_port, "id": member, "name": name,
                                             "members": [{"id": member, "name": name, "netId": "child-net-0"}]})
            source["instances"][0]["nodes"].append({"pinName": name, "sourcePinName": "shared", "sourcePoint": point,
                                                    "netId": "parent-net-1", "terminal": {
                                                        "id": member, "name": name, "memberId": member}})
        drawing = source["sourceGeometry"]
        for route_id, member, y in (("selected", "child-Q", -100), ("common", None, 100)):
            stop = {"x": 250, "y": y}
            drawing["junctions"].append({"id": route_id, "netId": "parent-net-1", "sourcePoint": stop})
            endpoint = {"kind": "terminal", "instanceId": source["instances"][0]["id"],
                        "pinName": "shared", "sourcePoint": point}
            drawing["routes"].append({"id": route_id, "netId": "parent-net-1", "start": route_endpoint(endpoint, member),
                                      "steps": [{"kind": "junction", "junctionId": route_id, "sourcePoint": stop}]})
        cfg = process_map()
        cfg["processes"]["demo"]["devices"]["subcircuit:vector_child"]["pinOffsets"].update(P=[50, 0], Q=[0, 50])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = prepare_cli(root, self.parent, self.child, cfg)
            self.assertEqual(run.returncode, 0, run.stderr)
            manifest = json.loads((root / "bundle/schematic.json").read_text(encoding="utf-8"))
        parent = manifest["circuits"][1]
        nodes = {node["pinName"]: node for node in parent["instances"][0]["nodes"]}
        selected, common = parent["sourceGeometry"]["routes"]
        self.assertEqual(nodes["P"]["netName"], nodes["Q"]["netName"])
        self.assertNotEqual(nodes["P"]["sourcePinName"], nodes["Q"]["sourcePinName"])
        self.assertEqual(selected["start"]["pinName"], nodes["Q"]["sourcePinName"])
        self.assertEqual(common["start"]["pinName"], nodes["P"]["sourcePinName"])
        source["instances"][0]["nodes"][-1]["netId"] = "parent-net-0"
        drawing["routes"][0]["netId"] = drawing["junctions"][0]["netId"] = "parent-net-0"
        with self.assertRaisesRegex(ValueError, r"routes\[common\].start: select one terminal member"):
            assemble(self.parent, self.child)

    def add_array(self, label, references):
        source = cell(self.parent)
        members = []
        for offset, reference in enumerate(references):
            item = deepcopy(source["instances"][0])
            identity = f"{label}-{offset}"
            item.update(id=identity, reference=reference)
            if offset:
                item.update(sourcePosition=None, sourceTransform=None)
                for node in item["nodes"]:
                    node["sourcePoint"] = None
            source["instances"].append(item)
            members.append(identity)
        source["instanceGroups"].append({"id": label, "leaderId": members[0], "memberIds": members,
                                          "collapsed": True})
        return members

    def test_native_ranges_follow_order_and_keep_unplaced_members(self):
        down = self.add_array("down", ["XD<2>", "XD<1>"])
        up = self.add_array("up", ["XU<3>", "XU<4>"])
        manifest = prepare_v3_manifest(assemble(self.parent, self.child), {})
        parent = manifest["circuits"][1]
        self.assertEqual([(g["reference"], g["memberIds"]) for g in parent["instanceGroups"]],
                         [("XD<2:1>", down), ("XU<3:4>", up)])
        followers = [item for item in parent["instances"] if item["id"] in (down[1], up[1])]
        self.assertTrue(all(item["sourcePosition"] is None and item["sourceTransform"] is None
                            and item["nodes"][0]["sourcePoint"] is None for item in followers))
        cell(self.parent)["instances"][-1]["sourcePosition"] = {"x": 30, "y": 30}
        with self.assertRaisesRegex(ValueError, r"instances\[up-1\].sourceTransform"):
            assemble(self.parent, self.child)
        cell(self.parent)["instances"][-1]["sourcePosition"] = None
        cell(self.parent)["instances"][1]["nodes"][0]["sourcePoint"] = None
        with self.assertRaisesRegex(ValueError, r"instances\[down-0\].nodes\[0\].sourcePoint"):
            assemble(self.parent, self.child)

    def test_reverse_bindings_supply_original_member_names_in_group_order(self):
        members = self.add_array("original", ["X17", "X18"])
        rows = [{"instanceId": key, "sourceInstanceId": "source-array", "memberName": f"XI<{3-i}>",
                 "current": {"groupId": "original", "reference": reference}}
                for i, (key, reference) in enumerate(zip(members, ("X17", "X18")))]
        evidence = {"format": "virtuoso-reverse-bindings-v1",
                    "documents": [{"documentId": "parent", "resolved": rows[::-1]}]}
        prepared = translate(assemble(self.parent, self.child), read_bindings([("bindings.json", evidence)]))
        self.assertEqual(prepared["circuits"][1]["instanceGroups"][0]["reference"], "XI<3:2>")
        rows[0]["current"]["groupId"] = "a-different-group"
        with self.assertRaisesRegex(ValueError, "does not match the exported group"):
            translate(assemble(self.parent, self.child), read_bindings([("bindings.json", evidence)]))

    def test_reverse_binding_restores_matching_scalar_oa_reference(self):
        instance = self.parent["circuits"][0]["instances"][0]
        evidence = {"format": "virtuoso-reverse-bindings-v1", "documents": [{
            "documentId": "parent", "resolved": [
                {"instanceId": instance["id"], "sourceInstanceId": "source-id", "memberName": "I17",
                 "current": {"reference": instance["reference"], "groupId": None}}
            ],
        }]}
        bindings = read_bindings([("bindings.json", evidence)])
        result = translate(assemble(self.parent, self.child), bindings)
        restored = next(c for c in result["circuits"] if c["sourceDocumentId"] == "parent")
        self.assertEqual(restored["instances"][0]["reference"], "I17")
        self.assertNotEqual(instance["reference"], "I17")
        evidence["documents"][0]["resolved"][0]["current"]["reference"] = "stale"
        with self.assertRaisesRegex(ValueError, "does not match the exported scalar occurrence"):
            translate(assemble(self.parent, self.child), read_bindings([("bindings.json", evidence)]))

    def test_symbol_is_generated_and_audited_before_the_parent_is_saved(self):
        manifest = prepare_v3_manifest(assemble(self.parent, self.child), {})
        manifest["circuits"].reverse()
        client, events = Mock(), []
        backend = Virtuoso(manifest, process_map(), "demo", client=client)
        client.symbol.generate_from_schematic.side_effect = (
            lambda library, name, **kwargs: events.append(("symbol", library, name, kwargs)))

        def audit(_client, mapping, _processes):
            keys = mapping["processes"]["demo"]["devices"].keys()
            events.append(("audit", list(keys)))
            return []

        def native(_client, source, _mapping, _process, **kwargs):
            self.assertEqual(kwargs, {"verify": True, "overwrite": False})
            name = source["cellName"]
            events.append(("save", name))
            return source, {"cellName": name, "library": "synthetic_work", "verification": {"passed": True}}

        with tempfile.TemporaryDirectory() as directory, patch.object(
                bridge_api(), "validate_process_master_offsets", side_effect=audit), patch.object(
                bridge_api(), "import_manifest_circuit", side_effect=native):
            result = run_batch(backend.manifest["circuits"], backend, directory)
        self.assertTrue(result["passed"])
        self.assertEqual(events, [("audit", []), ("save", "vector_child"),
                                  ("symbol", "synthetic_work", "vector_child",
                                   {"symbol_view": "symbol", "overwrite": False}),
                                  ("audit", ["subcircuit:vector_child"]), ("save", "vector_parent")])

    def test_existing_child_symbol_is_audited_without_regeneration(self):
        manifest = prepare_v3_manifest(assemble(self.parent, self.child), {})
        cfg = process_map()
        cfg["processes"]["demo"]["existingChildSymbols"] = True
        client = Mock()
        backend = Virtuoso(manifest, cfg, "demo", client=client)
        with patch.object(bridge_api(), "validate_process_master_offsets") as audit:
            backend.open()
        audit_map = audit.call_args.args[1]["processes"]["demo"]
        self.assertEqual(set(audit_map["devices"]), {"subcircuit:vector_child"})
        child = backend.manifest["circuits"][0]
        backend.verify_one(child, {"cellName": "vector_child", "library": "synthetic_work",
                                   "verification": {"passed": True}})
        client.symbol.generate_from_schematic.assert_not_called()
        cfg["processes"]["demo"]["existingChildSymbols"] = "true"
        with self.assertRaisesRegex(ValueError, "existingChildSymbols must be a boolean"):
            Virtuoso(manifest, cfg, "demo", client=client)


if __name__ == "__main__":
    unittest.main()

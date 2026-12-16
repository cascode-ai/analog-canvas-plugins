"""Exercise Project parameter intent through the prepare command and Bridge planner."""

from copy import deepcopy
import os
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from virtuoso import Virtuoso


PLUGIN = Path(__file__).resolve().parents[1]
POINTS = {"D": (0, -10), "G": (-10, 0), "S": (0, 10), "B": (10, 0)}
TRANSFORM = {"rotation": 0, "mirror": "none"}
TARGET = {"kind": "model", "deviceClass": "mos", "name": "fixture_n"}


def projection(identities):
    return {"schema": "analog-canvas-eda-source-v3", "circuits": [{
        "sourceDocumentId": "demo-doc", "cellName": "fixture", "instanceGroups": [],
        "ports": [{"id": "supply", "name": "VSS", "sourceDirection": "generated-supply", "direction": "inout",
                   "members": [{"id": "supply", "name": "VSS", "netId": f"{identities[0]}-B"}]}],
        "instances": [{
            "id": identity, "reference": f"M{index}", "deviceClass": "mos", "kind": "nmos",
            "sourceTarget": "fixture_n", "sourceLengthUnit": "m",
            "sourcePosition": {"x": index * 200, "y": 0}, "sourceTransform": TRANSFORM,
            "sourceParameters": {"w": "1u", "l": "200n", "m": "1", "nf": "1"},
            "nodes": [{"pinName": pin, "sourcePinName": pin, "netId": f"{identity}-{pin}",
                       "sourcePoint": {"x": index * 200 + x, "y": y}} for pin, (x, y) in POINTS.items()],
        } for index, identity in enumerate(identities)],
        "nets": [{"id": f"{identity}-{pin}", "name": f"{identity}_{pin}", "netlistName": f"{identity}_{pin}",
                  "scope": "local", "aliases": []} for identity in identities for pin in POINTS],
        "sourceGeometry": {"bounds": {"minX": -30, "minY": -30, "maxX": 1000, "maxY": 30},
                           "portOccurrences": [], "internalNetMarkers": [], "junctions": [],
                           "routes": [], "contacts": [], "unrouted": [], "omitted": []},
    }]}


def make_project(params):
    parameter = lambda name, kind, value: {"name": name, "type": kind, "value": value}
    evidence = {"format": "virtuoso-cell-source-v1", "documentId": "demo-doc", "snapshot": {
        "format": "analog-agent.schematic", "schemaVersion": 1, "symbols": [], "instances": [{
            "id": "native", "name": "Moriginal", "library": "fixture_pdk", "cell": "nfet", "view": "symbol",
            "symbolId": "nmos", "terminals": [{"name": pin} for pin in POINTS],
            "properties": [parameter("multi", "string", "1"), parameter("flavor", "string", "fast"),
                           parameter("lvsIgnore", "boolean", "FALSE"), parameter("nlAction", "string", "ignore")],
            "effectiveCdfParameters": [parameter("segments", "string", "40"), parameter("derivedWidth", "string", "1u")],
        }],
    }, "instances": [{"instanceId": "imported", "sourceInstanceId": "native", "memberName": "Moriginal",
                       "pinMap": {pin: pin for pin in POINTS}, "canvasIdentity": {"symbolId": "nmos", "target": TARGET}}]}
    text = json.dumps(evidence, separators=(",", ":"))
    path = "virtuoso-source/" + hashlib.sha256(b'"demo-doc"').hexdigest() + ".json"
    return {"schemaVersion": 89, "documents": [{"id": "demo-doc", "name": "fixture", "instances": [
        {"id": identity, "type": "nmos", "target": TARGET, "parameters": values}
        for identity, values in params.items()
    ]}], "source": {"files": [{"path": path, "hash": hashlib.sha256(text.encode()).hexdigest(),
                                "content": {"encoding": "utf-8", "text": text}}]}}


def mapping():
    return {"schema": "virtuoso-bridge-process-map-v1", "gridUnit": 0.0625,
            "processes": {"fixture": {"outputLibrary": "new_work", "devices": {"nmos": {
                "library": "fixture_pdk", "cell": "nfet", "view": "symbol",
                "pinOffsets": {pin: [x, -y] for pin, (x, y) in POINTS.items()},
                "parameterMap": {"w": "width", "l": "length", "m": "multi", "nf": "segments"},
                "storedCdfParameters": ["multi", "flavor", "segments", "derivedWidth"],
            }}}}}


def run_prepare(root, project, cfg, projected=None):
    project_path, map_path, mcp = (root / name for name in ("project.icproj.json", "map.json", "mcp.mjs"))
    project_path.write_text(json.dumps(project), encoding="utf-8")
    map_path.write_text(json.dumps(cfg), encoding="utf-8")
    identities = [part["id"] for part in project["documents"][0]["instances"]]
    fixture = projection(identities) if projected is None else projected
    mcp.write_text('''import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
const request = JSON.parse(readFileSync(0, "utf8"));
const project = JSON.parse(readFileSync(join(process.argv[3], "project.icproj.json"), "utf8"));
if (request.artifact !== "eda-source-v3" || request.documentId !== project.documents[0].id) process.exit(1);
writeFileSync(request.outputPath, JSON.stringify(''' + json.dumps(fixture) + "));\n", encoding="utf-8")
    engine = root / "engine.mjs"
    engine.write_text("export {}")
    result = subprocess.run([sys.executable, str(PLUGIN / "prepare.py"), "--project", str(project_path),
                             "--canvas-mcp", str(mcp), "--process-map", str(map_path), "--process", "fixture",
                             "--output", str(root / "bundle")], capture_output=True, text=True, env={**os.environ, "ANALOG_CANVAS_HEADLESS": str(engine)})
    return result


class ProjectSourceTest(unittest.TestCase):
    def test_project_writes_only_authored_drivers_and_preserves_verified_exceptions(self):
        cases = ({"m": "3"}, {})
        for imported in cases:
            with self.subTest(imported=imported), TemporaryDirectory() as directory:
                root = Path(directory)
                project = make_project({"imported": imported, "explicit": {"m": "1", "nf": "2", "l": "200n"}, "new": {}})
                cfg = mapping()
                result = run_prepare(root, project, cfg)
                self.assertEqual(result.returncode, 0, result.stderr)
                bundle = root / "bundle"
                manifest = json.loads((bundle / "schematic.json").read_text(encoding="utf-8"))
                report = json.loads((bundle / "preflight.json").read_text(encoding="utf-8"))
                circuit, = manifest["circuits"]
                old, explicit, new = circuit["instances"]
                self.assertEqual(circuit["ports"][0]["sourceDirection"], "generated-supply")
                self.assertEqual(old["sourceParameters"], imported)
                self.assertEqual(old["reference"], "Moriginal")
                self.assertEqual(old["projectStoredProperties"], {
                    "nlAction": "ignore", "lvsIgnore": False, "cdf": {"flavor": "fast"},
                })
                self.assertEqual(explicit["sourceParameters"], {"m": "1", "nf": "2", "l": "2.00E-7"})
                self.assertTrue(explicit["persistMappedParameters"])
                self.assertFalse(new["persistMappedParameters"])
                self.assertEqual(new["sourceParameters"], {})
                self.assertFalse(report["nativeImportPerformed"])
                self.assertEqual([row["drivers"] for row in report["circuits"][0]["mosParameterWrites"]],
                                 [{"m": "multi"} if imported else {}, {"l": "length", "m": "multi", "nf": "segments"}, {}])
                backend = Virtuoso(bundle / "schematic.json", cfg, "fixture", client=Mock())
                backend.preflight(backend.manifest["circuits"][0])
                self.assertEqual(backend.process_map["processes"]["fixture"]["sourceInstanceProperties"],
                                 {"demo-doc": {"imported": old["projectStoredProperties"]}})
                cfg["processes"]["fixture"]["devices"]["nmos"]["library"] = "another_pdk"
                with self.assertRaisesRegex(ValueError, "target master for stored Project properties changed"):
                    Virtuoso(bundle / "schematic.json", cfg, "fixture", client=Mock())

    def test_compact_shared_mos_parameters_and_per_instance_replacements(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            design = make_project({"first": {}, "second": {}, "cleared": {}, "override": {"nf": "2"}})
            design["defaults"] = {"instancesByType": {"nmos": {"parameters": {"W": "8u", "L": "1u"}}}}
            for instance in design["documents"][0]["instances"][:2]:
                del instance["parameters"]
            result = run_prepare(root, design, mapping())
            self.assertEqual(result.returncode, 0, result.stderr)
            rows = json.loads((root / "bundle/schematic.json").read_text())["circuits"][0]["instances"]
            shared = {"w": "8E-6", "l": "1E-6"}
            self.assertEqual([row["sourceParameters"] for row in rows], [shared, shared, {}, {"nf": "2"}])

    def test_project_mos_driver_names_ignore_source_case_and_preserve_cdf_case(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            cfg = mapping()
            cfg["processes"]["fixture"]["devices"]["nmos"]["parameterMap"].update({"w": "GateWidth", "ng": "GateCount"})
            result = run_prepare(root, make_project({"new": {"W": "7u", "L": "200n", "NF": "3", "M": "1", "NG": "2"}}), cfg)
            self.assertEqual(result.returncode, 0, result.stderr)
            item, = json.loads((root / "bundle/schematic.json").read_text())["circuits"][0]["instances"]
            self.assertEqual(item["sourceParameters"], {"w": "7E-6", "l": "2.00E-7", "nf": "3", "m": "1", "ng": "2"})
            writes, = json.loads((root / "bundle/preflight.json").read_text())["circuits"][0]["mosParameterWrites"]
            self.assertEqual(writes["drivers"]["w"], "GateWidth")
            self.assertEqual(writes["drivers"]["ng"], "GateCount")

    def test_project_cdf_aliases_follow_current_driver_intent(self):
        cases = ((None, None, True), ("2", "2", True), ("2", "1", False),
                 ("2", None, False), (None, "1", False))
        for captured, authored, preserve_aliases in cases:
            with self.subTest(captured=captured, authored=authored), TemporaryDirectory() as directory:
                root = Path(directory)
                intent = {} if authored is None else {"m": authored}
                project = make_project({"imported": intent})
                evidence, = project["source"]["files"]
                envelope = json.loads(evidence["content"]["text"])
                occurrence, = envelope["snapshot"]["instances"]
                occurrence["properties"] = [{"name": name, "type": "string", "value": captured or "1"}
                                            for name in ("m", "multi")]
                if captured is not None:
                    occurrence["properties"].append({"name": "simM", "type": "string", "value": captured})
                text = json.dumps(envelope)
                evidence["content"]["text"] = text
                evidence["hash"] = hashlib.sha256(text.encode()).hexdigest()
                cfg = mapping()
                master = cfg["processes"]["fixture"]["devices"]["nmos"]
                master["parameterMap"]["m"] = "simM"
                master["storedCdfParameters"] = ["simM", "m", "multi"]
                master["storedCdfParameterDrivers"] = {"m": "simM", "multi": "simM"}
                result = run_prepare(root, project, cfg)
                self.assertEqual(result.returncode, 0, result.stderr)
                manifest = json.loads((root / "bundle/schematic.json").read_text(encoding="utf-8"))
                instance, = manifest["circuits"][0]["instances"]
                self.assertEqual(instance["sourceParameters"], intent)
                expected = dict.fromkeys(("m", "multi"), captured or "1") if preserve_aliases else {}
                self.assertEqual(instance.get("projectStoredProperties", {}).get("cdf", {}), expected)

    def test_invalid_checksum_or_outside_override_fails_before_creating_bundle(self):
        project = make_project({"imported": {}})
        modified = deepcopy(project)
        modified["source"]["files"][0]["hash"] = "0" * 64
        overrides = mapping()
        overrides["processes"]["fixture"]["devices"]["nmos"]["parameterOverrides"] = {"m": "1"}
        sidecar = mapping()
        sidecar["processes"]["fixture"]["sourceInstanceProperties"] = {"demo-doc": {"imported": {"lvsIgnore": True}}}
        for source, cfg, message in ((modified, mapping(), "source evidence checksum mismatch"),
                                     (project, overrides, "Remove parameterOverrides"),
                                     (project, sidecar, "verified Project manifest")):
            with self.subTest(message=message), TemporaryDirectory() as directory:
                root = Path(directory)
                result = run_prepare(root, source, cfg)
                self.assertEqual(result.returncode, 2)
                self.assertIn(message, result.stderr)
                self.assertFalse((root / "bundle").exists())

    def test_project_expression_reaches_cdf_without_spice_delimiters(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            project = make_project({"cap": {"value": "{unit_cap * 2}"}})
            project["source"]["files"].clear()
            part, = project["documents"][0]["instances"]
            part.update(type="capacitor", target={"kind": "primitive", "deviceClass": "capacitor"})
            source = projection(["cap"])
            instance, = source["circuits"][0]["instances"]
            instance.update(deviceClass="capacitor", sourceParameters=part["parameters"])
            instance["nodes"] = [dict(node, pinName=name, sourcePinName=name)
                                 for node, name in zip(instance["nodes"], ("P", "N"))]
            cfg = mapping()
            cfg["processes"]["fixture"]["devices"]["capacitor"] = {
                "library": "fixture_pdk", "cell": "capacitor", "pinOffsets": {"P": [0, 10], "N": [-10, 0]},
                "parameterMap": {"value": "c"},
            }
            result = run_prepare(root, project, cfg, source)
            self.assertEqual(result.returncode, 0, result.stderr)
            manifest = json.loads((root / "bundle/schematic.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["circuits"][0]["instances"][0]["sourceParameters"], {"value": "unit_cap * 2"})


if __name__ == "__main__":
    unittest.main()

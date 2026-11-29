import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fixture } from "./fixture.mjs";
import { canvas, root, withCanvas } from "./canvas.mjs";
import { convertDesign, loadCatalog } from "../dist/packages/virtuoso-import/adapter/index.js";
import { recordCellSource } from "../dist/packages/virtuoso-import/adapter/source-evidence.js";
import {
  readReverseBindings,
  checkBridgeDeviceKeys,
} from "../dist/packages/virtuoso-import/adapter/reverse-bindings.js";
const hash = (s) => createHash("sha256").update(s).digest("hex");
function evidence() {
  const snapshot = fixture(),
    documentId = "main";
  const instances = snapshot.instances.map((i) => ({
    instanceId: "part-" + i.id,
    sourceInstanceId: i.id,
    memberName: i.name,
    pinMap: { PLUS: "1", MINUS: "2" },
    canvasIdentity: { symbolId: "resistor", target: { kind: "primitive", deviceClass: "resistor" } },
  }));
  return { format: "virtuoso-cell-source-v1", documentId, snapshot, instances };
}
function project(ev = evidence()) {
  const text = JSON.stringify(ev),
    target = { kind: "primitive", deviceClass: "resistor" };
  return {
    schemaVersion: 87,
    topDocumentId: "main",
    defaults: { instancesByType: { resistor: { target, parameters: { value: "9k" } } } },
    source: {
      files: [
        {
          id: "original",
          path: "virtuoso-source/" + hash(JSON.stringify(ev.documentId)) + ".json",
          hash: hash(text),
          content: { encoding: "utf-8", text },
        },
      ],
    },
    componentDefinitions: [{ symbol: { id: "resistor", pins: [{ name: "1" }, { name: "2" }] } }],
    documents: [
      {
        id: "main",
        name: "edited",
        instances: [
          { id: "part-R1", type: "resistor", name: "R77", coordinate: [220, 95], parameters: { value: "33k" } },
          { id: "part-R2", type: "resistor", name: "R2", coordinate: [200, 100] },
        ],
        netlist: { terminals: [] },
      },
    ],
  };
}
test("source identity stays attached to an edited Canvas instance; active fields come from the Project", () => {
  const doc = readReverseBindings(project()).documents[0];
  assert.equal(doc.resolved.length, 2);
  const r = doc.resolved.find((i) => i.instanceId === "part-R1");
  assert.deepEqual(r.master, { library: "analogLib", cell: "res", view: "symbol" });
  assert.equal(r.memberName, "R1");
  assert.equal(r.current.reference, "R77");
  assert.deepEqual(r.current.coordinate, [220, 95]);
  assert.deepEqual(r.current.parameters, { value: "33k" });
  assert.deepEqual(r.canvasToSourcePins, { 1: "PLUS", 2: "MINUS" });
  assert.deepEqual(doc.unresolved, []);
  assert.deepEqual(doc.deleted, []);
});
test("added, deleted and same-ID replaced instances do not inherit historical masters", () => {
  const p = project();
  p.documents[0].instances = [
    {
      id: "part-R1",
      type: "resistor",
      name: "R1",
      target: { kind: "model", name: "unrelated", deviceClass: "resistor" },
    },
    { id: "new", type: "resistor", name: "R2" },
  ];
  const d = readReverseBindings(p).documents[0];
  assert.deepEqual(d.resolved, []);
  assert.deepEqual(
    d.deleted.map((i) => i.instanceId),
    ["part-R2"],
  );
  assert.deepEqual(d.unresolved.map((i) => i.reason).sort(), ["canvas-identity-changed", "no-source-binding"]);
});
test("an external definition renamed in place invalidates its old master despite identical terminal names and ID", () => {
  const e = evidence(),
    binding = { kind: "external-subcircuit", definitionId: "ext" };
  for (const row of e.instances)
    row.canvasIdentity = { symbolId: "pdk-art", target: binding, externalName: "original_model" };
  const p = project(e);
  p.externalSubcircuitDefinitions = [{ id: "ext", name: "original_model", terminals: [{ name: "1" }, { name: "2" }] }];
  for (const i of p.documents[0].instances) {
    i.type = "pdk-art";
    i.target = binding;
  }
  assert.equal(readReverseBindings(p).documents[0].resolved.length, 2);
  p.externalSubcircuitDefinitions[0].name = "new_model";
  assert.deepEqual(
    readReverseBindings(p).documents[0].unresolved.map((i) => i.reason),
    ["canvas-identity-changed", "canvas-identity-changed"],
  );
});
test("hash tampering and duplicate evidence for a document are refused", () => {
  const p = project();
  p.source.files[0].content.text += " ";
  assert.throws(() => readReverseBindings(p), /hash/i);
  const q = project();
  q.source.files.push({ ...q.source.files[0], id: "second" });
  assert.throws(() => readReverseBindings(q), /duplicate/i);
});
test("an OA port marker with no instTerms keeps the edited formal name, and changing its direction requires a new master decision", () => {
  const e = evidence(),
    src = e.snapshot.instances[0];
  src.cell = "ipin";
  src.terminals = [];
  e.snapshot.instances.splice(1);
  e.snapshot.nets.forEach((n) => (n.terminals = []));
  e.snapshot.shapes = [];
  e.snapshot.terminals = [
    {
      id: "old-formal",
      name: "INPUT",
      direction: "input",
      netId: "VIN",
      pins: [{ worldCenter: [0, 0], instanceId: src.id }],
    },
  ];
  e.instances = [
    {
      instanceId: "part-R1",
      sourceInstanceId: src.id,
      memberName: src.name,
      pinMap: {},
      canvasIdentity: { symbolId: "port", target: null },
    },
  ];
  const p = project(e);
  p.documents[0].instances = [{ id: "part-R1", type: "port" }];
  p.componentDefinitions = [{ symbol: { id: "port", pins: [{ name: "P" }] } }];
  const f = { id: "f", name: "NEW_INPUT", direction: "input", interfaceInstanceIds: ["part-R1"] };
  p.documents[0].netlist.terminals = [f];
  assert.deepEqual(readReverseBindings(p).documents[0].resolved[0].current.formal, {
    id: "f",
    name: "NEW_INPUT",
    direction: "input",
  });
  f.direction = "output";
  assert.equal(readReverseBindings(p).documents[0].unresolved[0].reason, "port-direction-changed");
});
test("a source-bearing project retains its bindings through the released MCP after a reference and value edit", async () => {
  const snapshot = fixture(),
    catalog = await loadCatalog({ root });
  const table = {
    version: 1,
    devices: { "analogLib/res": { symbol: "resistor", pins: { PLUS: "1", MINUS: "2" }, parameters: { r: "value" } } },
  };
  const converted = await convertDesign(snapshot, table, { runtime: { root }, canvas });
  for (const p of [converted.project, converted.canvasProject]) {
    const d = p.documents[0];
    const rows = snapshot.instances.map((src) => {
      const i = d.instances.find((i) => (i.name ?? i.reference) === src.name);
      return {
        instanceId: i.id,
        sourceInstanceId: src.id,
        memberName: src.name,
        pinMap: table.devices["analogLib/res"].pins,
      };
    });
    recordCellSource(p, d.id, snapshot, rows, d.instances);
    assert.equal(readReverseBindings(p, catalog).documents[0].resolved.length, 2);
  }
  const p = converted.canvasProject,
    original = p.documents[0].instances.find((i) => i.name === "R1");
  original.name = "R777";
  original.parameters = { value: "5k" };
  const dir = await mkdtemp(path.join(os.tmpdir(), "vtc-binding-check-"));
  try {
    const saved = path.join(dir, "verified.icproj.json");
    await withCanvas(p, [{ tool: "export_file", args: { artifact: "project", outputPath: saved } }]);
    const current = readReverseBindings(JSON.parse(await readFile(saved, "utf8")), catalog).documents[0];
    const r = current.resolved.find((i) => i.instanceId === original.id);
    assert.equal(r.current.reference, "R777");
    assert.deepEqual(r.current.parameters, { value: "5k" });
    assert.equal(r.master.cell, "res");
    assert.equal(r.memberName, "R1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("the Bridge process map can distinguish neither two OA masters with one device key nor conflicting pin maps", () => {
  const e = evidence();
  e.snapshot.instances[1].cell = "different_master";
  const b = readReverseBindings(project(e));
  const items = ["R1", "R2"].map((k) => ({
    id: "part-" + k,
    deviceClass: "resistor",
    sourceTarget: null,
    sourceInvocationKind: "primitive",
    nodes: [
      { sourcePinName: "1", pinName: "P", netName: "updated" },
      { sourcePinName: "2", pinName: "N", netName: "lo" },
    ],
  }));
  const projection = {
    schema: "analog-canvas-eda-source-v2",
    circuits: [{ cellName: "exported_alias", sourceDocumentId: "main", instances: items }],
  };
  const result = checkBridgeDeviceKeys(b, projection);
  assert.equal(result.conflicts[0].deviceKey, "resistor");
  assert.deepEqual(result.instances[0].bridgePins, { P: "PLUS", N: "MINUS" });
  assert.equal(result.deviceKeysCompatible, false);
  items[1].id = "part-from-some-other-export";
  const stale = checkBridgeDeviceKeys(b, projection);
  assert.ok(stale.unresolved.some((i) => i.reason === "no-matching-project-instance"));
  assert.ok(stale.unresolved.some((i) => i.reason === "not-in-projection" && i.instanceId === "part-R2"));
});
test("Bridge rejects stale polarity, class, invocation and model after matching a MOS instance and all four pins", () => {
  const e = evidence(),
    names = ["D", "G", "S", "B"],
    target = { kind: "model", deviceClass: "mos", name: "demo_n" };
  e.instances = e.instances.slice(0, 1);
  e.snapshot.instances = e.snapshot.instances.slice(0, 1);
  e.snapshot.shapes = [];
  e.snapshot.nets = [];
  const terminals = names.map((name) => ({ name, netId: null, pins: [] }));
  e.snapshot.symbols[0].terminals = terminals;
  e.snapshot.instances[0].terminals = terminals;
  e.instances[0].canvasIdentity = { symbolId: "nmos", target };
  e.instances[0].pinMap = Object.fromEntries(names.map((n) => [n, n]));
  const p = project(e);
  p.documents[0].instances = [{ id: "part-R1", type: "nmos", target }];
  p.componentDefinitions = [
    {
      symbol: { id: "nmos", pins: names.map((name) => ({ name })) },
      electrical: { deviceClass: "mos", mosBulkClass: "nmos" },
    },
  ];
  const b = readReverseBindings(p),
    part = {
      id: "part-R1",
      deviceClass: "mos",
      kind: "nmos",
      sourceTarget: "demo_n",
      sourceInvocationKind: "primitive",
      nodes: names.map((n) => ({ sourcePinName: n, pinName: n })),
    };
  const check = (override = {}) =>
    checkBridgeDeviceKeys(b, {
      schema: "analog-canvas-eda-source-v2",
      circuits: [{ sourceDocumentId: "main", cellName: "demo", instances: [{ ...part, ...override }] }],
    });
  assert.equal(check().deviceKeysCompatible, true);
  for (const override of [
    { kind: "pmos" },
    { deviceClass: "resistor" },
    { sourceTarget: "obsolete_n" },
    { sourceInvocationKind: "subcircuit" },
    { sourceTarget: undefined },
  ]) {
    const r = check(override);
    assert.equal(r.deviceKeysCompatible, false, JSON.stringify(override));
    assert.equal(r.instances.length, 0);
    assert.equal(r.unresolved.length, 1);
  }
  // The symbol and electrical definition contradict each other. Neither can justify a process key.
  p.componentDefinitions[0].electrical.mosBulkClass = "pmos";
  const unproven = checkBridgeDeviceKeys(readReverseBindings(p), {
    schema: "analog-canvas-eda-source-v2",
    circuits: [{ sourceDocumentId: "main", cellName: "demo", instances: [part] }],
  });
  assert.equal(unproven.deviceKeysCompatible, false);
  assert.equal(unproven.unresolved[0].reason, "current-mos-polarity-unverified");
});
test("a Cell call keys the master it was converted from, and a call of anything else does not", () => {
  const e = evidence(),
    target = { kind: "subcircuit", childDocumentId: "child" };
  e.instances = e.instances.slice(0, 1);
  e.instances[0].canvasIdentity = { symbolId: "block", target };
  const p = project(e);
  p.componentDefinitions.push({ symbol: { id: "block", pins: [{ name: "1" }, { name: "2" }] } });
  p.documents[0].instances = [{ id: "part-R1", type: "block", name: "X1", target }];
  // The call's pins are the called Cell's Pins.
  const pins = ["1", "2"].map((name) => ({ id: "pin-" + name, name, interfaceInstanceIds: [] }));
  p.documents.push({ id: "child", name: "divider", instances: [], netlist: { terminals: pins } });
  const b = readReverseBindings(p);
  const called = { kind: "cell", name: "divider", documentId: "child", terminals: ["1", "2"] };
  const call = {
    id: "part-R1",
    deviceClass: "subcircuit",
    sourceTarget: "divider",
    sourceInvocationKind: "subcircuit",
    sourceSubcircuit: called,
    nodes: [
      { sourcePinName: "1", pinName: "1" },
      { sourcePinName: "2", pinName: "2" },
    ],
  };
  const check = (override = {}) =>
    checkBridgeDeviceKeys(b, {
      schema: "analog-canvas-eda-source-v2",
      circuits: [{ sourceDocumentId: "main", cellName: "edited", instances: [{ ...call, ...override }] }],
    });
  const ok = check();
  assert.equal(ok.deviceKeysCompatible, true, JSON.stringify(ok.unresolved));
  assert.equal(ok.instances[0].deviceKey, "subcircuit:divider");
  assert.deepEqual(ok.instances[0].master, { library: "analogLib", cell: "res", view: "symbol" });
  assert.deepEqual(ok.instances[0].bridgePins, { 1: "PLUS", 2: "MINUS" });
  for (const override of [
    { sourceSubcircuit: { ...called, documentId: "another-cell" } },
    { sourceSubcircuit: { ...called, kind: "external", definitionId: "child" } },
    { sourceTarget: "renamed" },
    { sourceInvocationKind: "primitive" },
  ]) {
    const r = check(override);
    assert.equal(r.deviceKeysCompatible, false, JSON.stringify(override));
    assert.deepEqual(r.unresolved, [{ documentId: "main", instanceId: "part-R1", reason: "projected-target-mismatch" }]);
  }
});
test("CLI exposes unresolved bindings in a machine-readable offline bundle", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vtc-reverse-"));
  try {
    const input = path.join(root, "project.icproj.json");
    const out = path.join(root, "out");
    const p = project();
    p.documents[0].instances.push({ id: "added", type: "resistor", name: "R3" });
    await writeFile(input, JSON.stringify(p));
    const run = spawnSync(
      process.execPath,
      ["dist/packages/cli/src/main.js", "reverse-bindings", input, "--out", out],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(JSON.parse(run.stdout).status, "success_with_warnings");
    const r = JSON.parse(await readFile(path.join(out, "reverse-bindings.json"), "utf8"));
    assert.equal(r.documents[0].unresolved[0].instanceId, "added");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

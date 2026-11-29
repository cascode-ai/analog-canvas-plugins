import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";
import { canvas, root, withCanvas } from "./canvas.mjs";
import { convertDesign, convertNativeSnapshot } from "../dist/packages/virtuoso-import/adapter/index.js";
import { checkBridgeDeviceKeys, readReverseBindings } from "../dist/packages/virtuoso-import/adapter/reverse-bindings.js";
import { runLocal } from "../dist/packages/canvas-local/index.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const runtime = { root };
const empty = { version: 1, devices: {} };
// Synthetic standard cells: the symbol draws I, ZN, VDD, VSS while the CDF netlists ZN I VSS VDD.
const cells = {
  INVD1: { pins: [["I", -0.125, 0, "input"], ["ZN", 0.125, 0, "output"], ["VDD", 0, 0.125, "inputOutput"],
    ["VSS", 0, -0.125, "inputOutput"]], order: ["ZN", "I", "VSS", "VDD"] },
  DFQD1: { pins: [["D", -0.25, 0.0625, "input"], ["CP", -0.25, -0.0625, "input"], ["Q", 0.25, 0, "output"],
    ["VDD", 0, 0.1875, "inputOutput"], ["VSS", 0, -0.1875, "inputOutput"]], order: ["D", "CP", "Q", "VDD", "VSS"] },
};
function logic() {
  const s = fixture();
  const place = (id, cell, x, nets) => ({
    id, name: id, library: "stdcells", cell, view: "symbol", symbolId: cell + "-symbol",
    position: [x, 0], orientation: "R0", transform: [[x, 0], "R0", 1], arrayCount: 1,
    properties: [], effectiveCdfParameters: [],
    terminals: cells[cell].pins.map(([name, px, py, direction]) => ({ name, netId: nets[name] ?? name, direction,
      pins: [{ localCenter: [px, py], worldCenter: [px + x, py], instanceId: null }] })),
    simulationInfo: { status: "available", simulators: [{ name: "spectre", termOrder: cells[cell].order,
      componentName: null, modelName: null }] },
  });
  s.instances = [
    place("I0", "INVD1", 0, { I: "A", ZN: "B" }),
    place("I1", "INVD1", 1, { I: "B", ZN: "D" }),
    place("I2", "DFQD1", 2.5, { D: "D", CP: "CLK", Q: "Q" }),
  ];
  s.symbols = Object.keys(cells).map((cell) => ({
    id: cell + "-symbol",
    terminals: s.instances.find((i) => i.cell === cell).terminals.map((t) => ({ ...t, netId: null })),
    shapes: [{ id: "body", layer: "device", type: "rect", bbox: [[-0.1, -0.1], [0.1, 0.1]] }],
    bbox: [[-0.3, -0.2], [0.3, 0.2]],
  }));
  s.shapes = [];
  s.terminals = [];
  s.nets = [...new Set(s.instances.flatMap((i) => i.terminals.map((t) => t.netId)))].map((id) => ({
    id, name: id, isGlobal: false, numBits: 1,
    terminals: s.instances.flatMap((i) => i.terminals.filter((t) => t.netId === id)
      .map((t) => ({ instanceId: i.id, pinName: t.name }))),
  }));
  return s;
}
function nativeEvidence(input) {
  input.nativeConnectivity = { version: 1, ports: [],
    instances: input.instances.map((i) => ({ id: i.id, members: [i.name] })),
    nets: input.nets.map((n) => ({ id: n.id, members: [n.name], signalNames: [n.name] })),
    pins: input.instances.flatMap((i) => i.terminals.map((t) => ({ instanceId: i.id, pin: t.name,
      members: [t.name], masterWidth: 1, width: 1, widthOK: true }))),
    signals: input.nets.map((n) => ({ name: n.name, ports: [],
      pins: n.terminals.map((t) => ({ instanceId: t.instanceId, pin: t.pinName, offset: 0 })) })) };
  return input;
}
// Interface-only bodies stand in for a PDK's standard-cell netlist.
const library = { language: "spectre", entry: "cells.scs", files: [{ path: "cells.scs",
  text: "subckt INVD1 ZN I VSS VDD\nends INVD1\nsubckt DFQD1 D CP Q VDD VSS\nends DFQD1\n" }],
  subcircuits: ["INVD1", "DFQD1"] };
const declarations = (project) => Object.fromEntries(project.externalSubcircuitDefinitions
  .map((d) => [d.name, d.terminals.map((t) => t.name)]));

test("unmapped standard cells call their OA master's subcircuit in CDF terminal order", async () => {
  const result = await convertDesign(logic(), empty, { runtime, canvas });
  const project = result.canvasProject;
  assert.deepEqual(declarations(project), { INVD1: cells.INVD1.order, DFQD1: cells.DFQD1.order });
  const representation = result.report.representations.find((r) => r.instanceId === "I0");
  assert.deepEqual([representation.externalName, representation.externalNameSource, representation.terminalOrderSource],
    ["INVD1", "source-cell", "cdf"]);
  // Without a model file Canvas names the missing bodies by their real subcircuit names.
  const missing = result.validation.netlistDiagnostics.map((d) => d.message).join("\n");
  assert.match(missing, /\bINVD1\b/);
  assert.match(missing, /\bDFQD1\b/);
  assert.doesNotMatch(missing, /_[0-9a-f]{12}\b/);
  // The Project alone gives back each instance's OA master and the declaration it calls.
  const [cell] = readReverseBindings(project).documents;
  assert.deepEqual(cell.resolved.map((r) => [r.sourceInstanceId, r.master.library + "/" + r.master.cell + "/" + r.master.view,
    r.current.targetName]), [["I0", "stdcells/INVD1/symbol", "INVD1"], ["I1", "stdcells/INVD1/symbol", "INVD1"],
    ["I2", "stdcells/DFQD1/symbol", "DFQD1"]]);
  assert.deepEqual(cell.resolved[0].current.target, cell.resolved[1].current.target);
});

test("a supplied standard-cell netlist binds every instance of each master in both converters", async () => {
  const scalar = await convertDesign(logic(), empty, { runtime, canvas, modelLibrary: library });
  assert.equal(scalar.validation.netlist.status, "ready");
  const [deck] = await withCanvas(scalar.canvasProject, [{ tool: "netlist_code", args: { action: "read", format: "spectre" } }]);
  assert.match(deck.netlist.text, /^I0 \(B A VSS VDD\) INVD1$/m);
  assert.match(deck.netlist.text, /^I1 \(D B VSS VDD\) INVD1$/m);
  assert.match(deck.netlist.text, /^I2 \(D CLK Q VDD VSS\) DFQD1$/m);
  const native = await convertNativeSnapshot(nativeEvidence(logic()), empty, { runtime, canvas, modelLibrary: library });
  assert.equal(native.report.modelCheck.status, "ready");
  assert.deepEqual(declarations(native.project), { INVD1: cells.INVD1.order, DFQD1: cells.DFQD1.order });
});

test("two masters that claim one subcircuit name stop with both masters named", async () => {
  const input = logic();
  input.instances[1].library = "otherlib";
  await assert.rejects(convertDesign(input, empty, { runtime }), (error) => error.code === "EXTERNAL_NAME_CONFLICT" &&
    error.details.masters.includes("stdcells/INVD1") && error.details.masters.includes("otherlib/INVD1"));
});

test("a box rule names the subcircuit for its master", async () => {
  const input = logic();
  input.instances[1].library = "otherlib";
  const rule = { symbol: "generic-box", externalName: "INVD1_OTHER" };
  const { project, report } = await convertDesign(input, { version: 1, devices: { "otherlib/INVD1": rule } }, { runtime });
  assert.deepEqual(Object.keys(declarations(project)).sort(), ["DFQD1", "INVD1", "INVD1_OTHER"]);
  const representation = report.representations.find((r) => r.instanceId === "I1");
  assert.deepEqual([representation.externalName, representation.externalNameSource], ["INVD1_OTHER", "rule"]);
});

test("differently evaluated masters of one cell share its declaration and keep their own boxes", async () => {
  const input = logic();
  // I1's evaluated symbol puts ZN on the south side of a wider body.
  const own = structuredClone(input.symbols.find((s) => s.id === "INVD1-symbol"));
  own.id = "INVD1-symbol-I1";
  own.shapes[0].bbox = [[-0.2, -0.1], [0.2, 0.1]];
  own.terminals.find((t) => t.name === "ZN").pins = [{ localCenter: [0, -0.2], worldCenter: [0, -0.2], instanceId: null }];
  input.symbols.push(own);
  const i1 = input.instances[1];
  i1.symbolId = own.id;
  i1.terminals.find((t) => t.name === "ZN").pins = [{ localCenter: [0, -0.2], worldCenter: [1, -0.2], instanceId: null }];
  const boxes = { version: 1, devices: { "stdcells/INVD1": { symbol: "generic-box" } } };
  const result = await convertDesign(input, boxes, { runtime, canvas });
  assert.deepEqual(declarations(result.canvasProject).INVD1, cells.INVD1.order);
  const [cell] = readReverseBindings(result.canvasProject).documents;
  const [i0, i1Row] = ["I0", "I1"].map((id) => cell.resolved.find((r) => r.sourceInstanceId === id).current);
  assert.match(i0.symbolId, /^external-subcircuit-symbol-/);
  assert.match(i1Row.symbolId, /^virtuoso-box-/);
  assert.deepEqual([i0.targetName, i1Row.targetName], ["INVD1", "INVD1"]);
  assert.equal(result.validation.retainedConnectivityReadback, "passed");
});

test("a box takes the CDF order that lists exactly its pins, else the master's pin order", async () => {
  const input = logic();
  // An LVS netlister may add pins the symbol does not draw; that order does not describe this box.
  for (const i of input.instances) i.simulationInfo.simulators.push({ name: "auCdl",
    termOrder: [...cells[i.cell].order, "VPW"], componentName: null, modelName: null });
  const cdf = await convertDesign(input, empty, { runtime });
  assert.deepEqual(declarations(cdf.project).INVD1, cells.INVD1.order);
  for (const i of input.instances) delete i.simulationInfo;
  const { project, report } = await convertDesign(input, empty, { runtime });
  assert.deepEqual(declarations(project).INVD1, ["I", "ZN", "VDD", "VSS"]);
  assert.equal(report.representations.find((r) => r.instanceId === "I0").terminalOrderSource, "master");
});

test("Canvas's eda-source of the converted cells keys each OA master by its subcircuit", async () => {
  const { canvasProject: project } = await convertDesign(logic(), empty, { runtime, canvas });
  const workspace = await mkdtemp(path.join(os.tmpdir(), "vtc-eda-source-"));
  try {
    await writeFile(path.join(workspace, "project.icproj.json"), JSON.stringify(project));
    const outputPath = path.join(workspace, "cell.eda-source.json");
    const [exported] = await runLocal(canvas, workspace, [
      { tool: "export_file", args: { artifact: "eda-source", documentId: project.topDocumentId, outputPath } },
    ]);
    assert.equal(exported.ok, true, JSON.stringify(exported.value));
    const report = readReverseBindings(project);
    const keys = checkBridgeDeviceKeys(report, JSON.parse(await readFile(outputPath, "utf8")));
    assert.equal(keys.deviceKeysCompatible, true, JSON.stringify(keys.unresolved));
    const source = new Map(report.documents[0].resolved.map((r) => [r.instanceId, r.sourceInstanceId]));
    const master = (m) => m.library + "/" + m.cell + "/" + m.view;
    assert.deepEqual(keys.instances.map((i) => [source.get(i.instanceId), i.deviceKey, master(i.master)]).sort(), [
      ["I0", "subcircuit:INVD1", "stdcells/INVD1/symbol"],
      ["I1", "subcircuit:INVD1", "stdcells/INVD1/symbol"],
      ["I2", "subcircuit:DFQD1", "stdcells/DFQD1/symbol"],
    ]);
    // Each terminal keeps the OA master's own terminal, so one pin map serves every instance.
    assert.deepEqual(keys.instances.find((i) => source.get(i.instanceId) === "I2").bridgePins,
      { D: "D", CP: "CP", Q: "Q", VDD: "VDD", VSS: "VSS" });
    assert.deepEqual(keys.conflicts, []);
    // A call of another declaration than the Project instance's keys nothing.
    const stale = JSON.parse(await readFile(outputPath, "utf8"));
    stale.circuits[0].instances[0].sourceSubcircuit.definitionId = "box-from-another-export";
    const refused = checkBridgeDeviceKeys(report, stale);
    assert.equal(refused.deviceKeysCompatible, false);
    assert.deepEqual(refused.unresolved.map((u) => u.reason), ["projected-target-mismatch"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

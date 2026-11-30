import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { busChild, busParent } from "./bus-fixture.mjs";
import { canvas, root, withCanvas } from "./canvas.mjs";
import { loadCatalog } from "../dist/packages/virtuoso-import/adapter/index.js";
import { convertNativeSnapshot } from "../dist/packages/virtuoso-import/adapter/native-snapshot.js";
import { bindChildProject } from "../dist/packages/virtuoso-import/adapter/native-hierarchy.js";
import { prepareMappings, readNativeConnectivity } from "../dist/packages/virtuoso-import/core/index.js";

const runtime = { root };
const builtin = JSON.parse(await fs.readFile(new URL("../rules/builtin/mappings.json", import.meta.url)));
const catalog = await loadCatalog(runtime);
const convert = (source) =>
  convertNativeSnapshot(source, prepareMappings(source, builtin, catalog).settings, { runtime, canvas });
const top = (project) => project.documents.find((d) => d.id === project.topDocumentId);
const memberOf = (net, instanceId) =>
  net.terminals.filter((t) => t.instanceId === instanceId).map((t) => [t.pinName, t.memberId ?? null]);

test("native-convert declares a block's vector pin as a bus terminal and wires each member to its own Net", async () => {
  const source = busParent();
  readNativeConnectivity(source);
  const { project } = await convert(source);
  const doc = top(project);
  const caller = doc.instances.find((i) => i.name === "X1");
  const definition = project.externalSubcircuitDefinitions.find((d) => d.id === caller.target.definitionId);
  const bus = definition.terminals.find((t) => t.name === "D<1:0>");
  assert.deepEqual(bus.signal.members.map((m) => m.name), ["D<1>", "D<0>"]);
  assert.equal(definition.terminals.find((t) => t.name === "Y").signal, undefined);
  const [high, low, out] = await withCanvas(project,
    ["N<1>", "N<0>", "OUT"].map((name) => ({ tool: "inspect", args: { target: { kind: "net", name } } })));
  const [d1, d0] = bus.signal.members.map((m) => m.id);
  assert.deepEqual(memberOf(high, caller.id), [["D<1:0>", d1]]);
  assert.deepEqual(memberOf(low, caller.id), [["D<1:0>", d0]]);
  assert.deepEqual(memberOf(out, caller.id), [["Y", null]]);
});

test("bind-child swaps a converted child with a bus Cell Pin in for the bus block and keeps every member's Net", async () => {
  const parent = (await convert(busParent())).project;
  const child = (await convert(busChild())).project;
  const caller = top(parent).instances.find((i) => i.name === "X1");
  const bound = await bindChildProject(parent, child, { version: 1, instanceIds: [caller.id] }, canvas);
  assert.equal(bound.report.childSymbol, "caller-artwork");
  assert.deepEqual(bound.report.movedPinLandings, []);
  const doc = top(bound.project);
  assert(top(parent).routes.length, "the fixture draws the bus wire");
  for (const route of top(parent).routes)
    assert.deepEqual(doc.routes.find((r) => r.id === route.id), route, "route " + route.id + " is unchanged");
  const rebound = doc.instances.find((i) => i.id === caller.id);
  const cell = bound.project.documents.find((d) => d.id === child.topDocumentId);
  assert.equal((rebound.target ?? bound.project.defaults.instancesByType[rebound.type].target).childDocumentId, cell.id);
  const members = cell.netlist.terminals.find((t) => t.name === "D<1:0>").signal.members;
  const [high, low, deck] = await withCanvas(bound.project, [
    ...["N<1>", "N<0>"].map((name) => ({ tool: "inspect", args: { documentId: doc.id, target: { kind: "net", name } } })),
    { tool: "netlist_code", args: { action: "read", documentId: doc.id } },
  ]);
  assert.deepEqual(memberOf(high, caller.id), [["D<1:0>", members[0].id]]);
  assert.deepEqual(memberOf(low, caller.id), [["D<1:0>", members[1].id]]);
  assert.equal(deck.netlist.status, "ready", JSON.stringify(deck.netlist.diagnostics));
  const lines = deck.netlist.text.split("\n");
  assert.match(lines.find((l) => /^\.subckt blk\b/i.test(l)), /D.?1.? D.?0.? Y/i);
  assert.match(lines.find((l) => /^X1\b/i.test(l)), /N.?1.? N.?0.? OUT blk/i);
});

test("native-convert keeps a Cell Pin that no device in the Cell uses, on a Net of its own", async () => {
  const { project } = await convert(busChild({ floatingPort: true }));
  const doc = top(project);
  const pin = doc.netlist.terminals.find((t) => t.name === "VDD");
  assert(pin, "the unconnected Cell Pin is kept");
  const [vdd] = await withCanvas(project, [{ tool: "inspect", args: { target: { kind: "net", name: "VDD" } } }]);
  assert.deepEqual(vdd.terminals.map((t) => [t.instanceId, t.pinName]), [[pin.interfaceInstanceIds[0], "P"]]);
});

test("a Cell Pin joined only by name moves onto the free end of a stub that carries its Net", async () => {
  const source = busChild();
  // Virtuoso style: the Y pin sits apart; a stub from R1.MINUS carries the name Y.
  source.shapes.push(
    { id: "w-y", netId: "Y", type: "line", layer: "wire", points: [[0, -0.125], [0, -0.375]] },
    { id: "l-y", type: "label", layer: "wire", netId: "Y", attachedWireId: "w-y", position: [0.03125, -0.25], text: "Y", orientation: "R90" },
  );
  const { project, report } = await convert(source);
  const doc = top(project);
  const pinOf = (name) => {
    const terminal = doc.netlist.terminals.find((t) => t.name === name);
    return doc.instances.find((i) => i.id === terminal.interfaceInstanceIds[0]);
  };
  const y = pinOf("Y"), d = pinOf("D<1:0>");
  const plain = top((await convert(busChild())).project);
  const plainD = plain.instances.find((i) =>
    i.id === plain.netlist.terminals.find((t) => t.name === "D<1:0>").interfaceInstanceIds[0]);
  const r1 = doc.instances.find((i) => i.name === "R1");
  assert.deepEqual(y.coordinate, [r1.coordinate[0], r1.coordinate[1] + 60], "Y sits on the stub's free end");
  assert.deepEqual(d.coordinate, plainD.coordinate, "D<1:0> keeps the source position: no stub carries it");
  const stub = doc.routes.find((r) => [r.start, r.end ?? r.legs?.at(-1)].some((e) => e?.terminal?.[0] === y.id));
  assert(stub, "the stub ends on the Cell Pin");
  assert(!doc.annotations.some((a) => a.kind === "net-label" && a.anchor?.routeId === stub.id), "the pin replaces the stub's name");
  assert(report.geometry.ports.find((p) => p.instanceId === y.id).placement === "stub");
  const [net] = await withCanvas(project, [{ tool: "inspect", args: { target: { kind: "net", name: "Y" } } }]);
  assert(net.terminals.some((t) => t.instanceId === y.id && t.pinName === "P"));
});

test("a Cell Pin joins the same Net's stub across a short collinear gap, so the Net reads as one line", async () => {
  const source = busChild();
  // OA names Y on two facing stubs across a gap; neither touches the pin marker.
  source.shapes.push(
    { id: "w-y", netId: "Y", type: "line", layer: "wire", points: [[0, -0.125], [0, -0.375]] },
    { id: "w-y2", netId: "Y", type: "line", layer: "wire", points: [[0, -0.5], [0, -0.75]] },
    { id: "l-y", type: "label", layer: "wire", netId: "Y", attachedWireId: "w-y", position: [0.03125, -0.25], text: "Y", orientation: "R90" },
    { id: "l-y2", type: "label", layer: "wire", netId: "Y", attachedWireId: "w-y2", position: [0.03125, -0.625], text: "Y", orientation: "R90" },
  );
  const { project } = await convert(source);
  const doc = top(project);
  const terminal = doc.netlist.terminals.find((t) => t.name === "Y");
  const pin = doc.instances.find((i) => i.id === terminal.interfaceInstanceIds[0]);
  const r1 = doc.instances.find((i) => i.name === "R1");
  assert.equal(pin.coordinate[0], r1.coordinate[0], "the pin stands on the stubs' line");
  const touching = doc.routes.filter((r) => JSON.stringify(r).includes(JSON.stringify([pin.id, "P"])));
  assert.equal(touching.length, 2, "one stub ends on the pin and the join reaches the other");
  assert(!doc.annotations.some((a) => a.kind === "net-label" && a.netId === terminal.netId && a.visible !== false),
    "the pin names the Net; neither stub keeps its label");
});

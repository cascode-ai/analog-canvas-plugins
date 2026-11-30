import test from "node:test";
import assert from "node:assert/strict";
import { commonSource } from "./common-source.mjs";
import { canvas, canvasDiagnostics, root } from "./canvas.mjs";
import { convertDesign, loadCatalog } from "../dist/packages/virtuoso-import/adapter/index.js";
import { convertNativeSnapshot } from "../dist/packages/virtuoso-import/adapter/native-snapshot.js";
import { prepareMappings } from "../dist/packages/virtuoso-import/core/index.js";

const runtime = { root };
const pins = { D: "D", G: "G", S: "S", B: "B" };
const table = (models = {}) => ({
  version: 1,
  devices: Object.fromEntries(
    ["nmos", "pmos"].map((type) => [
      "fixture/" + type,
      { symbol: type, pins, parameters: { w: "w", l: "l" }, ...(models[type] ? { model: models[type] } : {}) },
    ]),
  ),
});

// One NMOS and one PMOS of two fixture masters, every pin on a named Net.
function schematic() {
  const s = commonSource(),
    n = s.instances[0];
  Object.assign(n, { library: "fixture", cell: "nmos", orientation: "R0", transform: [[0, 0], "R0", 1] });
  const p = structuredClone(n);
  Object.assign(p, { id: "M2", name: "M2", cell: "pmos", position: [2, 0], transform: [[2, 0], "R0", 1] });
  for (const t of p.terminals) {
    t.netId = t.name === "B" ? "VDD" : t.name;
    t.pins[0].worldCenter[0] += 2;
  }
  s.shapes = [];
  s.terminals = [];
  s.instances = [n, p];
  s.symbols = [s.symbols[0]];
  s.nets = [...new Set(s.instances.flatMap((i) => i.terminals.map((t) => t.netId)))].map((id) => ({
    id, name: id, isGlobal: false, numBits: 1,
    terminals: s.instances.flatMap((i) =>
      i.terminals.filter((t) => t.netId === id).map((t) => ({ instanceId: i.id, pinName: t.name }))),
  }));
  s.nativeConnectivity = {
    version: 1,
    instances: s.instances.map((i) => ({ id: i.id, members: [i.id] })),
    nets: s.nets.map(({ id }) => ({ id, members: [id], signalNames: [id] })),
    pins: s.instances.flatMap((i) => i.terminals.map((t) => ({
      instanceId: i.id, pin: t.name, members: [t.name], masterWidth: 1, width: 1, widthOK: true }))),
    ports: [],
    signals: s.nets.map((net) => ({
      name: net.id,
      pins: net.terminals.map((t) => ({ instanceId: t.instanceId, pin: t.pinName, offset: 0 })),
      ports: [],
    })),
  };
  return s;
}
const models = { nmos: "nch_demo", pmos: "pch_demo" };
const missing = (items) => items.filter((d) => d.code === "MISSING_MODEL_TARGET").map((d) => d.objectIds).flat();

test("a rule's model binds every MOS instance of its master, offline and natively", async () => {
  const unbound = await convertDesign(schematic(), table(), { runtime });
  assert.equal(missing(await canvasDiagnostics(unbound.project)).length, 2, "the fixture needs model targets");

  const offline = await convertDesign(schematic(), table(models), { runtime });
  const doc = offline.project.documents[0];
  assert.deepEqual(
    Object.fromEntries(doc.instances.filter((i) => i.symbolId !== "port").map((i) => [i.reference, i.netlist.binding])),
    {
      M1: { kind: "model", deviceClass: "mos", name: "nch_demo" },
      M2: { kind: "model", deviceClass: "mos", name: "pch_demo" },
    },
  );
  assert.deepEqual(missing(await canvasDiagnostics(offline.project)), []);

  const native = await convertNativeSnapshot(schematic(), table(models), { runtime, canvas });
  const placed = native.project.documents[0].instances.filter((i) => i.type === "nmos" || i.type === "pmos");
  assert.deepEqual(
    Object.fromEntries(placed.map((i) => [i.name, i.target ?? native.project.defaults.instancesByType?.[i.type]?.target])),
    {
      M1: { kind: "model", deviceClass: "mos", name: "nch_demo" },
      M2: { kind: "model", deviceClass: "mos", name: "pch_demo" },
    },
  );
  assert.deepEqual(missing(await canvasDiagnostics(native.project)), []);
});

test("model is refused on rules that call a subcircuit or have no device class", async () => {
  const catalog = await loadCatalog(runtime);
  const source = commonSource();
  for (const [key, rule] of [
    ["mylib/buffer", { symbol: "generic-box", model: "buf" }],
    ["mylib/buffer", { symbol: "buffer", pins: { A: "A", Y: "Y" }, model: "buf" }],
    ["basic/ipin", { symbol: "port", pins: { ipin: "P" }, model: "pin" }],
  ]) {
    const prepared = prepareMappings(source, { version: 1, devices: {} }, catalog, { version: 1, devices: { [key]: rule } });
    const item = prepared.items.find((i) => i.device === key);
    assert.equal(item.status, "invalid", key + " " + rule.symbol);
    assert.match(item.error, /INVALID_MODEL_MAPPING|model applies to MOS|name it with externalName/);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { commonSource } from "./common-source.mjs";
import { canvas, canvasDiagnostics, reopenProject, root } from "./canvas.mjs";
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
  assert.deepEqual(unbound.project.documents[0].instances.find(({reference}) => reference === "M1").netlist.parameters,
    {w: "1u", l: "45n"});

  const offline = await convertDesign(schematic(), table(models), { runtime });
  const doc = offline.project.documents[0];
  assert.deepEqual(
    Object.fromEntries(doc.instances.filter((i) => i.symbolId !== "port").map((i) => [i.reference, i.netlist.binding])),
    {
      M1: { kind: "model", deviceClass: "mos", name: "nch_demo" },
      M2: { kind: "model", deviceClass: "mos", name: "pch_demo" },
    },
  );
  assert.deepEqual(doc.instances.find(({reference}) => reference === "M1").netlist.parameters, {});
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
  assert.ok(placed.every((i) => Object.keys(i.parameters ?? {}).length === 0));
  assert.deepEqual(missing(await canvasDiagnostics(native.project)), []);
});

test("model-bound MOS rules preserve stored drivers and let missing values use PDK defaults", async () => {
  const source = schematic();
  const [nmos, pmos] = source.instances;
  const field = (name, value) => ({name, type: typeof value === "number" ? "int" : "string", value});
  nmos.effectiveCdfParameters.push(field("fingers", 1), field("multiplier", 1));
  nmos.properties = [field("w", "1u"), field("fingers", 1), field("nf", 9), field("m", 1), field("ad", "20p")];
  pmos.effectiveCdfParameters = pmos.effectiveCdfParameters.filter(({name}) => name !== "l");
  pmos.effectiveCdfParameters.push(field("fingers", 4), field("multiplier", 1));
  pmos.properties = [field("fingers", 4), field("nf", 1), field("multiplier", 1)];
  const mappings = table(models);
  for (const rule of Object.values(mappings.devices)) {
    rule.parameters = {w: "w", l: "l", fingers: "nf", multiplier: "m"};
  }

  const native = await convertNativeSnapshot(source, mappings, {runtime, canvas});
  const saved = await reopenProject(native.project);
  const placed = saved.documents[0].instances;
  for (const [name, type] of [["M1", "nmos"], ["M2", "pmos"]]) {
    const device = placed.find((i) => i.name === name);
    assert.equal(device.type, type);
    assert.deepEqual(device.target ?? saved.defaults.instancesByType?.[type]?.target,
      {kind: "model", deviceClass: "mos", name: models[type]});
  }
  assert.deepEqual(placed.find(({name}) => name === "M1").parameters, {w: "1u", nf: "1"});
  assert.deepEqual(placed.find(({name}) => name === "M2").parameters, {nf: "4", m: "1"});
  const evidence = JSON.parse(native.project.source.files.find(({path}) => path.startsWith("virtuoso-source/")).content.text);
  assert.deepEqual(evidence.snapshot.instances.map(({properties, effectiveCdfParameters}) => ({properties, effectiveCdfParameters})),
    source.instances.map(({properties, effectiveCdfParameters}) => ({properties, effectiveCdfParameters})));

  pmos.properties = pmos.properties.filter(({name}) => name !== "fingers");
  const offline = await convertDesign(source, mappings, {runtime});
  const output = offline.project.documents[0].instances;
  assert.deepEqual(output.find(({reference}) => reference === "M1").netlist.parameters, {w: "1u", nf: "1"});
  assert.deepEqual(output.find(({reference}) => reference === "M2").netlist.parameters, {m: "1"});

  mappings.devices["fixture/nmos"].parameterSource = "effective-cdf";
  const compatibility = await convertDesign(source, mappings, {runtime});
  assert.deepEqual(compatibility.project.documents[0].instances.find(({reference}) => reference === "M1").netlist.parameters,
    {w: "1u", l: "45n", nf: "1", m: "1"});
});

test("the shipped drawing rules continue to read effective CDF values", async () => {
  const builtin = JSON.parse(await readFile(new URL("../rules/builtin/mappings.json", import.meta.url), "utf8"));
  const source = commonSource();
  const prepared = prepareMappings(source, builtin, await loadCatalog(runtime));
  const mos = prepared.items.find(({device}) => device === "gpdk045/nmos1v");
  assert.equal(mos.origin, "builtin");
  assert.equal(mos.mapping.model, undefined);
  const result = await convertDesign(source, prepared.settings, {runtime});
  const instances = result.project.documents[0].instances;
  assert.deepEqual(instances.find(({reference}) => reference === "M1").netlist.parameters, {w: "1u", l: "45n"});
  assert.deepEqual(instances.find(({reference}) => reference === "R1").netlist.parameters, {value: "{Rload}"});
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

test("a Cell Pin is not moved onto a MOS body tie that carries its Net", async () => {
  const s = schematic(),
    p = s.instances.find((i) => i.id === "M2"),
    b = p.terminals.find((t) => t.name === "B").pins[0].worldCenter;
  // OA ties the PMOS body to VDD with a named stub; the VDD pin itself sits apart.
  s.shapes.push({ id: "w-body", netId: "VDD", type: "line", layer: "wire", points: [b, [b[0] + 0.25, b[1]]] });
  const marker = { id: "PV", name: "PV", library: "basic", cell: "ipin", view: "symbol", symbolId: "ipin-symbol",
    position: [3, 1], orientation: "R0", transform: [[3, 1], "R0", 1], arrayCount: 1, properties: [],
    effectiveCdfParameters: [], terminals: [], simulationInfo: { status: "unavailable", simulators: [] } };
  s.instances.push(marker);
  s.symbols.push({ id: "ipin-symbol", bbox: [[0, 0], [0, 0]], shapes: [],
    terminals: [{ name: "ipin", direction: "input", netId: null, pins: [{ worldCenter: [0, 0], localCenter: [0, 0], instanceId: null }] }] });
  s.terminals = [{ id: "VDD", name: "VDD", netId: "VDD", direction: "input",
    pins: [{ instanceId: "PV", worldCenter: [3, 1], localCenter: [0, 0] }] }];
  s.nativeConnectivity.instances.push({ id: "PV", members: ["PV"] });
  s.nativeConnectivity.ports = [{ id: "VDD", members: ["VDD"], width: 1 }];
  s.nativeConnectivity.signals.find((g) => g.name === "VDD").ports = [{ id: "VDD", offset: 0 }];
  const native = await convertNativeSnapshot(s, table(models), { runtime, canvas });
  const placement = native.report.geometry.ports.find((row) => row.sourcePort === "VDD").placement;
  assert.equal(placement, "source");
});

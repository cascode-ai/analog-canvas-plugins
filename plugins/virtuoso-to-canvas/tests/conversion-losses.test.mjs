import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";
import { commonSource } from "./common-source.mjs";
import { root, canvas, withCanvas } from "./canvas.mjs";
import { readFile } from "node:fs/promises";
import { prepareMappings } from "../dist/packages/virtuoso-import/core/index.js";
import { checkWithCanvas } from "../dist/packages/virtuoso-import/adapter/canvas-check.js";
import { assessFidelity } from "../dist/packages/virtuoso-import/adapter/fidelity.js";
import {
  convertDesign,
  loadCatalog,
} from "../dist/packages/virtuoso-import/adapter/index.js";

const runtime = { root };
const catalog = await loadCatalog(runtime);
const builtin = JSON.parse(
  await readFile(new URL("../rules/builtin/mappings.json", import.meta.url)),
);

test("a target default does not count as a written source parameter", () => {
  const source = fixture();
  source.instances[0].properties = [{ name: "r", type: "string", value: null }];
  source.instances[0].effectiveCdfParameters = [];
  const mappings = new Map([
    ["R1", { symbol: "resistor", pins: {}, parameters: { r: "value" } }],
  ]);
  const project = {
    documents: [{ instances: [{ id: "target", type: "resistor" }] }],
    defaults: {
      instancesByType: { resistor: { parameters: { value: "10k" } } },
    },
  };
  const raw = {
    placements: [{ sourceId: "R1", targetId: "target" }],
    unconvertedShapes: [],
    parameterSources: { R1: {} },
  };
  const { entries } = assessFidelity(
    source,
    mappings,
    project,
    raw,
    [],
    [],
    {},
  );
  const entry = entries.find((e) => e.sourceField === "r");
  assert.deepEqual(
    [entry.code, entry.sourceValue, entry.targetValue],
    ["TARGET_DEFAULT", null, "10k"],
  );
});

test("split check uses the original endpoint report and labels missing legacy evidence", async () => {
  const source = fixture();
  const settings = prepareMappings(source, builtin, catalog).settings;
  const { project, report } = await convertDesign(source, settings, {
    runtime,
  });
  const old = await checkWithCanvas(project, {}, canvas);
  assert.equal(old.validation.retainedConnectivityReadback, "not-run");
  const expected = structuredClone(report);
  const [a, b] = expected.retainedNetEndpoints;
  [a.terminals, b.terminals] = [b.terminals, a.terminals];
  await assert.rejects(checkWithCanvas(old.project, expected, canvas), {
    code: "CONNECTIVITY_MISMATCH",
  });
  assert.equal(
    (await checkWithCanvas(old.project, report, canvas)).validation
      .retainedConnectivityReadback,
    "passed",
  );
});

test("loss accounting reports actual written parameter and leaves omitted capacitor multiplier unresolved", async () => {
  const source = fixture();
  for (const inst of source.instances) {
    inst.cell = "cfmom_2t";
    inst.properties = [
      { name: "c", type: "string", value: "2p" },
      { name: "m", type: "int", value: 4 },
    ];
    inst.effectiveCdfParameters = [];
  }
  source.warnings.push("CDF units unavailable in capture");
  source.shapes.push({
    id: "art",
    netId: null,
    type: "polygon",
    layer: "drawing",
    points: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  });
  const settings = {
    version: 1,
    devices: {
      "analogLib/cfmom_2t": {
        symbol: "capacitor",
        pins: { PLUS: "1", MINUS: "2" },
        parameters: { c: "value" },
        omitPins: [],
      },
    },
  };
  const { report } = await convertDesign(source, settings, { runtime });
  const { entries, checks } = report.fidelity;
  assert.equal(checks.canvasConnectivity, "not-run");
  assert.equal(checks.netlist, "not-run");
  const cap = entries.find(
    (e) => e.instanceId === "R1" && e.sourceField === "c",
  );
  assert.equal(cap.targetValue, "2p");
  const multiplier = entries.find(
    (e) => e.instanceId === "R1" && e.sourceField === "m",
  );
  assert.equal(multiplier.sourceValue, 4);
  assert.equal(multiplier.targetValue, null);
  assert.equal(multiplier.code, "PARAMETER_UNMAPPED");
  assert(entries.some((e) => e.code === "EXPORT_WARNING"));
  assert(
    entries.some((e) => e.objectId === "art" && e.code === "SHAPE_OMITTED"),
  );
  source.warnings = [];
  source.shapes.pop();
  const checked = await convertDesign(source, settings, { runtime, canvas });
  assert.equal(checked.status, "success_with_warnings");
  assert(checked.report.warningSummary.fidelity >= source.instances.length);
  assert(
    checked.report.fidelity.entries.some(
      (e) => e.code === "PARAMETER_UNMAPPED" && e.sourceField === "m",
    ),
  );
});

test("Canvas readback distinguishes connected MOS drawing from missing model", async () => {
  const source = commonSource();
  const settings = prepareMappings(source, builtin, catalog).settings;
  const { report } = await convertDesign(source, settings, { runtime, canvas });
  assert.equal(report.fidelity.checks.canvasConnectivity, "passed");
  assert.equal(report.fidelity.checks.drawing, "rendered");
  assert(
    report.fidelity.entries.some(
      (e) => e.code === "MISSING_MODEL_TARGET" && e.instanceId === "M1",
    ),
  );
  assert(
    report.fidelity.entries.some(
      (e) => e.code === "GENERIC_BOX" && e.instanceId === "X1",
    ),
  );
});

function groundFixture(omit) {
  const source = fixture();
  const ground = source.nets.find((n) => n.id === "GND");
  Object.assign(ground, { id: "gnd!", name: "gnd!", isGlobal: true });
  for (const net of source.nets) for (const terminal of net.terminals) {
    terminal.instanceId = terminal.instanceId.replace(/^R/, "C");
  }
  for (const shape of source.shapes.filter((s) => s.netId === "GND")) {
    shape.netId = ground.id;
    if (shape.type === "label") shape.text = ground.name;
  }
  if (omit) source.symbols[0].terminals.push({ name: "ISO", pins: [] });
  for (const instance of source.instances) {
    const [x] = instance.position;
    instance.id = instance.name = instance.id.replace(/^R/, "C");
    instance.cell = "cfmom_2t";
    instance.properties = [{ name: "c", type: "string", value: "2p" }];
    instance.effectiveCdfParameters = [];
    for (const terminal of instance.terminals.filter((t) => t.netId === "GND")) {
      terminal.netId = ground.id;
    }
    if (omit) {
      instance.terminals.push({ name: "ISO", netId: ground.id, pins: [{ worldCenter: [x + 0.5, -0.5] }] });
      ground.terminals.push({ instanceId: instance.id, pinName: "ISO" });
      source.shapes.push({ id: "iso-" + instance.id, netId: ground.id, type: "line", layer: "wire",
        points: [[x, -0.5], [x + 0.5, -0.5]] });
    }
  }
  const settings = { version: 1, devices: { "analogLib/cfmom_2t": {
    symbol: "capacitor", pins: { PLUS: "1", MINUS: "2" }, parameters: { c: "value" },
    omitPins: omit ? ["ISO"] : [],
  } } };
  return { source, settings };
}

for (const omit of [false, true]) {
  test(`labelled global ground survives ${omit ? "pruning omitted pins" : "open-end decoration"}`, async () => {
    const { source, settings } = groundFixture(omit);
    const result = await convertDesign(source, settings, { runtime, canvas });
    const netId = result.report.sourceNetIds["gnd!"];
    const ground = { name: "0", scope: "global", powerDomain: "ground" };
    assert.deepEqual(result.report.groundNetIdentities, [{ id: netId, sourceName: "gnd!", ...ground }]);
    assert.equal(result.validation.groundIdentityReadback, "passed");
    const [net, spice, spectre] = await withCanvas(result.canvasProject, [
      { tool: "inspect", args: { target: { kind: "net", id: netId } } },
      { tool: "netlist_code", args: { action: "read", format: "spice" } },
      { tool: "netlist_code", args: { action: "read", format: "spectre" } },
    ]);
    assert.deepEqual([net.name, net.scope, net.powerDomain], ["0", "global", "ground"]);
    const devices = new Set(result.canvasProject.documents[0].instances
      .filter((i) => i.name === "C1" || i.name === "C2").map((i) => i.id));
    assert.equal(devices.size, 2);
    assert.deepEqual(net.terminals.filter((t) => devices.has(t.instanceId)).map((t) => t.pinName), ["2", "2"]);
    assert.equal(spice.netlist.status, "ready");
    assert.match(spice.netlist.text, /^\.subckt resistor_example VSS VIN$/m);
    assert.match(spice.netlist.text, /^C1 VIN VSS 2p$/m);
    assert.equal(spectre.netlist.status, "ready");
    assert.match(spectre.netlist.text, /^subckt resistor_example \(VSS VIN\)$/m);
    assert.match(spectre.netlist.text, /^C1 \(VIN VSS\) capacitor c=2p$/m);
    if (omit) {
      const offline = structuredClone(result.project);
      const doc = offline.documents[0];
      const label = doc.annotations.find((a) => a.netId === netId);
      assert.equal(label.visible, false);
      doc.annotations = doc.annotations.filter((a) => a !== label);
      doc.connectivityEvidence = doc.connectivityEvidence.filter((e) => e.netId !== netId);
      await assert.rejects(checkWithCanvas(offline, result.report, canvas), {
        code: "CONNECTIVITY_MISMATCH",
        message: "Canvas read back different ground identity for gnd!",
      });
    }
  });
}

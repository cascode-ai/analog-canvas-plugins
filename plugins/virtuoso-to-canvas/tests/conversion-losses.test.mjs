import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";
import { commonSource } from "./common-source.mjs";
import { root, canvas } from "./canvas.mjs";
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

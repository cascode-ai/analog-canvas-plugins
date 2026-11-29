import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";
import { commonSource } from "./common-source.mjs";
import { root, canvas } from "./canvas.mjs";
import { readFile } from "node:fs/promises";
import { prepareMappings } from "../dist/packages/virtuoso-import/core/index.js";
import {
  convertDesign,
  loadCatalog,
} from "../dist/packages/virtuoso-import/adapter/index.js";

const runtime = { root };
const catalog = await loadCatalog(runtime);
const builtin = JSON.parse(
  await readFile(new URL("../rules/builtin/mappings.json", import.meta.url)),
);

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

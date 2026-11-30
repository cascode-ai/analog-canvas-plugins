import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { busParent } from "./bus-fixture.mjs";
import { canvas, root, withCanvas } from "./canvas.mjs";
import { loadCatalog } from "../dist/packages/virtuoso-import/adapter/index.js";
import { convertNativeSnapshot } from "../dist/packages/virtuoso-import/adapter/native-snapshot.js";
import { prepareMappings } from "../dist/packages/virtuoso-import/core/index.js";

const runtime = { root };
const builtin = JSON.parse(await fs.readFile(new URL("../rules/builtin/mappings.json", import.meta.url)));
const label = (id, netId, attachedWireId, position, orientation) => ({
  id, type: "label", layer: "wire", netId, attachedWireId, position, text: netId, orientation,
});

test("a wire name reads along a vertical wire, so names on neighbouring stubs do not overlap", async () => {
  const source = busParent();
  // Two parallel vertical stubs, as a block's top pins have: one named by a rotated
  // OA label, one unnamed. And a horizontal wire with an upright OA label.
  source.shapes.push(
    { id: "w-a", netId: "N<1>", type: "line", layer: "wire", points: [[0, 0.625], [0, 0.875]] },
    { id: "w-b", netId: "N<0>", type: "line", layer: "wire", points: [[0.5, 0.625], [0.5, 0.875]] },
    { id: "w-out", netId: "OUT", type: "line", layer: "wire", points: [[1.25, 0], [1.5, 0]] },
    label("l-a", "N<1>", "w-a", [0.03125, 0.75], "R90"),
    label("l-out", "OUT", "w-out", [1.375, 0.03125], "R0"),
  );
  const mapping = prepareMappings(source, builtin, await loadCatalog(runtime)).settings;
  const { project, report } = await convertNativeSnapshot(source, mapping, { runtime, canvas });
  const doc = project.documents[0];
  const byWire = (shape) => {
    const row = report.geometry.labels.find((l) => l.sourceWire === shape);
    return doc.annotations.find((a) => a.id === row.annotationId);
  };
  assert.equal(byWire("w-a").rotation, 270, "rotated OA label");
  assert.equal(byWire("w-b").rotation, 270, "unnamed vertical stub");
  assert.equal(byWire("w-out").rotation, undefined, "upright OA label");
  const ids = ["w-a", "w-b"].map((w) => byWire(w).id);
  const [shape] = await withCanvas(project, [
    { tool: "inspect", args: { target: { kind: "geometry", objectIds: ids, textBounds: true } } },
  ]);
  for (const o of shape.objects) {
    const b = o.text?.bounds ?? o.bounds;
    assert(b.height > b.width, `${o.id} reads along its wire: ${JSON.stringify(b)}`);
  }
});

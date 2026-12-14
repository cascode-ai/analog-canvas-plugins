import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { canvas, emptyProject, root, withCanvas } from "./canvas.mjs";
import { runLocal } from "../dist/packages/canvas-local/index.js";
import { NativeProjectVersionSchema } from "../dist/packages/virtuoso-import/adapter/native-connectivity.js";

test("native editing accepts schema 93 even when the pinned writer emits 89", () => {
  for (const version of [87, 88, 89, 93])
    assert.equal(NativeProjectVersionSchema.parse(version), version);
  for (const version of [90, 91, 92, 94])
    assert.equal(NativeProjectVersionSchema.safeParse(version).success, false);
});

test("native-connectivity preserves real scalar parts while authoring an array, a mixed bus, a slice and a broadcast", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vc-native-cli-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const seed = emptyProject("example"),
    d = seed.documents[0],
    targets = ["D<1>", "D<0>", "CLK"];
  d.instances = targets.map((_, i) => ({
    id: "r" + i,
    reference: "R" + i,
    symbolId: "resistor",
    placement: {
      position: { x: 100 + i * 120, y: 40 },
      rotation: 0,
      mirror: "none",
    },
    netlist: {
      parameters: { value: "1k" },
      binding: { kind: "primitive", deviceClass: "resistor" },
    },
  }));
  for (const [i, name] of [...targets, "VSS"].entries()) {
    const id = "p" + i,
      netId = "n" + i;
    d.instances.push({
      id,
      symbolId: "port",
      placement: {
        position: { x: i * 100, y: 180 },
        rotation: 0,
        mirror: "none",
      },
    });
    d.netlist.terminals.push({
      id: "t" + i,
      name,
      direction: "passive",
      interfaceInstanceIds: [id],
      netId,
    });
    d.nets.push({
      id: netId,
      terminals: [
        { instanceId: id, pinName: "P" },
        ...(i === 3 ? [0, 1, 2] : [i]).map((k) => ({
          instanceId: "r" + k,
          pinName: i === 3 ? "2" : "1",
        })),
      ],
    });
  }
  const temp = path.join(dir, "project.icproj.json"),
    original = path.join(dir, "scalar.icproj.json");
  await fs.writeFile(temp, JSON.stringify(seed));
  const [opened] = await runLocal(canvas, dir, [
    {
      tool: "export_file",
      args: { artifact: "project", outputPath: original },
    },
  ]);
  assert(opened.ok, JSON.stringify(opened.value));
  const baseline = JSON.parse(await fs.readFile(original, "utf8"));
  baseline.documents[0].instances.find(i => i.id === "r2").labels = [{
    id: "existing-name", kind: "instance-label", order: 0, bind: "name",
    alignment: "start", anchor: {offset:[0,-30], fallback:[340,10]},
  }];
  await fs.writeFile(original, JSON.stringify(baseline));
  const plan = {
    version: 1,
    documentId: d.id,
    arrays: [
      {
        id: "ra",
        prefix: "R7",
        members: [
          { instanceId: "r0", index: 2 },
          { instanceId: "r1", index: 1 },
          { instanceId: "r2", index: 0 },
        ],
      },
    ],
    points: [
      {
        kind: "port",
        id: "bus",
        name: "D<1:0>,CLK",
        direction: "input",
        at: [0, 0],
        nets: ["n0", "n1", "n2"],
      },
      { kind: "array-pin", id: "data", arrayId: "ra", pin: "1" },
      { kind: "port", id: "subset-pin", name: "CLK,D<1>", direction: "output", at: [200,-50], nets: ["n2","n0"] },
      { kind: "junction", id: "subset", at: [100, -50], nets: ["n2", "n0"] },
      { kind: "array-pin", id: "shared", arrayId: "ra", pin: "2" },
      { kind: "junction", id: "supply", at: [150, 80], nets: ["n3"] },
    ],
    wires: [
      { id: "vector", from: "bus", to: "data" },
      { id: "slice", from: "data", to: "subset", nets: ["n2", "n0"] },
      { id: "supply-wire", from: "shared", to: "supply" },
    ],
  };
  const settings = path.join(dir, "plan.json"),
    out = path.join(dir, "output");
  await fs.writeFile(settings, JSON.stringify(plan));
  const invoke = () =>
    spawnSync(
      process.execPath,
      [
        path.join(root, "dist/packages/cli/src/main.js"),
        "native-connectivity",
        original,
        "--settings",
        settings,
        "--out",
        out,
      ],
      { encoding: "utf8" },
    );
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  const project = JSON.parse(
    await fs.readFile(path.join(out, "project.icproj.json"), "utf8"),
  );
  const cell = project.documents[0];
  assert.deepEqual(cell.instanceGroups[0].memberIds, ["r0", "r1", "r2"]);
  const [rendered] = await runLocal(canvas, out, [{tool:"render",args:{}}]);
  assert(rendered.ok);
  const svg = Buffer.from(rendered.content.find(c => c.mimeType === "image/svg+xml").data,"base64").toString();
  assert.match(svg, /R7&lt;2:0&gt;/);
  assert.equal(cell.routes.find((r) => r.id === "vector").members.length, 3);
  assert.equal(cell.routes.find((r) => r.id === "slice").members.length, 2);
  assert.equal(
    cell.routes.find((r) => r.id === "supply-wire").members,
    undefined,
  );
  const [d0, supply, deck] = await withCanvas(project, [
    { tool: "inspect", args: { target: { kind: "net", name: "D<0>" } } },
    { tool: "inspect", args: { target: { kind: "net", name: "VSS" } } },
    { tool: "netlist_code", args: { action: "read" } },
  ]);
  assert.deepEqual(
    d0.terminals.filter((t) => t.pinName === "1").map((t) => t.instanceId),
    ["r1"],
  );
  assert(d0.terminals.some((t) => t.instanceId === "bus" && t.memberId));
  assert.deepEqual(
    supply.terminals
      .filter((t) => t.pinName === "2")
      .map((t) => t.instanceId)
      .sort(),
    ["r0", "r1", "r2"],
  );
  assert.equal(deck.netlist.status, "ready");
  assert.match(deck.netlist.text, /R71 D_0_ VSS 1k/);
  const inputBytes = await fs.readFile(original);
  const badPlan = structuredClone(plan);
  badPlan.wires.at(-1).nets = ["n0"];
  await fs.writeFile(settings, JSON.stringify(badPlan));
  const failed = spawnSync(
    process.execPath,
    [
      path.join(root, "dist/packages/cli/src/main.js"),
      "native-connectivity",
      original,
      "--settings",
      settings,
      "--out",
      path.join(dir, "bad"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(failed.status, 1);
  assert.equal(
    JSON.parse(failed.stderr).error.code,
    "INVALID_NATIVE_CONNECTIVITY",
  );
  await assert.rejects(fs.stat(path.join(dir, "bad")), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(original), inputBytes);
});

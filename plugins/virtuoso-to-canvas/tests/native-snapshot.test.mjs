import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runLocal } from "../dist/packages/canvas-local/index.js";
import { nativeExample } from "./native-fixture.mjs";
import { canvas, reopenProject, root, withCanvas } from "./canvas.mjs";
import { nativePortOrientation } from "../dist/packages/virtuoso-import/adapter/native-snapshot.js";
import { readNativeConnectivity } from "../dist/packages/virtuoso-import/core/index.js";

async function convertArray(t, prefix) {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "vc-native-source-test-"),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const s = nativeExample(prefix),
    port = s.terminals[0],
    i = s.instances[0],
    input = i.terminals[0].netId,
    supply = i.terminals[1].netId;
  port.name = "IN<1>,CLK";
  s.nativeConnectivity.ports[0].members = ["IN<1>", "CLK"];
  const marker = structuredClone(i);
  Object.assign(marker, {
    id: "IP",
    name: "IP",
    arrayCount: 1,
    position: [0.5, 0.125],
    orientation: "MXR90",
    transform: [[0.5, 0.125], "MXR90", 1],
    library: "local",
    cell: "side-marker",
    symbolId: "asymmetric-marker",
    terminals: [],
  });
  s.symbols.push({
    id: marker.symbolId,
    terminals: [],
    shapes: [
      {
        type: "polygon",
        layer: "pin",
        points: [
          [0, -0.05],
          [0, 0.05],
          [0.15, 0],
        ],
      },
      {
        type: "textDisplay",
        layer: "pin",
        bbox: [
          [-0.7, -0.2],
          [-0.1, 0.2],
        ],
      },
    ],
  });
  s.instances.push(marker);
  s.nativeConnectivity.instances.push({
    id: marker.id,
    members: [marker.name],
  });
  port.pins = [{ instanceId: marker.id, worldCenter: [0.4, 0.25] }];
  s.shapes = [
    {
      id: "bus",
      layer: "wire",
      type: "line",
      netId: input,
      points: [[0, 0.125], marker.position],
    },
    {
      id: "stub",
      layer: "wire",
      type: "line",
      netId: supply,
      points: [
        [0, -0.125],
        [0, -0.126],
      ],
    },
    {
      id: "bus-label",
      type: "label",
      layer: "wire",
      netId: input,
      text: "IN<1>,CLK",
      attachedWireId: "bus",
      position: [0.3, 0.2],
    },
    {
      id: "note",
      type: "label",
      layer: "text",
      netId: null,
      text: "Review",
      position: [0.3, 0.75],
    },
    { id: "decoration", type: "ellipse", layer: "drawing", netId: null },
  ];
  const file = path.join(dir, "source.json"),
    out = path.join(dir, "converted");
  await fs.writeFile(file, JSON.stringify(s));
  const cmd = (args) =>
    spawnSync(
      process.execPath,
      [path.join(root, "dist/packages/cli/src/main.js"), ...args],
      { encoding: "utf8" },
    );
  const result = cmd(["native-convert", file, "--out", out, "--scale", "auto"]);
  assert.equal(result.status, 0, result.stderr);
  const project = JSON.parse(
      await fs.readFile(path.join(out, "project.icproj.json")),
    ),
    report = JSON.parse(await fs.readFile(path.join(out, "report.json")));
  return { dir, file, out, cmd, s, project, report };
}

test("native-convert maps a real array, routes a mixed bus to an asymmetrical port marker, and reports the drawing", async (t) => {
  const { dir, file, cmd, s, project, report } = await convertArray(t);
  const d = project.documents[0],
    formal = d.netlist.terminals[0],
    p = d.instances.find((i) => i.id === formal.interfaceInstanceIds[0]);
  assert.deepEqual(p.coordinate, [380, 380]);
  assert.equal(p.rotation, 270);
  assert.equal(p.mirror, "vertical");
  assert.deepEqual(report.geometry.ports[0].orientation.outward, [0, 1]);
  const [landing] = await withCanvas(project, [
    { tool: "inspect", args: { target: { kind: "object", id: p.id } } },
  ]);
  assert.deepEqual(landing.pins[0].connection.contactPoint, { x: 380, y: 380 });
  assert.deepEqual(landing.pins[0].connection.outward, { x: 0, y: 1 });
  assert.deepEqual(
    formal.signal.members.map((m) => m.name),
    ["IN<1>", "CLK"],
  );
  assert.deepEqual(report.geometry.ports[0].figureCenter, [0.4, 0.25]);
  assert.equal(report.verifiedDeviceEndpoints, 4);
  assert.deepEqual(d.instanceGroups[0].memberIds, [
    report.sourceMembers["L<0>"],
    report.sourceMembers["L<1>"],
  ]);
  assert.equal(d.routes.length, 2);
  assert.equal(report.geometry.labels.length, 3);
  const bus = d.routes.find((r) => r.members?.length === 2);
  assert.equal(bus.end.terminal[0], p.id);
  assert(d.junctions.find((j) => j.id === bus.start.junction).contactAnchor);
  const stub = report.geometry.wires.find((w) => w.sourceShape === "stub");
  assert.notDeepEqual(stub.actual[0], stub.actual.at(-1));
  assert.deepEqual(
    report.sourceDrawingShapesOmitted.map((s) => s.id),
    ["decoration"],
  );
  assert(
    d.annotations.some(
      (a) => a.visible !== false && a.bind?.memberEndpoints?.length === 2,
    ),
  );
  assert(d.drafting.objects.some((o) => o.content?.runs?.includes("Review")));
  const reopened = await reopenProject(project);
  const saved = reopened.documents[0];
  assert.deepEqual(saved.netlist.terminals[0].signal.members.map((m) => m.name), ["IN<1>", "CLK"]);
  assert.deepEqual(saved.instanceGroups[0].memberIds, d.instanceGroups[0].memberIds);
  const [inputNet, clk, ref] = await withCanvas(
    reopened,
    ["IN<1>", "CLK", "REF"].map((name) => ({
      tool: "inspect",
      args: { target: { kind: "net", name } },
    })),
  );
  assert.deepEqual(
    inputNet.terminals.filter((t) => t.pinName === "1").map((t) => t.instanceId),
    [report.sourceMembers["L<0>"]],
  );
  assert.deepEqual(
    clk.terminals.filter((t) => t.pinName === "1").map((t) => t.instanceId),
    [report.sourceMembers["L<1>"]],
  );
  assert.deepEqual(
    ref.terminals.map((t) => t.instanceId).sort(),
    Object.values(report.sourceMembers).sort(),
  );
  const evdir = path.join(dir, "members");
  assert.equal(cmd(["native-evidence", file, "--out", evdir]).status, 0);
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(evdir, "members.json"))),
    readNativeConnectivity(s),
  );
  s.nativeConnectivity.signals[2].pins.pop();
  await fs.writeFile(file, JSON.stringify(s));
  const rejected = cmd([
    "native-convert",
    file,
    "--out",
    path.join(dir, "bad"),
  ]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /NATIVE_EVIDENCE_MISMATCH/);
  await assert.rejects(fs.access(path.join(dir, "bad")), { code: "ENOENT" });
});

for (const prefix of ["L", "R"]) {
  test(`electrical export of the reopened ${prefix} resistor array`, async (t) => {
    const { dir, out, project } = await convertArray(t, prefix);
    const outputPath = path.join(dir, "source-v3.json");
    const calls = [{ tool: "netlist_code", args: { action: "read", format: "spice" } }];
    // 0.17.135 only exports v2. Start the v3 control at a verified MCP release.
    if (canvas.version.localeCompare("0.17.162", "en", { numeric: true }) >= 0) {
      calls.push({
        tool: "export_file",
        args: { artifact: "eda-source-v3", documentId: project.topDocumentId, outputPath },
      });
    }
    const [spice, eda] = await runLocal(canvas, out, calls);
    assert.ok(spice.ok, JSON.stringify(spice.value));
    const { netlist } = spice.value;
    if (prefix === "L") {
      assert.equal(netlist.status, "blocked");
      assert.equal(netlist.text, null);
      const errors = netlist.diagnostics.filter((d) => d.severity === "error");
      assert.deepEqual(errors.map((d) => d.code), ["WRONG_REFERENCE_PREFIX", "WRONG_REFERENCE_PREFIX"]);
      for (const reference of ["L0", "L1"])
        assert.ok(errors.some((d) => d.message.includes(reference)));
      if (eda) {
        assert.equal(eda.ok, false);
        assert.equal(eda.value.error.code, "EDA_SOURCE_UNSUPPORTED");
        assert.match(eda.value.error.message, /WRONG_REFERENCE_PREFIX/);
        await assert.rejects(fs.access(outputPath), { code: "ENOENT" });
      }
      return;
    }

    assert.equal(netlist.status, "ready");
    assert.deepEqual(netlist.text.trim().split(/\r?\n/), [
      ".subckt resistor_example IN_1_ CLK",
      "R0 IN_1_ REF {Rbias}",
      "R1 CLK REF {Rbias}",
      ".ends resistor_example",
    ]);
    if (!eda) return;
    assert.ok(eda.ok, JSON.stringify(eda.value));
    const source = JSON.parse(await fs.readFile(outputPath, "utf8"));
    assert.equal(source.schema, "analog-canvas-eda-source-v3");
    const [cell] = source.circuits;
    assert.equal(cell.sourceDocumentId, project.topDocumentId);
    const nets = new Map(cell.nets.map((n) => [n.id, n.name]));
    assert.deepEqual(cell.ports[0].members.map((m) => [m.name, nets.get(m.netId)]),
      [["IN<1>", "IN<1>"], ["CLK", "CLK"]]);
    const [group] = cell.instanceGroups;
    assert.equal(group.referencePrefix, "R");
    assert.equal(group.leaderId, group.memberIds[0]);
    assert.equal(group.memberIds.length, 2);
    assert.equal(cell.instances.length, 2);
    for (const [i, id] of group.memberIds.entries()) {
      const part = cell.instances.find((item) => item.id === id);
      assert.equal(part.reference, "R" + i);
      assert.equal(part.deviceClass, "resistor");
      assert.deepEqual(part.sourceParameters, { value: "{Rbias}" });
      assert.deepEqual(part.nodes.map((n) => [n.pinName, n.sourcePinName, nets.get(n.netId)]),
        [["P", "1", i === 0 ? "IN<1>" : "CLK"], ["N", "2", "REF"]]);
    }
  });
}

test("port direction follows the standard marker view, orientation and available source geometry", () => {
  const marker = {
    library: "basic",
    cell: "ipin",
    view: "symbol",
    position: [1, 2],
  };
  const outward = {
    R0: [1, 0],
    R90: [0, -1],
    R180: [-1, 0],
    R270: [0, 1],
    MX: [1, 0],
    MY: [-1, 0],
    MXR90: [0, -1],
    MYR90: [0, 1],
  };
  for (const [orientation, expected] of Object.entries(outward)) {
    const r = nativePortOrientation({ ...marker, orientation });
    assert.equal(r.status, "resolved");
    assert.deepEqual(r.outward, expected);
    assert.equal(
      r.mirror,
      orientation.startsWith("M") ? "vertical" : undefined,
    );
  }
  const p = { ...marker, orientation: "R0" };
  assert.deepEqual(
    nativePortOrientation({ ...p, cell: "opin" }).outward,
    [-1, 0],
  );
  assert.deepEqual(
    nativePortOrientation({ ...p, cell: "iopin", view: "symbolr" }).outward,
    [1, 0],
  );
  assert.equal(
    nativePortOrientation({ ...p, cell: "custom" }).status,
    "unverified",
  );
  assert.equal(
    nativePortOrientation({ ...p, transform: [[2, 1], "MY", 1] }).reason,
    "inconsistent-marker-transform",
  );
});

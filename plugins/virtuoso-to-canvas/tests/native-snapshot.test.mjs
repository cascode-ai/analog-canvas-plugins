import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { nativeExample } from "./native-fixture.mjs";
import { root, withCanvas } from "./canvas.mjs";
import { nativePortOrientation } from "../dist/packages/virtuoso-import/adapter/native-snapshot.js";
import { readNativeConnectivity } from "../dist/packages/virtuoso-import/core/index.js";

test("native-convert maps a real array, routes a mixed bus to an asymmetrical port marker, and reports the drawing", async (t) => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "vc-native-source-test-"),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const s = nativeExample(),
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
  const [clk, ref] = await withCanvas(
    project,
    ["CLK", "REF"].map((name) => ({
      tool: "inspect",
      args: { target: { kind: "net", name } },
    })),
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

test("native-convert can keep a name-only Cell Pin at its OA insertion", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vc-port-position-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const s = nativeExample("R");
  const port = s.terminals[0];
  port.name = "IN<1>,CLK";
  port.pins = [{ instanceId: null, worldCenter: [-9, 2.25] }];
  s.nativeConnectivity.ports[0].members = ["IN<1>", "CLK"];
  s.instances[0].properties = [{ name: "r", type: "string", value: "1k" }];
  s.shapes = [{
    id: "bus",
    layer: "wire",
    type: "line",
    netId: s.instances[0].terminals[0].netId,
    points: [[0, 0.125], [0, 0.25]],
  }];
  const input = path.join(dir, "source.json");
  await fs.writeFile(input, JSON.stringify(s));
  const convert = async (name, flags) => {
    const out = path.join(dir, name);
    const receipt = spawnSync(process.execPath, [
      path.join(root, "dist/packages/cli/src/main.js"),
      "native-convert", input, "--out", out, "--scale", "160", ...flags,
    ], { encoding: "utf8" });
    assert.equal(receipt.status, 0, receipt.stderr || receipt.stdout);
    return {
      project: JSON.parse(await fs.readFile(path.join(out, "project.icproj.json"))),
      report: JSON.parse(await fs.readFile(path.join(out, "report.json"))),
    };
  };
  const fixed = await convert("source", ["--port-placement", "source"]);
  const defaultStyle = await convert("stub", []);
  assert.equal(fixed.report.geometry.ports[0].placement, "source");
  assert.equal(defaultStyle.report.geometry.ports[0].placement, "stub");

  const doc = fixed.project.documents[0];
  const reportPort = fixed.report.geometry.ports[0];
  const marker = doc.instances.find((part) => part.id === reportPort.instanceId);
  assert.deepEqual(marker.coordinate, [-1140, 40]);
  assert.deepEqual(doc.netlist.terminals[0].signal.members.map((member) => member.name),
    ["IN<1>", "CLK"]);
  assert.deepEqual(fixed.report.geometry.wires[0].actual, [[300, 380], [300, 360]]);
  assert(doc.routes[0].end.junction);
  const label = doc.annotations.find((row) =>
    row.visible !== false && row.anchor.kind === "route" &&
    row.anchor.routeId === doc.routes[0].id && row.bind?.memberEndpoints?.length === 2
  );
  assert(label);

  const queries = ["IN<1>", "CLK"].map((name) => ({
    tool: "inspect", args: { target: { kind: "net", name } },
  })).concat(["spice", "spectre"].map((format) => ({
    tool: "netlist_code", args: { action: "read", format },
  })));
  const [high, clock, spice, spectre] = await withCanvas(fixed.project, queries);
  const [oldHigh, oldClock, oldSpice, oldSpectre] = await withCanvas(defaultStyle.project, queries);
  const endpoints = (net) => net.terminals.map(({ instanceId, pinName, memberId }) =>
    [instanceId, pinName, memberId]).sort();
  for (const [after, before] of [[high, oldHigh], [clock, oldClock]]) {
    assert(after.terminals.some(({ instanceId }) => instanceId === marker.id));
    assert.deepEqual(endpoints(after), endpoints(before));
  }
  for (const [after, before] of [[spice, oldSpice], [spectre, oldSpectre]]) {
    assert.equal(after.netlist.status, "ready", JSON.stringify({ before: before.netlist, after: after.netlist }));
    assert.equal(after.netlist.text, before.netlist.text);
  }

  const position = { x: -1120, y: 40 };
  const edits = [
    { kind: "move", target: { kind: "instance", id: marker.id }, position },
    { kind: "move-annotation", annotationId: label.id, position: { x: 316, y: 367 } },
  ];
  const editedFile = path.join(dir, "edited.icproj.json");
  const [, moved, editedHigh, editedClock, editedSpice, editedSpectre] =
    await withCanvas(fixed.project, [
      { tool: "apply_actions", args: { actions: edits } },
      { tool: "inspect", args: { target: { kind: "object", id: marker.id } } },
      ...queries,
      { tool: "export_file", args: { artifact: "project", outputPath: editedFile } },
    ]);
  assert.deepEqual(moved.placement.position, position);
  const edited = JSON.parse(await fs.readFile(editedFile)).documents[0];
  const movedLabel = edited.annotations.find((row) => row.id === label.id);
  assert.equal(movedLabel.anchor.routeId, label.anchor.routeId);
  assert.notDeepEqual(movedLabel.anchor, label.anchor);
  assert.deepEqual(movedLabel.bind, label.bind);
  assert.deepEqual(endpoints(editedHigh), endpoints(high));
  assert.deepEqual(endpoints(editedClock), endpoints(clock));
  assert.equal(editedSpice.netlist.text, spice.netlist.text);
  assert.equal(editedSpectre.netlist.text, spectre.netlist.text);
});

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

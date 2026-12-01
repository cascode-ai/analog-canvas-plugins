import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { canvas, emptyProject, root, withCanvas } from "./canvas.mjs";
import { runLocal } from "../dist/packages/canvas-local/index.js";
import { externalSubcircuitSymbolId } from "../dist/packages/virtuoso-import/adapter/generic-box.js";
import { bindChildProject } from "../dist/packages/virtuoso-import/adapter/native-hierarchy.js";
import { convertDesign, loadCatalog } from "../dist/packages/virtuoso-import/adapter/index.js";
import { prepareMappings } from "../dist/packages/virtuoso-import/core/index.js";
import { commonSource } from "./common-source.mjs";

const placement = (x, y) => ({
  position: { x, y },
  rotation: 0,
  mirror: "none",
});
function port(cell, id, name, direction, netId, x) {
  cell.instances.push({ id, symbolId: "port", placement: placement(x, 120) });
  cell.netlist.terminals.push({
    id: "formal-" + id,
    name,
    direction,
    netId,
    interfaceInstanceIds: [id],
  });
  return { instanceId: id, pinName: "P" };
}
async function canonical(base, name, input, beforeExport = []) {
  const dir = path.join(base, name);
  await fs.mkdir(dir);
  const inputFile = path.join(dir, "project.icproj.json"),
    output = path.join(dir, "export.icproj.json");
  await fs.writeFile(inputFile, JSON.stringify(input));
  const results = await runLocal(canvas, dir, [
    ...beforeExport,
    { tool: "export_file", args: { artifact: "project", outputPath: output } },
  ]);
  for (const result of results) assert(result.ok, JSON.stringify(result.value));
  return {
    file: output,
    project: JSON.parse(await fs.readFile(output, "utf8")),
  };
}

test("bind-child mounts one editable Cell for every external caller and preserves the parent and child circuits", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vc-child-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const parent = emptyProject("Top"),
    child = emptyProject("Load"),
    top = parent.documents[0],
    body = child.documents[0],
    definition = "formerly-external";
  parent.externalSubcircuitDefinitions = [
    {
      id: definition,
      name: "Load",
      formalParameters: [],
      interfaceStatus: "declared",
      terminals: [
        { id: "a-ext", name: "A", direction: "input" },
        { id: "b-ext", name: "B", direction: "output" },
      ],
      presentation: {
        minimumBodySize: { width: 100, height: 80 },
        pinPlacements: [
          { terminalId: "a-ext", side: "west", offset: -20 },
          { terminalId: "b-ext", side: "east", offset: 20 },
        ],
      },
    },
  ];
  const type = externalSubcircuitSymbolId(definition);
  for (const [id, x] of [
    ["Xfirst", 0],
    ["Xsecond", 180],
  ])
    top.instances.push({
      id,
      reference: id === "Xfirst" ? "I42" : id,
      symbolId: type,
      placement: placement(x, 0),
      netlist: {
        parameters: {},
        binding: { kind: "external-subcircuit", definitionId: definition },
      },
    });
  for (const [name, ordinal] of [
    ["A", 0],
    ["B", 1],
  ]) {
    const direction = ordinal ? "output" : "input",
      net = "shared-" + name;
    top.nets.push({
      id: net,
      terminals: [
        port(top, "P" + name, "terminal" + name, direction, net, ordinal * 120),
        ...["Xfirst", "Xsecond"].map((instanceId) => ({
          instanceId,
          pinName: name,
        })),
      ],
    });
  }
  body.instances.push({
    id: "RLoad",
    reference: "RLoad",
    symbolId: "resistor",
    placement: placement(0, 0),
    netlist: {
      parameters: { value: "12k" },
      binding: { kind: "primitive", deviceClass: "resistor" },
    },
  });
  // A child's independent formal pin order can differ from its old external caller.
  for (const [name, ordinal] of [
    ["B", 1],
    ["A", 0],
  ]) {
    const net = "shared-" + name;
    body.nets.push({
      id: net,
      terminals: [
        port(
          body,
          "P" + name,
          name,
          ordinal ? "output" : "input",
          net,
          ordinal * 120,
        ),
        { instanceId: "RLoad", pinName: ordinal ? "2" : "1" },
      ],
    });
  }
  const p = await canonical(dir, "parent", parent),
    c = await canonical(dir, "child", child);
  const {recordCellSource}=await import("../dist/packages/virtuoso-import/adapter/source-evidence.js");
  const {fixture}=await import("./fixture.mjs");
  for(const [input,id] of [[p,"Xfirst"],[c,"RLoad"]]){
    const saved=structuredClone(input.project),doc=saved.documents[0],snapshot=fixture();
    recordCellSource(saved,doc.id,snapshot,[{instanceId:id,sourceInstanceId:"R1",memberName:"R1",pinMap:{PLUS:"A",MINUS:"B"}}],doc.instances);
    await fs.writeFile(input.file,JSON.stringify(saved));
  }
  const settings = path.join(dir, "binding.json"),
    out = path.join(dir, "bound");
  await fs.writeFile(
    settings,
    JSON.stringify({ version: 1, instanceIds: ["Xfirst"] }),
  );
  const invoke = spawnSync(
    process.execPath,
    [
      path.join(root, "dist/packages/cli/src/main.js"),
      "bind-child",
      p.file,
      "--child",
      c.file,
      "--settings",
      settings,
      "--out",
      out,
    ],
    { encoding: "utf8" },
  );
  assert.equal(invoke.status, 0, invoke.stderr);
  const report = JSON.parse(
    await fs.readFile(path.join(out, "report.json"), "utf8"),
  );
  assert.equal(report.linkedInstances, 2);
  assert.equal(report.verifiedNets, 4);
  assert.deepEqual(report.movedPinLandings, []);
  const project = JSON.parse(
    await fs.readFile(path.join(out, "project.icproj.json"), "utf8"),
  );
  assert.equal(project.documents.length, 2);
  const [caller, sub] = project.documents;
  const evidence=project.source.files.map(f=>JSON.parse(f.content.text));
  assert.deepEqual(evidence.map(f=>f.documentId).sort(),[caller.id,sub.id].sort());
  assert.equal(evidence.find(f=>f.documentId===caller.id).instances[0].canvasIdentity.target.childDocumentId,sub.id);
  for (const id of ["Xfirst", "Xsecond"]) {
    const i = caller.instances.find((i) => i.id === id);
    const target = i.target ?? project.defaults.instancesByType[i.type].target;
    assert.equal(target.kind, "subcircuit");
    assert.equal(target.childDocumentId, sub.id);
    assert.match(i.type, /^hierarchical-symbol-/);
  }
  const [a, load, deck] = await withCanvas(project, [
    {
      tool: "inspect",
      args: {
        documentId: caller.id,
        target: { kind: "net", name: "terminalA" },
      },
    },
    {
      tool: "inspect",
      args: { documentId: sub.id, target: { kind: "net", name: "A" } },
    },
    { tool: "netlist_code", args: { action: "read", documentId: caller.id } },
  ]);
  assert.equal(a.terminals.filter((t) => t.pinName === "A").length, 2);
  assert(
    load.terminals.some((t) => t.instanceId === "RLoad" && t.pinName === "1"),
  );
  assert.match(deck.netlist.text, /\.subckt Load B A/i);
  assert.match(deck.netlist.text, /RLoad A B 12k/i);
  assert.match(deck.netlist.text, /X42 terminalB terminalA Load/i);
  assert.deepEqual(report.referenceChanges, [
    { documentId: top.id, instanceId: "Xfirst", from: "I42", to: "X42" },
  ]);
  assert.deepEqual(
    report.netlists.map((n) => [n.format, n.status]),
    [
      ["spice", "ready"],
      ["spectre", "ready"],
    ],
  );
  const plain = structuredClone(parent);
  delete plain.externalSubcircuitDefinitions[0].presentation;
  plain.documents[0].presentation.grid = 1;
  const precise = plain.documents[0].instances.find((i) => i.id === "Xfirst");
  precise.placement = {
    position: { x: -142, y: 126 },
    mirror: "x",
    rotation: 90,
  };
  const original = await canonical(dir, "default-box", plain);
  await t.test("binds a schema 89 child with oriented artwork into a schema 88 parent", {
    skip: c.project.schemaVersion < 89 && "requires a Canvas MCP writer for schema 89",
  }, async () => {
    const older = { ...original.project, schemaVersion: 88 };
    const symbol = {
      schemaVersion: 1,
      id: "load-artwork",
      name: "Load artwork",
      viewBox: { x: -40, y: -40, width: 80, height: 80 },
      pins: [
        {
          name: "A", direction: "north", at: { x: 0, y: -40 }, role: "input",
          presentation: { visibility: "visible", showName: true, nameOrientation: "along-pin" },
        },
        {
          name: "B", direction: "east", at: { x: 40, y: 0 }, role: "output",
          presentation: { visibility: "visible" },
        },
      ],
      primitives: [{ kind: "line", from: { x: 0, y: -40 }, to: { x: 40, y: 0 } }],
      variants: [],
    };
    const oriented = await canonical(dir, "oriented-child", c.project, [{
      tool: "circuit_selection",
      args: { documentId: body.id, actions: [{
        kind: "set-cell-symbol-artwork",
        symbolMode: "custom",
        artworkText: JSON.stringify(symbol),
        pinMap: { A: { pinName: "A" }, B: { pinName: "B" } },
      }] },
    }]);
    const bound = await bindChildProject(older, oriented.project, {
      version: 1,
      instanceIds: ["Xfirst"],
    }, canvas);
    assert.equal(bound.project.schemaVersion, oriented.project.schemaVersion);
    assert.equal(bound.report.verifiedNets, 4);
    const imported = bound.project.documents.find((d) => d.id === body.id);
    const pin = imported.presentation.cellSymbol.artwork.symbol.pins.find((p) => p.name === "A");
    assert.equal(pin.presentation.nameOrientation, "along-pin");
  });
  const model = (id, name) => ({
    id,
    language: "spice",
    entry: "body.spice",
    revision: 0,
    dependencies: [],
    files: [
      {
        path: "body.spice",
        text: ".subckt " + name + " A B\nR1 A B 1k\n.ends " + name + "\n",
      },
    ],
  });
  original.project.modelSources = [model("parent-model", "ParentHelper")];
  const separate = structuredClone(c.project);
  separate.modelSources = [model("child-model", "ChildHelper")];
  const defaultBox = await bindChildProject(
    original.project,
    separate,
    { version: 1, instanceIds: ["Xfirst"] },
    canvas,
  );
  assert.deepEqual(defaultBox.report.modelSourceIds, [
    "parent-model",
    "child-model",
  ]);
  assert.deepEqual(defaultBox.project.modelSources.map((s) => s.id).sort(), [
    "child-model",
    "parent-model",
  ]);
  const [oldPins] = await withCanvas(original.project, [
    {
      tool: "inspect",
      args: { documentId: top.id, target: { kind: "object", id: "Xfirst" } },
    },
  ]);
  const at = oldPins.pins.find((p) => p.name === "A").connection.gridLanding;
  const old = original.project.documents[0],
    anchor = { instanceId: "Xfirst", pinName: "A" };
  old.junctions.push({
    id: "pin-bus",
    role: "route-anchor",
    coordinate: [at.x, at.y],
    contactAnchor: anchor,
    members: [{ id: "lane-a" }, { id: "lane-b" }],
  });
  (old.connections.contacts ??= []).push([
    { junction: "pin-bus", memberId: "lane-a" },
    { terminal: ["Xfirst", "A"] },
  ]);
  old.connections.unrouted.push([
    { junction: "pin-bus", memberId: "lane-b" },
    { terminal: ["Xfirst", "B"] },
  ]);
  separate.documents[0].presentation.cellSymbol = {
    minimumBodySize: { width: 180, height: 120 },
    pinPlacements: [
      { terminalId: "formal-PA", side: "west", offset: 20 },
      { terminalId: "formal-PB", side: "east", offset: -20 },
    ],
  };
  const shifted = await bindChildProject(
    original.project,
    separate,
    { version: 1, instanceIds: ["Xfirst"] },
    canvas,
  );
  const change = shifted.report.reanchoredJunctions.find(
    (j) => j.junctionId === "pin-bus",
  );
  assert.deepEqual(change.from, [at.x, at.y]);
  assert.notDeepEqual(change.to, change.from);
  assert.deepEqual(
    shifted.project.documents[0].junctions.find((j) => j.id === "pin-bus")
      .coordinate,
    change.to,
  );
  const duplicate = structuredClone(p.project);
  duplicate.documents[0].instances.find((i) => i.id === "Xsecond").name =
    "X42";
  await assert.rejects(
    bindChildProject(
      duplicate,
      c.project,
      { version: 1, instanceIds: ["Xfirst"] },
      canvas,
    ),
    /Reference X42 would collide/,
  );
  const blocked = structuredClone(c.project);
  blocked.documents[0].instances.find((i) => i.id === "RLoad").name = "Ibad";
  await assert.rejects(
    bindChildProject(
      p.project,
      blocked,
      { version: 1, instanceIds: ["Xfirst"], requireReadyNetlist: true },
      canvas,
    ),
    /netlist blocked.*WRONG_REFERENCE_PREFIX/s,
  );
  const invalid = structuredClone(c.project);
  invalid.documents[0].netlist.terminals[0].direction = "passive";
  await assert.rejects(
    bindChildProject(
      p.project,
      invalid,
      { version: 1, externalDefinitionIds: [definition] },
      canvas,
    ),
    /directions disagree/,
  );
  const conflict = structuredClone(c.project);
  conflict.documents[0].netlist.name = "Top";
  await assert.rejects(
    bindChildProject(
      p.project,
      conflict,
      { version: 1, instanceIds: ["Xfirst"] },
      canvas,
    ),
    /Duplicate Cell/,
  );
});

test("bind-child draws the child Cell with its caller's source symbol, so no pin or wire moves", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vc-child-art-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // A triangle whose origin is its input pin, as Virtuoso symbols often are. The generated
  // Cell box is centred on its origin, so it would move both pins.
  const source = commonSource();
  const buffer = source.instances.find((i) => i.id === "X1"),
    master = source.symbols.find((m) => m.id === "buffer-symbol");
  buffer.position = [0.375, 0.375];
  buffer.transform = [buffer.position, "R0", 1];
  for (const [n, t] of master.terminals.entries()) t.pins[0].worldCenter = t.pins[0].localCenter = [0.75 * n, 0];
  master.bbox = [[0, -0.125], [0.75, 0.125]];
  master.shapes = [
    { id: "body", layer: "device", type: "polygon", points: [[0.125, -0.125], [0.125, 0.125], [0.625, 0]] },
    { id: "in", layer: "device", type: "line", points: [[0, 0], [0.125, 0]] },
    { id: "out", layer: "device", type: "line", points: [[0.625, 0], [0.75, 0]] },
  ];
  const runtime = { root };
  const builtin = JSON.parse(await fs.readFile(path.join(root, "rules/builtin/mappings.json"), "utf8"));
  const mapping = prepareMappings(source, builtin, await loadCatalog(runtime)).settings;
  const parent = (await convertDesign(source, mapping, { runtime, canvas })).canvasProject;
  const top = parent.documents[0];
  const caller = top.instances.find((i) => i.name === "X1");
  assert.match(caller.type, /^virtuoso-source-/, "the parent draws X1 with its source artwork");

  const leaf = emptyProject("buffer"),
    body = leaf.documents[0];
  body.instances.push({
    id: "RLoad", reference: "RLoad", symbolId: "resistor", placement: placement(0, 0),
    netlist: { parameters: { value: "1k" }, binding: { kind: "primitive", deviceClass: "resistor" } },
  });
  for (const [name, direction, pin, x] of [["A", "input", "1", 0], ["Y", "output", "2", 120]])
    body.nets.push({
      id: "net-" + name,
      terminals: [port(body, "P" + name, name, direction, "net-" + name, x), { instanceId: "RLoad", pinName: pin }],
    });
  const child = (await canonical(dir, "child", leaf)).project;

  const bound = await bindChildProject(parent, child, { version: 1, instanceIds: [caller.id] }, canvas);
  assert.deepEqual(bound.report.movedPinLandings, []);
  const after = bound.project.documents.find((d) => d.id === top.id);
  assert.deepEqual(after.routes, top.routes);
  assert.deepEqual(after.junctions, top.junctions);
  const cell = bound.project.documents.find((d) => d.id === child.topDocumentId);
  assert.deepEqual(
    cell.presentation.cellSymbol.artwork.symbol.primitives.find((p) => p.kind === "polygon").points,
    [{ x: 20, y: 20 }, { x: 20, y: -20 }, { x: 100, y: 0 }],
  );
  const rebound = after.instances.find((i) => i.id === caller.id);
  assert.match(rebound.type, /^hierarchical-symbol-/);
  assert.equal((rebound.target ?? bound.project.defaults.instancesByType[rebound.type].target).childDocumentId, cell.id);
});

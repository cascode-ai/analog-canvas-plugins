import test from "node:test";
import assert from "node:assert/strict";
import { planMosBodies } from "../dist/packages/virtuoso-import/adapter/native-bulk.js";
import { commonSource } from "./common-source.mjs";
import { canvas, root, resolverFor, withCanvas } from "./canvas.mjs";
import { convertNativeSnapshot } from "../dist/packages/virtuoso-import/adapter/native-snapshot.js";
import { convertDesign } from "../dist/packages/virtuoso-import/adapter/index.js";
import { resolveUserConfig } from "../dist/packages/virtuoso-import/core/index.js";
import { resolveRouteGeometry } from "../packages/virtuoso-import/engine/canvas_geometry.mjs";

const mapping = {
  version: 1,
  devices: Object.fromEntries(
    ["nmos", "pmos"].map((type) => [
      "fixture/" + type,
      {
        symbol: type,
        pins: { D: "D", G: "G", S: "S", B: "B" },
        parameters: {},
      },
    ]),
  ),
};
function schematic() {
  const s = commonSource(),
    n = s.instances[0];
  Object.assign(n, {
    library: "fixture",
    cell: "nmos",
    orientation: "R0",
    transform: [[0, 0], "R0", 1],
  });
  const p = structuredClone(n);
  Object.assign(p, {
    id: "M2",
    name: "M2",
    cell: "pmos",
    position: [2, 0],
    transform: [[2, 0], "R0", 1],
  });
  s.shapes = [];
  s.terminals = [];
  s.instances = [n, p];
  s.symbols = [s.symbols[0]];
  for (const t of p.terminals) {
    t.netId = t.name === "B" ? "VDD" : t.name;
    t.pins[0].worldCenter[0] += 2;
  }
  s.nets = [
    ...new Set(s.instances.flatMap((i) => i.terminals.map((t) => t.netId))),
  ].map((id) => ({
    id,
    name: id,
    isGlobal: false,
    numBits: 1,
    terminals: s.instances.flatMap((i) =>
      i.terminals
        .filter((t) => t.netId === id)
        .map((t) => ({ instanceId: i.id, pinName: t.name })),
    ),
  }));
  s.nativeConnectivity = {
    version: 1,
    instances: s.instances.map((i) => ({ id: i.id, members: [i.id] })),
    nets: s.nets.map(({ id }) => ({ id, members: [id], signalNames: [id] })),
    pins: s.instances.flatMap((i) =>
      i.terminals.map((t) => ({
        instanceId: i.id,
        pin: t.name,
        members: [t.name],
        masterWidth: 1,
        width: 1,
        widthOK: true,
      })),
    ),
    ports: [],
    signals: s.nets.map((net) => ({
      name: net.id,
      pins: net.terminals.map((t) => ({
        instanceId: t.instanceId,
        pin: t.pinName,
        offset: 0,
      })),
      ports: [],
    })),
  };
  return s;
}
const style = (values) =>
  resolveUserConfig({ version: 1, presentation: values }).presentation;
test("native MOS bodies use a dashed local tie or a named stub and retain their nets when hidden", async () => {
  const source = schematic(),
    runtime = { root };
  const visible = await convertNativeSnapshot(source, mapping, {
    runtime,
    canvas,
  });
  const d = visible.project.documents[0],
    routes = d.routes.filter((r) => r.presentation === "bulk-dashed");
  assert.equal(visible.report.verifiedDeviceEndpoints, 8);
  const [inspected] = await withCanvas(visible.project, [
    {
      tool: "inspect",
      args: {
        target: { kind: "pins", instanceIds: d.instances.map((i) => i.id) },
      },
    },
  ]);
  for (const row of visible.report.geometry.pins.filter(
    (p) => p.sourcePin === "B",
  )) {
    const i = inspected.instances.find(
      (i) => i.id === visible.report.sourceMembers[row.sourceInstance],
    );
    const pin = i.pins.find((pin) => pin.name === "B");
    assert.deepEqual(row.actual, [
      pin.connection.contactPoint.x,
      pin.connection.contactPoint.y,
    ]);
    assert.notDeepEqual(
      pin.connection.gridLanding,
      pin.connection.contactPoint,
    );
  }
  assert.equal(routes.length, 2);
  assert(d.instances.every((i) => i.variant === "textbook-3terminal"));
  const tied = routes.find((r) => r.legs?.at(-1).terminal);
  assert.equal(tied.start.terminal[1], "B");
  assert.equal(tied.legs.at(-1).terminal[1], "S");
  assert(tied.legs.some((l) => l.bend));
  const stub = routes.find((r) => r.end?.junction);
  assert(d.annotations.some((a) => a.anchor?.routeId === stub.id));
  const hidden = await convertNativeSnapshot(source, mapping, {
    runtime,
    canvas,
    presentation: style({ bulkVisibility: "hide-power-ground" }),
  });
  assert.equal(hidden.project.documents[0].routes.length, 0);
  assert.equal(hidden.report.verifiedDeviceEndpoints, 8);
});
test("scalar MOS bodies use the same default and allow plain net labels", async () => {
  const result = await convertDesign(schematic(), mapping, {
    runtime: { root },
    presentation: { version: 1, ...style({ plainLabels: true }) },
  });
  const d = result.project.documents[0],
    routes = d.routes.filter((r) => r.presentation === "bulk-dashed");
  assert.equal(routes.length, 2);
  const stub = routes.find(
    (r) => r.legs.at(-1).to.endpoint.kind === "junction",
  );
  assert(
    d.annotations.some(
      (a) =>
        a.netId === stub.netId && a.formatOverride?.runs[0].value === "VDD",
    ),
  );
  for (const route of routes) {
    const points = resolveRouteGeometry(
      d,
      resolverFor(result.project),
      route,
    ).centerline;
    assert(points.length >= 2);
  }
});

test("a drawn B arm stops at the shared conductor before styling or hiding it", () => {
  const wires = [
    ["arm", "B", "corner"],
    ["arm2", "corner", "tee"],
    ["trunk", "S", "tee"],
    ["rail", "tee", "port"],
  ].map(([route, from, to]) => ({ route, from, to }));
  const body = {
    instance: "M1",
    pin: "B",
    point: "B",
    nets: ["ref"],
    names: ["vDd"],
    at: [0, 0],
  };
  for (const hide of [false, true]) {
    const plan = {
      points: [],
      wires: wires.map((w) => ({ id: w.route, from: w.from, to: w.to })),
    };
    const result = planMosBodies(
      plan,
      wires,
      new Set(["B", "S", "port"]),
      [body],
      style({
        bulkVisibility: hide ? "hide-power-ground" : "all",
      }),
    );
    assert.deepEqual([...result[hide ? "hidden" : "dashed"]], ["arm", "arm2"]);
    assert.deepEqual(
      plan.wires.map((w) => w.id),
      hide ? ["trunk", "rail"] : ["arm", "arm2", "trunk", "rail"],
    );
    assert.deepEqual(result.fallback, []);
  }
});

test("an external B pin stays a normal signal wire", async () => {
  const source = schematic();
  const p = source.instances[1];
  p.cell = "logic-block";
  const at = p.terminals.find((t) => t.name === "B").pins[0].worldCenter;
  source.shapes = [
    {
      id: "external-b",
      type: "line",
      layer: "wire",
      netId: "VDD",
      points: [at, [at[0] + 0.5, at[1]]],
    },
  ];
  const result = await convertNativeSnapshot(source, mapping, {
    runtime: { root },
    canvas,
  });
  const d = result.project.documents[0];
  const wire = result.report.geometry.wires.find(
    (w) => w.sourceShape === "external-b",
  );
  assert.equal(
    d.routes.find((r) => r.id === wire.routeId).presentation,
    undefined,
  );
  const scalar = await convertDesign(source, mapping, { runtime: { root } });
  const part = scalar.project.documents[0].instances.find(
    (i) => i.reference === p.id,
  );
  const routes = scalar.project.documents[0].routes.filter((r) =>
    [r.start, r.legs.at(-1).to.endpoint].some(
      (e) => e.instanceId === part.id && e.pinName === "B",
    ),
  );
  assert(routes.length > 0);
  assert(routes.every((r) => r.presentation !== "bulk-dashed"));
});

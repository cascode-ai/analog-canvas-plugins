// Synthetic topology-only data. No foundry models or company design information.
// A parent whose block "blk" has a vector pin D<1:0>, and the block's own schematic:
//   parent: X1.D<1:0> on N<1:0>; R1.PLUS on N<1>, R2.PLUS on N<0>; R1/R2.MINUS on gnd!; X1.Y on OUT.
//   child:  Cell Pin D<1:0> (input), Y (output); R1 from D<1> to Y, R2 from D<0> to Y.
const pin = (point) => ({ worldCenter: point, localCenter: point, instanceId: null });
const expand = (name) => {
  const m = /^(.*)<(\d+):(\d+)>$/.exec(name);
  if (!m) return [name];
  const [a, b] = [Number(m[2]), Number(m[3])], step = a > b ? -1 : 1;
  return Array.from({ length: Math.abs(a - b) + 1 }, (_, i) => `${m[1]}<${a + i * step}>`);
};
function device(id, library, cell, symbolId, position, terminals, parameters = []) {
  return {
    id, name: id, library, cell, view: "symbol", symbolId, position, orientation: "R0",
    transform: [position, "R0", 1], arrayCount: 1, properties: [], effectiveCdfParameters: parameters,
    terminals: terminals.map(([name, netId, direction, at]) => ({ name, netId, direction, pins: [pin(at)] })),
  };
}
const resistor = (id, at, plus, minus) =>
  device(id, "analogLib", "res", "res-symbol", at, [
    ["PLUS", plus, "inputOutput", [at[0], at[1] + 0.125]],
    ["MINUS", minus, "inputOutput", [at[0], at[1] - 0.125]],
  ], [{ name: "r", type: "string", value: "1k" }]);
const master = (id, instance, shapes = []) => ({
  id, bbox: [[-0.25, -0.25], [0.25, 0.25]], shapes,
  terminals: instance.terminals.map((t) => ({
    name: t.name, direction: t.direction, netId: null,
    pins: [pin([t.pins[0].worldCenter[0] - instance.position[0], t.pins[0].worldCenter[1] - instance.position[1]])],
  })),
});
const marker = (id, cell, position) => ({
  ...device(id, "basic", cell, cell + "-symbol", position, []),
  simulationInfo: { status: "unavailable", simulators: [] },
});
const markerSymbol = (cell, direction) => ({
  id: cell + "-symbol", bbox: [[0, 0], [0, 0]], shapes: [],
  terminals: [{ name: cell, direction, netId: null, pins: [pin([0, 0])] }],
});

function snapshot(cell, instances, symbols, ports, shapes) {
  const devices = instances.filter((i) => i.library !== "basic");
  const netIds = [...new Set([...devices.flatMap((i) => i.terminals.map((t) => t.netId)), ...ports.map((p) => p.netId)])];
  const nets = netIds.map((id) => ({
    id, name: id, isGlobal: id.endsWith("!"), numBits: expand(id).length,
    terminals: devices.flatMap((i) => i.terminals.filter((t) => t.netId === id).map((t) => ({ instanceId: i.id, pinName: t.name }))),
  }));
  const signals = [...new Set(netIds.flatMap(expand))].map((name) => ({
    name,
    pins: devices.flatMap((i) => i.terminals.flatMap((t) => {
      const offset = expand(t.netId).indexOf(name);
      return offset < 0 ? [] : [{ instanceId: i.id, pin: t.name, offset }];
    })),
    ports: ports.flatMap((p) => {
      const offset = expand(p.netId).indexOf(name);
      return offset < 0 ? [] : [{ id: p.id, offset }];
    }),
  }));
  return {
    format: "analog-agent.schematic", schemaVersion: 1,
    source: { library: "demo", cell, view: "schematic" },
    coordinates: { yAxis: "up", dbuPerUserUnit: 160 },
    instances, symbols, nets,
    terminals: ports.map((p) => ({
      id: p.id, name: p.name, netId: p.netId, direction: p.direction,
      pins: [{ instanceId: p.marker, worldCenter: p.at, localCenter: [0, 0] }],
    })),
    shapes, warnings: [],
    nativeConnectivity: {
      version: 1,
      instances: instances.map((i) => ({ id: i.id, members: [i.id] })),
      nets: netIds.map((id) => ({ id, members: expand(id), signalNames: expand(id) })),
      pins: devices.flatMap((i) => i.terminals.map((t) => {
        const members = expand(t.name);
        return { instanceId: i.id, pin: t.name, members, masterWidth: members.length, width: members.length, widthOK: true };
      })),
      ports: ports.map((p) => ({ id: p.id, members: expand(p.name), width: expand(p.name).length })),
      signals,
    },
  };
}

/** The parent: an unmapped block with a two-bit vector pin and its loads. */
export function busParent() {
  const block = device("X1", "mylib", "blk", "blk-symbol", [1, 0], [
    ["D<1:0>", "N<1:0>", "input", [0.75, 0]],
    ["Y", "OUT", "output", [1.25, 0]],
  ]);
  const r1 = resistor("R1", [0, 0.5], "N<1>", "gnd!"),
    r2 = resistor("R2", [0.5, 0.5], "N<0>", "gnd!");
  const outline = {
    id: "body", layer: "device", type: "polygon",
    points: [[-0.25, -0.125], [0.25, -0.125], [0.25, 0.125], [-0.25, 0.125]],
  };
  return snapshot("top", [block, r1, r2],
    [master("blk-symbol", block, [outline]), master("res-symbol", r1)], [],
    [{ id: "w-bus", netId: "N<1:0>", type: "line", layer: "wire", points: [[0.75, 0], [0.75, -0.25]] }]);
}

/** The block's own schematic, with Cell Pins D<1:0> and Y, and optionally an unconnected VDD. */
export function busChild({ floatingPort = false } = {}) {
  const r1 = resistor("R1", [0, 0], "D<1>", "Y"),
    r2 = resistor("R2", [0.5, 0], "D<0>", "Y");
  const pd = marker("PD", "ipin", [-0.5, 0.5]),
    py = marker("PY", "opin", [1, -0.5]),
    pv = marker("PV", "ipin", [-0.5, -0.5]);
  return snapshot("blk", [r1, r2, pd, py, ...(floatingPort ? [pv] : [])],
    [master("res-symbol", r1), markerSymbol("ipin", "input"), markerSymbol("opin", "output")],
    [
      { id: "D", name: "D<1:0>", netId: "D<1:0>", direction: "input", marker: "PD", at: [-0.5, 0.5] },
      { id: "Y", name: "Y", netId: "Y", direction: "output", marker: "PY", at: [1, -0.5] },
      ...(floatingPort ? [{ id: "V", name: "VDD", netId: "VDD", direction: "input", marker: "PV", at: [-0.5, -0.5] }] : []),
    ],
    []);
}

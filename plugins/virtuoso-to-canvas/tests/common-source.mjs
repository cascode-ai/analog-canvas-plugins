// Synthetic topology-only data. No foundry models or company design information.
// A mirrored NMOS with a resistor load drives an unmapped buffer block:
//   IN -> M1.G; M1.D, R1.MINUS, X1.A on MID; R1.PLUS on VDD; M1.S, M1.B on gnd!; X1.Y -> OUT.
const pin = (point) => ({worldCenter: point, localCenter: point, instanceId: null});
const terminal = (name, netId, direction, point) => ({name, netId, direction, pins: [pin(point)]});
const wire = (id, netId, points) => ({id, netId, type: 'line', layer: 'wire', points});
const device = (id, library, cell, symbolId, position, orientation, terminals, parameters = []) => ({
  id, name: id, library, cell, view: 'symbol', symbolId, position, orientation, transform: [position, orientation, 1],
  arrayCount: 1, properties: [], effectiveCdfParameters: parameters, terminals});
const portInstance = (id, cell, position) => ({...device(id, 'basic', cell, cell + '-symbol', position, 'R0', []),
  simulationInfo: {status: 'unavailable', simulators: []}});

export function commonSource() {
  const m1 = device('M1', 'gpdk045', 'nmos1v', 'nmos-symbol', [0, 0], 'MY', [
    terminal('D', 'MID', 'inputOutput', [-0.0625, 0.125]),
    terminal('G', 'IN', 'input', [0.125, 0]),
    terminal('S', 'gnd!', 'inputOutput', [-0.0625, -0.125]),
    terminal('B', 'gnd!', 'inputOutput', [-0.0625, 0]),
  ], [{name: 'w', type: 'string', value: '1u'}, {name: 'l', type: 'string', value: '45n'}]);
  const r1 = device('R1', 'analogLib', 'res', 'res-symbol', [-0.0625, 0.5], 'R0', [
    terminal('PLUS', 'VDD', 'inputOutput', [-0.0625, 0.625]),
    terminal('MINUS', 'MID', 'inputOutput', [-0.0625, 0.375]),
  ], [{name: 'r', type: 'string', value: 'Rload'}]);
  const x1 = device('X1', 'mylib', 'buffer', 'buffer-symbol', [0.75, 0.375], 'R0', [
    terminal('A', 'MID', 'input', [0.375, 0.375]),
    terminal('Y', 'OUT', 'output', [1.125, 0.375]),
  ]);
  const master = (id, instance, origin) => ({id, bbox: [[-0.25, -0.25], [0.25, 0.25]], shapes: [],
    terminals: instance.terminals.map(t => ({name: t.name, direction: t.direction, netId: null,
      pins: [pin([t.pins[0].worldCenter[0] - origin[0], t.pins[0].worldCenter[1] - origin[1]])]}))});
  return {
    format: 'analog-agent.schematic', schemaVersion: 1,
    source: {library: 'demo', cell: 'common_source', view: 'schematic'},
    coordinates: {yAxis: 'up', dbuPerUserUnit: 160},
    instances: [m1, r1, x1, portInstance('PIN_IN', 'ipin', [0.5, 0]), portInstance('PIN_OUT', 'opin', [1.375, 0.375])],
    symbols: [master('nmos-symbol', m1, [0, 0]), master('res-symbol', r1, [-0.0625, 0.5]),
      master('buffer-symbol', x1, [0.75, 0.375]),
      {id: 'ipin-symbol', terminals: [{name: 'ipin', direction: 'input', netId: null, pins: [pin([0, 0])]}], shapes: [], bbox: [[0, 0], [0, 0]]},
      {id: 'opin-symbol', terminals: [{name: 'opin', direction: 'output', netId: null, pins: [pin([0, 0])]}], shapes: [], bbox: [[0, 0], [0, 0]]}],
    nets: [
      {id: 'IN', name: 'IN', isGlobal: false, numBits: 1, terminals: [{instanceId: 'M1', pinName: 'G'}]},
      {id: 'MID', name: 'MID', isGlobal: false, numBits: 1, terminals: [{instanceId: 'M1', pinName: 'D'},
        {instanceId: 'R1', pinName: 'MINUS'}, {instanceId: 'X1', pinName: 'A'}]},
      {id: 'OUT', name: 'OUT', isGlobal: false, numBits: 1, terminals: [{instanceId: 'X1', pinName: 'Y'}]},
      {id: 'VDD', name: 'VDD', isGlobal: false, numBits: 1, terminals: [{instanceId: 'R1', pinName: 'PLUS'}]},
      {id: 'gnd!', name: 'gnd!', isGlobal: true, numBits: 1, terminals: [{instanceId: 'M1', pinName: 'S'},
        {instanceId: 'M1', pinName: 'B'}]},
    ],
    terminals: [
      {id: 'IN', name: 'IN', netId: 'IN', direction: 'input', pins: [{instanceId: 'PIN_IN', worldCenter: [0.5, 0], localCenter: [0, 0]}]},
      {id: 'OUT', name: 'OUT', netId: 'OUT', direction: 'output', pins: [{instanceId: 'PIN_OUT', worldCenter: [1.375, 0.375], localCenter: [0, 0]}]},
    ],
    shapes: [
      wire('w-in', 'IN', [[0.5, 0], [0.125, 0]]),
      wire('w-drain', 'MID', [[-0.0625, 0.125], [-0.0625, 0.375]]),
      wire('w-mid', 'MID', [[-0.0625, 0.25], [0.375, 0.25], [0.375, 0.375]]),
      wire('w-out', 'OUT', [[1.125, 0.375], [1.375, 0.375]]),
      wire('w-vdd', 'VDD', [[-0.0625, 0.625], [-0.0625, 0.8125]]),
      wire('w-gnd', 'gnd!', [[-0.0625, -0.125], [-0.0625, -0.3125]]),
      {id: 'label-mid', netId: 'MID', type: 'label', layer: 'wire', position: [0.25, 0.28125], text: 'MID'},
    ],
    warnings: [],
  };
}

export function triangleCircuit() {
  const source = commonSource();
  source.symbols.find((master) => master.id === 'buffer-symbol').shapes = [
    {
      id: 'body',
      layer: 'device',
      type: 'polygon',
      points: [[-0.25, -0.125], [-0.25, 0.125], [0.25, 0]],
    },
    { id: 'input-lead', layer: 'device', type: 'line', points: [[-0.375, 0], [-0.25, 0]] },
    { id: 'output-lead', layer: 'device', type: 'line', points: [[0.25, 0], [0.375, 0]] },
  ];
  return source;
}

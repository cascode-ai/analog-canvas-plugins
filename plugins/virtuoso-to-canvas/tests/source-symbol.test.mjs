import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { canvas, root, withCanvas } from './canvas.mjs';
import { commonSource } from './common-source.mjs';
import { prepareMappings } from '../dist/packages/virtuoso-import/core/index.js';
import { convertDesign, loadCatalog } from '../dist/packages/virtuoso-import/adapter/index.js';

function triangleCircuit() {
  const source = commonSource();
  source.symbols.find((master) => master.id === 'buffer-symbol').shapes = [
    {
      id: 'body',
      layer: 'device',
      type: 'polygon',
      points: [
        [-0.25, -0.125],
        [-0.25, 0.125],
        [0.25, 0],
      ],
    },
    {
      id: 'input-lead',
      layer: 'device',
      type: 'line',
      points: [
        [-0.375, 0],
        [-0.25, 0],
      ],
    },
    {
      id: 'output-lead',
      layer: 'device',
      type: 'line',
      points: [
        [0.25, 0],
        [0.375, 0],
      ],
    },
  ];
  return source;
}
const runtime = { root };
const builtin = JSON.parse(await fs.readFile(new URL('../rules/builtin/mappings.json', import.meta.url)));
const catalog = await loadCatalog(runtime);
test('an unmapped source outline, contacts and nets survive offline import and Canvas readback', async () => {
  const source = triangleCircuit();
  const mapping = prepareMappings(source, builtin, catalog).settings;
  const { project } = await convertDesign(source, mapping, { runtime });
  const inst = project.documents[0].instances.find((i) => i.reference === 'X1');
  const artwork = project.componentDefinitions?.find((c) => c.symbol.id === inst.symbolId);
  assert.ok(artwork, 'offline Project captures the source symbol');
  const points = [
    { x: -40, y: 20 },
    { x: -40, y: -20 },
    { x: 40, y: 0 },
  ];
  assert.deepEqual(artwork.symbol.primitives.find((p) => p.kind === 'polygon')?.points, points);
  const [contacts, mid, out] = await withCanvas(project, [
    { tool: 'inspect', args: { target: { kind: 'pins', instanceIds: [inst.id] } } },
    ...['MID', 'OUT'].map((name) => ({ tool: 'inspect', args: { target: { kind: 'net', name } } })),
  ]);
  assert.deepEqual(
    contacts.instances[0].pins.map((p) => [p.name, p.localPosition]),
    [
      ['A', { x: -60, y: 0 }],
      ['Y', { x: 60, y: 0 }],
    ],
  );
  for (const [net, terminal] of [
    [mid, 'A'],
    [out, 'Y'],
  ])
    assert.deepEqual(
      net.terminals.filter((t) => t.instanceId === inst.id).map((t) => t.pinName),
      [terminal],
    );
  const checked = await convertDesign(source, mapping, { runtime, canvas });
  assert.match(checked.svg, /-40,20 -40,-20 40,0/);
});

test('source artwork and requested boxes can share a Project with native components', async () => {
  const source = triangleCircuit();
  // Both masters carry valid artwork. Only the unknown buffer should use it.
  source.symbols.find((s) => s.id === 'res-symbol').shapes = source.symbols.find(
    (s) => s.id === 'buffer-symbol',
  ).shapes;
  const mapping = prepareMappings(source, builtin, catalog).settings;
  mapping.devices['analogLib/res'] = { symbol: 'generic-box' };
  const { project, report } = await convertDesign(source, mapping, { runtime });
  assert.deepEqual(report.sourceSymbols, ['X1']);
  assert.deepEqual(report.genericBoxes, ['R1']);
  const fallback=project.componentDefinitions.find(c => c.symbol.id.startsWith('external-subcircuit-symbol-'));
  assert.ok(fallback.generatedFrom);
  assert(fallback.symbol.pins.every(pin => pin.presentation.showName));
  const [parts] = await withCanvas(project, [
    { tool: 'inspect', args: { target: { kind: 'document' }, detail: 'parts' } },
  ]);
  assert.match(parts.parts.find((p) => p.name === 'R1').symbol, /^external-subcircuit-symbol-/);
  assert.match(parts.parts.find((p) => p.name === 'X1').symbol, /^virtuoso-source-/);
  assert.equal(parts.parts.find((p) => p.name === 'M1').symbol, 'nmos');
});

test('unsupported device ink falls back explicitly and identifies every omitted shape', async () => {
  const source = triangleCircuit();
  const master = source.symbols.find((s) => s.id === 'buffer-symbol');
  master.shapes.push({ id: 'curved-body', type: 'arc', layer: 'device' });
  const mapping = prepareMappings(source, builtin, catalog).settings;
  const { project, report } = await convertDesign(source, mapping, { runtime });
  const representation = report.representations.find((r) => r.instanceId === 'X1');
  assert.equal(representation.kind, 'generic-box');
  assert.equal(representation.reason, 'unsupported-shape');
  assert.equal(representation.sourceSymbolId, 'buffer-symbol');
  assert.deepEqual(
    representation.shapes.map((s) => [s.sourceId, s.status]),
    [
      ['body', 'omitted'],
      ['input-lead', 'omitted'],
      ['output-lead', 'omitted'],
      ['curved-body', 'omitted'],
    ],
  );
  const [out] = await withCanvas(project, [{ tool: 'inspect', args: { target: { kind: 'net', name: 'OUT' } } }]);
  assert(out.terminals.some((t) => t.pinName === 'Y'));
});

test('duplicate source master terminal names stop import before choosing a contact', async () => {
  const source = triangleCircuit();
  const master = source.symbols.find((s) => s.id === 'buffer-symbol');
  master.terminals.push(structuredClone(master.terminals[0]));
  await assert.rejects(
    convertDesign(source, { version: 1, devices: {} }, { runtime }),
    (error) => error.code === 'DUPLICATE_ID' && error.message.includes('buffer-symbol'),
  );
});

test('a master terminal drawn with several pin figures falls back to a box that keeps its nets', async () => {
  const source = triangleCircuit();
  const master = source.symbols.find((s) => s.id === 'buffer-symbol');
  master.terminals[1].pins.push({ worldCenter: [0, 0.25], localCenter: [0, 0.25], instanceId: null });
  // The exporter writes every master figure onto the instance terminal as well.
  const x1 = source.instances.find((i) => i.id === 'X1');
  x1.terminals[1].pins.push({ worldCenter: [x1.position[0], x1.position[1] + 0.25], localCenter: [0, 0.25], instanceId: null });
  const mapping = prepareMappings(source, builtin, catalog).settings;
  const { project, report } = await convertDesign(source, mapping, { runtime });
  const item = report.representations.find((r) => r.instanceId === 'X1');
  assert.deepEqual([item.kind, item.reason], ['generic-box', 'ambiguous-master-pin']);
  assert(item.shapes.every((s) => s.status === 'omitted'));
  assert.deepEqual(report.mergedPinFigures, [{ sourceId: 'X1', pin: 'Y', figures: 2 }]);
  const [out, mid] = await withCanvas(project, [
    { tool: 'inspect', args: { target: { kind: 'net', name: 'OUT' } } },
    { tool: 'inspect', args: { target: { kind: 'net', name: 'MID' } } },
  ]);
  assert(out.terminals.some((t) => t.pinName === 'Y'));
  assert(mid.terminals.some((t) => t.pinName === 'A'));
});

test('each evaluated outline, rotation, mirror and magnification keeps its source contacts and nets', async () => {
  const fixture = triangleCircuit();
  const source = { ...fixture, instances: [], symbols: [], nets: [], shapes: [], terminals: [] };
  const portMaster = fixture.symbols.find((s) => s.id === 'ipin-symbol');
  source.symbols.push(portMaster);
  // Expected source-world directions for a master contact on its +X axis.
  const orientations = [
    ['R0', 1, 0],
    ['R90', 0, 1],
    ['R180', -1, 0],
    ['R270', 0, -1],
    ['MX', 1, 0],
    ['MY', -1, 0],
    ['MXR90', 0, 1],
    ['MYR90', 0, -1],
  ];
  const expected = [];
  for (const [i, [orientation, dx, dy]] of orientations.entries()) {
    const master = structuredClone(fixture.symbols.find((s) => s.id === 'buffer-symbol'));
    master.id = 'evaluated-' + i;
    // Vary the evaluated master independently of its placement and scale.
    master.shapes[0].points[0][1] = -(i + 1) / 16;
    const inst = structuredClone(fixture.instances.find((s) => s.name === 'X1'));
    const position = [i * 4, 0],
      factor = (i % 2) + 1;
    Object.assign(inst, {
      id: 'X' + i,
      name: 'X' + i,
      position,
      orientation,
      symbolId: master.id,
      transform: [position, orientation, factor],
    });
    source.symbols.push(master);
    source.instances.push(inst);
    for (const terminal of inst.terminals) {
      const sign = terminal.name === 'A' ? -1 : 1;
      const at = (distance) => [position[0] + sign * dx * distance, position[1] + sign * dy * distance];
      const contact = at(0.375 * factor),
        outside = at(0.375 * factor + 0.25),
        name = inst.id + terminal.name;
      terminal.netId = name;
      terminal.pins[0].worldCenter = contact;
      const port = structuredClone(fixture.instances.find((s) => s.name === 'PIN_IN'));
      Object.assign(port, { id: name, name, position: outside, transform: [outside, 'R0', 1] });
      source.instances.push(port);
      source.terminals.push({
        id: name,
        name,
        netId: name,
        direction: 'input',
        pins: [{ instanceId: name, worldCenter: outside, localCenter: [0, 0] }],
      });
      source.shapes.push({
        id: 'wire-' + name,
        type: 'line',
        layer: 'wire',
        netId: name,
        points: [contact, outside],
      });
      source.nets.push({
        id: name,
        name,
        isGlobal: false,
        numBits: 1,
        terminals: [{ instanceId: inst.id, pinName: terminal.name }],
      });
      expected.push({
        name,
        instance: inst.id,
        pin: terminal.name,
        x: contact[0] * 160 + 300,
        y: -contact[1] * 160 + 400,
      });
    }
  }
  const settings = prepareMappings(source, builtin, catalog).settings;
  const { project, report } = await convertDesign(source, settings, { runtime });
  assert.equal(report.sourceSymbols.length, 8);
  const devices = project.documents[0].instances.filter((p) => p.reference?.startsWith('X'));
  assert.equal(new Set(devices.map((p) => p.symbolId)).size, 8);
  for (const [i, instance] of devices.entries()) {
    const artwork = project.componentDefinitions.find((c) => c.symbol.id === instance.symbolId).symbol;
    assert.equal(artwork.primitives[0].points[0].y, (i + 1) * 10 * ((i % 2) + 1));
  }
  const [pins, ...nets] = await withCanvas(project, [
    { tool: 'inspect', args: { target: { kind: 'pins', instanceIds: devices.map((i) => i.id) } } },
    ...expected.map((e) => ({ tool: 'inspect', args: { target: { kind: 'net', name: e.name } } })),
  ]);
  const expectedPlacements = [
    [0, 'none'],
    [270, 'none'],
    [180, 'none'],
    [90, 'none'],
    [180, 'horizontal'],
    [0, 'horizontal'],
    [90, 'vertical'],
    [270, 'vertical'],
  ];
  for (const [i, placement] of expectedPlacements.entries()) {
    const target = pins.instances.find((p) => p.reference === 'X' + i).placement;
    assert.deepEqual([target.rotation, target.mirror], placement, orientations[i][0]);
  }
  for (const [i, e] of expected.entries()) {
    const instance = pins.instances.find((p) => p.reference === e.instance);
    const pin = instance.pins.find((p) => p.name === e.pin);
    assert.deepEqual(pin.connection.contactPoint, { x: e.x, y: e.y }, e.name);
    assert(
      nets[i].terminals.some((t) => t.instanceId === instance.id && t.pinName === e.pin),
      e.name,
    );
  }
});

test('source text and non-device shapes have explicit dispositions alongside the preserved outline', async () => {
  const source = triangleCircuit();
  source.symbols
    .find((s) => s.id === 'buffer-symbol')
    .shapes.push(
      { id: 'property', type: 'textDisplay', layer: 'device', text: 'simulator-model' },
      { id: 'pin-marker', type: 'rect', layer: 'pin' },
    );
  const settings = prepareMappings(source, builtin, catalog).settings;
  const { report } = await convertDesign(source, settings, { runtime });
  const shape = report.representations.find((r) => r.instanceId === 'X1');
  assert.equal(shape.kind, 'source-symbol');
  assert.deepEqual(
    shape.shapes.slice(-2).map((s) => [s.sourceId, s.status, s.reason]),
    [
      ['property', 'omitted', 'source-text-not-rendered'],
      ['pin-marker', 'omitted', 'non-device-layer'],
    ],
  );
});

test('older snapshots with missing geometry or a nested-master warning fall back with identifiable causes', async () => {
  for (const [reason, change] of [
    [
      'source-artwork-unavailable',
      (_s, m) => {
        delete m.shapes;
      },
    ],
    [
      'nested-source-graphics-unavailable',
      (s, m) => {
        s.warnings.push('Symbol ' + m.id + ' contains nested instances/mosaics not exported');
      },
    ],
    [
      'master-pin-location-unavailable',
      (_s, m) => {
        m.terminals[0].pins = [];
      },
    ],
    [
      'pin-transform-mismatch',
      (s) => {
        s.instances.find((i) => i.id === 'X1').transform[2] = 2;
      },
    ],
  ]) {
    const s = triangleCircuit();
    change(
      s,
      s.symbols.find((m) => m.id === 'buffer-symbol'),
    );
    const mapping = prepareMappings(s, builtin, catalog).settings;
    const { report } = await convertDesign(s, mapping, { runtime });
    const item = report.representations.find((r) => r.instanceId === 'X1');
    assert.deepEqual([item.kind, item.reason], ['generic-box', reason]);
  }
});

test('a source pin shows its name where the master labels it, inside the body past its lead', async () => {
  const source = triangleCircuit();
  // OA draws the pin name A on the pin layer; Y has no label.
  source.symbols.find((master) => master.id === 'buffer-symbol').shapes.push({
    id: 'name-A', layer: 'pin', type: 'label', text: 'A', position: [-0.2, 0], visible: true,
  });
  const mapping = prepareMappings(source, builtin, catalog).settings;
  const { project } = await convertDesign(source, mapping, { runtime });
  const inst = project.documents[0].instances.find((i) => i.reference === 'X1');
  const pins = project.componentDefinitions.find((c) => c.symbol.id === inst.symbolId).symbol.pins;
  const a = pins.find((p) => p.name === 'A').presentation, y = pins.find((p) => p.name === 'Y').presentation;
  assert.deepEqual([a.showName, a.leadLength], [true, 20]);
  assert.notEqual(y.showName, true);
  const checked = await convertDesign(source, mapping, { runtime, canvas });
  assert.match(checked.svg, />A</);
  assert.doesNotMatch(checked.svg, />Y</);
});

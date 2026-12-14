// Each fixture schematic converts to a Project file that the pinned Canvas MCP
// opens in local mode and verifies, with the instances, Nets and port labels
// the fixture describes. Everything is read back from the delivered file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {fixture} from './fixture.mjs';
import {commonSource} from './common-source.mjs';
import {canvas, root, withCanvas, resolverFor} from './canvas.mjs';
import {prepareMappings} from '../dist/packages/virtuoso-import/core/index.js';
import {convertDesign, loadCatalog} from '../dist/packages/virtuoso-import/adapter/index.js';
import {resolveEndpointConnection, resolveRouteGeometry} from '../packages/virtuoso-import/engine/canvas_geometry.mjs';

const runtime = {root}, catalog = await loadCatalog(runtime);
const builtin = JSON.parse(await fs.readFile(new URL('../rules/builtin/mappings.json', import.meta.url), 'utf8'));
const convert = (source, options = {}) =>
  convertDesign(source, prepareMappings(source, builtin, catalog).settings, {runtime, ...options});

test('an unmapped port marker identifies the master and the required contact before drawing', async () => {
  const source = commonSource();
  const marker = source.instances.find(i => i.id === 'PIN_IN');
  marker.cell = 'iopin';
  marker.view = 'symbolr';
  await assert.rejects(convert(source), error => {
    assert.equal(error.code, 'PORT_MAPPING_REQUIRED');
    assert.match(error.message, /basic\/iopin .*PIN_IN.*port pin P.*mappings.json/);
    return true;
  });
});

// Supply markers appear as `<Net>.<pin>`; devices and Cell Pins by their names.
const cases = [
  {name: 'resistor pair', source: fixture, devices: {R1: 'resistor', R2: 'resistor'}, ports: ['VIN', 'VIN'],
    nets: {VIN: ['R1.1', 'R2.1', 'VIN.P', 'VIN.P'], GND: ['R1.2', 'R2.2', 'GND.P', 'GND.P']},
    netlistErrors: []},
  // Canvas wants a model target for a MOS, which a schema 48 file cannot carry.
  // It hides the box's legacy-declaration error behind it.
  {name: 'common source', source: commonSource, devices: {M1: 'nmos', R1: 'resistor', X1: 'box'}, ports: ['IN', 'OUT'],
    nets: {IN: ['M1.G', 'IN.P'], MID: ['M1.D', 'R1.2', 'X1.A'], OUT: ['X1.Y', 'OUT.P'], VDD: ['R1.1', 'VDD.P'],
      0: ['M1.S', 'M1.B', '0.0']},
    netlistErrors: ['MISSING_MODEL_TARGET']},
];

for (const expected of cases) test(`${expected.name} converts to a Project the pinned Canvas MCP opens and verifies`, async () => {
  const result = await convert(expected.source(), {canvas});
  const {validation} = result, delivered = result.canvasProject;
  assert.equal(validation.opened, 'opened');
  assert.equal(delivered.schemaVersion, validation.projectFileVersion);
  assert.deepEqual(validation.erc.filter(d => d.severity === 'error'), []);
  assert.deepEqual(validation.blockingVisual, []);
  assert.deepEqual(validation.netlistDiagnostics.filter(d => d.severity === 'error').map(d => d.code), expected.netlistErrors);
  assert.equal(validation.counts.errors, expected.netlistErrors.length);

  const [document] = await withCanvas(delivered, [{tool: 'inspect', args: {target: {kind: 'document'}, detail: 'parts'}}]);
  // Instances: every source device as its mapped symbol, and nothing else named.
  const named = document.parts.filter(p => p.name && p.symbol !== 'port');
  assert.deepEqual(Object.fromEntries(named.map(p => [p.name, p.symbol.startsWith('external-subcircuit-symbol-') ? 'box' : p.symbol])),
    expected.devices);
  // Port labels: each Cell Pin is a port whose drawn label reads its name.
  const ports = document.parts.filter(p => p.symbol === 'port');
  assert.deepEqual(ports.map(p => p.name).sort(), expected.ports);
  const portObjects = await withCanvas(delivered, ports.map(p => ({tool: 'inspect', args: {target: {kind: 'object', id: p.id}}})));
  for (const [index, port] of ports.entries())
    assert(portObjects[index].annotations.some(a => a.visible && a.resolvedText === port.name), `label of ${port.name}`);
  // Nets: exactly the fixture's, each with exactly its members.
  assert.deepEqual(document.nets.map(n => n.name).sort(), Object.keys(expected.nets).sort());
  const partName = new Map(document.parts.map(p => [p.id, p]));
  const reads = await withCanvas(delivered, Object.keys(expected.nets).map(name => ({tool: 'inspect', args: {target: {kind: 'net', name}}})));
  for (const [index, name] of Object.keys(expected.nets).entries()) {
    const members = reads[index].terminals.map(t => `${partName.get(t.instanceId).name ?? name}.${t.pinName}`);
    assert.deepEqual(members.sort(), [...expected.nets[name]].sort(), `Net ${name}`);
  }
});

test('the plugin places every pin and wire where the pinned Canvas MCP does', async () => {
  for (const expected of cases) {
    const {project} = await convert(expected.source());
    const doc = project.documents[0], resolver = resolverFor(project);
    const [pins, region] = await withCanvas(project, [
      {tool: 'inspect', args: {target: {kind: 'pins', instanceIds: doc.instances.map(i => i.id)}}},
      {tool: 'inspect', args: {target: {kind: 'region', bbox: {x: -10000, y: -10000, width: 20000, height: 20000}}}},
    ]);
    for (const instance of pins.instances) for (const pin of instance.pins) {
      const ours = resolveEndpointConnection(doc, resolver, {kind: 'terminal', instanceId: instance.id, pinName: pin.name});
      assert(ours, `${instance.id}.${pin.name}`);
      assert.deepEqual({contactPoint: ours.contactPoint, gridLanding: ours.gridLanding, outward: ours.outward},
        {contactPoint: pin.connection.contactPoint, gridLanding: pin.connection.gridLanding, outward: pin.connection.outward},
        `${expected.name}: ${instance.symbolId} ${instance.id}.${pin.name}`);
    }
    assert.equal(region.routes.length, doc.routes.length);
    for (const wire of region.routes)
      assert.deepEqual(resolveRouteGeometry(doc, resolver, doc.routes.find(r => r.id === wire.id)).centerline, wire.polyline,
        `${expected.name}: route ${wire.id}`);
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import {canvas, root, withCanvas} from './canvas.mjs';
import {commonSource} from './common-source.mjs';
import {prepareMappings} from '../dist/packages/virtuoso-import/core/index.js';
import {convertDesign, loadCatalog} from '../dist/packages/virtuoso-import/adapter/index.js';

function triangleCircuit() {
  const source = commonSource();
  source.symbols.find(master => master.id === 'buffer-symbol').shapes = [
    {id: 'body', layer: 'device', type: 'polygon', points: [[-0.25, -0.125], [-0.25, 0.125], [0.25, 0]]},
    {id: 'input-lead', layer: 'device', type: 'line', points: [[-0.375, 0], [-0.25, 0]]},
    {id: 'output-lead', layer: 'device', type: 'line', points: [[0.25, 0], [0.375, 0]]},
  ];
  return source;
}
const runtime = {root};
const builtin = JSON.parse(await fs.readFile(new URL('../rules/builtin/mappings.json', import.meta.url)));
const catalog = await loadCatalog(runtime);
test('an unmapped source outline, contacts and nets survive offline import and Canvas readback', async () => {
  const source = triangleCircuit();
  const mapping = prepareMappings(source, builtin, catalog).settings;
  const {project} = await convertDesign(source, mapping, {runtime});
  const inst = project.documents[0].instances.find(i => i.reference === 'X1');
  const artwork = project.componentDefinitions?.find(c => c.symbol.id === inst.symbolId);
  assert.ok(artwork, 'offline Project captures the source symbol');
  const points = [{x:-40,y:20}, {x:-40,y:-20}, {x:40,y:0}];
  assert.deepEqual(artwork.symbol.primitives.find(p => p.kind === 'polygon')?.points, points);
  const [contacts, mid, out] = await withCanvas(project, [
    {tool: 'inspect', args: {target: {kind: 'pins', instanceIds: [inst.id]}}},
    ...['MID','OUT'].map(name => ({tool: 'inspect',args: {target: {kind:'net',name}}})),
  ]);
  assert.deepEqual(contacts.instances[0].pins.map(p => [p.name,p.localPosition]), [
    ['A',{x:-60,y:0}], ['Y',{x:60,y:0}],
  ]);
  for (const [net, terminal] of [[mid,'A'],[out,'Y']])
    assert.deepEqual(net.terminals.filter(t => t.instanceId === inst.id).map(t => t.pinName), [terminal]);
  const checked = await convertDesign(source, mapping, {runtime, canvas});
  assert.match(checked.svg, /-40,20 -40,-20 40,0/);
});

test('source artwork and requested boxes can share a Project with native components', async () => {
  const source = triangleCircuit();
  // Both masters carry valid artwork. Only the unknown buffer should use it.
  source.symbols.find(s => s.id === 'res-symbol').shapes = source.symbols.find(s => s.id === 'buffer-symbol').shapes;
  const mapping = prepareMappings(source, builtin, catalog).settings;
  mapping.devices['analogLib/res'] = {symbol:'generic-box'};
  const {project,report} = await convertDesign(source,mapping,{runtime});
  assert.deepEqual(report.sourceSymbols,['X1']);
  assert.deepEqual(report.genericBoxes,['R1']);
  const [parts] = await withCanvas(project,[{tool:'inspect',args:{target:{kind:'document'},detail:'parts'}}]);
  assert.match(parts.parts.find(p => p.name === 'R1').symbol,/^external-subcircuit-symbol-/);
  assert.match(parts.parts.find(p => p.name === 'X1').symbol,/^virtuoso-source-/);
  assert.equal(parts.parts.find(p => p.name === 'M1').symbol,'nmos');
});

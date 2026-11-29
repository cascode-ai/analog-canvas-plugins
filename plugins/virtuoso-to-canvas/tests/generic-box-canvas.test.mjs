// The converter derives generic box symbols itself; the pinned Canvas MCP must
// resolve the same symbol ID and draw every pin and the body where it does.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createGenericBoxes} from '../dist/packages/virtuoso-import/adapter/generic-box.js';
import {emptyProject, withCanvas} from './canvas.mjs';

// Masters with pins on the named sides of a unit square (y up), as Virtuoso exports them.
function master(id, pins) {
  const along = {west: [], east: [], north: [], south: []};
  for (const [name, side] of pins) along[side].push(name);
  const point = (side, index, count) => {
    const t = (index + 1) / (count + 1) * 2 - 1;
    return {west: [-1, -t], east: [1, -t], north: [t, 1], south: [t, -1]}[side];
  };
  const terminals = pins.map(([name, side]) => {
    const center = point(side, along[side].indexOf(name), along[side].length);
    return {name, direction: side === 'east' ? 'output' : 'input', netId: null,
      pins: [{worldCenter: center, localCenter: center, instanceId: null}]};
  });
  return {id, bbox: [[-1, -1], [1, 1]], shapes: [], terminals};
}

test('generic boxes resolve and draw as the pinned Canvas MCP draws them', async () => {
  const masters = [
    master('small', [['IN', 'west'], ['OUT', 'east']]),
    master('long', [['VERY_LONG_INPUT_NAME', 'west'], ['Q', 'east'], ['ANOTHER_LONG_NAME_ON_TOP', 'north'], ['BIAS_CURRENT_IN', 'south']]),
    master('many', [['A', 'west'], ['B', 'west'], ['C', 'west'], ['Y', 'east'], ['Z', 'east'],
      ['N1', 'north'], ['N2', 'north'], ['N3', 'north'], ['N4', 'north'], ['N5', 'north'], ['S1', 'south'], ['S2', 'south']]),
  ];
  const snapshot = {symbols: masters, instances: masters.map(m => ({id: m.id, name: m.id, library: 'blocks', cell: m.id,
    symbolId: m.id, position: [0, 0], orientation: 'R0', terminals: m.terminals.map(t => ({...t, netId: null}))}))};
  const mappings = new Map(masters.map(m => [m.id, {symbol: 'generic-box', pins: {}, parameters: {}}]));
  const boxes = createGenericBoxes(snapshot, mappings, 160);
  const project = emptyProject('boxes'), doc = project.documents[0];
  project.externalSubcircuitDefinitions = boxes.definitions;
  doc.instances = boxes.definitions.map((d, index) => ({id: 'X' + index, reference: 'X' + index,
    symbolId: Object.keys(boxes.symbols)[index], placement: {position: {x: 800 * index, y: 0}, rotation: 0, mirror: 'none'},
    netlist: {parameters: {}, binding: {kind: 'external-subcircuit', definitionId: d.id}}}));
  const [pins] = await withCanvas(project, [{tool: 'inspect', args: {target: {kind: 'pins', instanceIds: doc.instances.map(i => i.id)}}}]);
  assert.equal(pins.instances.length, masters.length);
  for (const instance of pins.instances) {
    const symbol = boxes.symbols[instance.symbolId], origin = instance.placement.position;
    assert(symbol, `Canvas resolved ${instance.symbolId}`);
    assert.deepEqual({x: instance.bounds.x - origin.x, y: instance.bounds.y - origin.y,
      width: instance.bounds.width, height: instance.bounds.height}, symbol.bounds, instance.id);
    const byName = (a, b) => a.name.localeCompare(b.name);
    assert.deepEqual(instance.pins.map(p => ({name: p.name, at: p.localPosition, direction: p.direction})).sort(byName),
      [...symbol.pins].sort(byName), instance.id);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {checkWithCanvas} from '../dist/packages/virtuoso-import/adapter/canvas-check.js';
import {canvas, emptyProject, withCanvas} from './canvas.mjs';

// Canvas's arrange-labels now places device names; the converter only asks for it.
test('device names take Canvas native positions for rotations and mirrors without moving devices', async () => {
  const project = emptyProject('labels'), doc = project.documents[0];
  const orientations = [0, 90, 180, 270].flatMap(rotation => ['none', 'x'].map(mirror => ({rotation, mirror})));
  for (const symbolId of ['nmos', 'pmos', 'resistor']) for (const [index, {rotation, mirror}] of orientations.entries()) {
    const id = `${symbolId}-${index}`, position = {x: 300 * index, y: 400 * ['nmos', 'pmos', 'resistor'].indexOf(symbolId)};
    doc.instances.push({id, symbolId, reference: id.toUpperCase().replace('-', '_'), placement: {position, rotation, mirror},
      ...(symbolId.endsWith('mos') ? {symbolVariantId: 'textbook-3terminal'} : {}), netlist: {parameters: {}}});
    // Far from its device, as a source label offset can be after scaling.
    doc.annotations.push({id: 'label-' + id, kind: 'instance-label', binding: {kind: 'instance-reference', instanceId: id},
      anchor: {kind: 'object', objectId: id, localOffset: {x: 140, y: -140},
        fallbackPosition: {x: position.x + 140, y: position.y - 140}}, alignment: 'start', rotation: 0, locked: false});
  }
  const ids = doc.instances.map(i => i.id);
  // A locked name stays where it is.
  doc.instances.push({id: 'locked', symbolId: 'resistor', reference: 'R_LOCKED', netlist: {parameters: {}},
    placement: {position: {x: 0, y: 1500}, rotation: 0, mirror: 'none'}});
  doc.annotations.push({id: 'label-locked', kind: 'instance-label', binding: {kind: 'instance-reference', instanceId: 'locked'},
    anchor: {kind: 'object', objectId: 'locked', localOffset: {x: 140, y: -140}, fallbackPosition: {x: 140, y: 1360}},
    alignment: 'start', rotation: 0, locked: true});
  const check = await checkWithCanvas(project, {}, canvas);
  assert.deepEqual(check.validation.labelArrangement.instanceIds.sort(), [...ids].sort());
  const [locked] = await withCanvas(check.project, [{tool: 'inspect', args: {target: {kind: 'geometry', objectIds: ['label-locked'], textBounds: true}}}]);
  const lockedBounds = locked.objects[0].text?.bounds ?? locked.objects[0].bounds;
  assert(Math.hypot(lockedBounds.x - 0, lockedBounds.y - 1500) > 150, `locked label kept its place: ${JSON.stringify(lockedBounds)}`);
  const geometry = [];
  for (let start = 0; start < ids.length; start += 32) geometry.push(...(await withCanvas(check.project, [
    {tool: 'inspect', args: {target: {kind: 'geometry', objectIds: ids.slice(start, start + 32).map(id => 'label-' + id), textBounds: true}}},
    {tool: 'inspect', args: {target: {kind: 'pins', instanceIds: ids.slice(start, start + 32)}}},
  ])));
  const placements = new Map(geometry.filter(g => g.instances).flatMap(g => g.instances).map(i => [i.id, i.placement]));
  for (const instance of doc.instances.filter(i => ids.includes(i.id))) {
    const placed = placements.get(instance.id);
    assert.deepEqual(placed.position, instance.placement.position, instance.id);
    assert.equal(placed.rotation, instance.placement.rotation, instance.id);
  }
  const labels = geometry.filter(g => !g.instances).flatMap(g => g.objects ?? g.items ?? []);
  assert.equal(labels.length, ids.length);
  for (const label of labels) {
    const instance = doc.instances.find(i => 'label-' + i.id === label.id);
    const bounds = label.text?.bounds ?? label.bounds;
    const centre = {x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2};
    assert(Math.hypot(centre.x - instance.placement.position.x, centre.y - instance.placement.position.y) < 80,
      `${label.id} stays beside its device: ${JSON.stringify(bounds)}`);
  }
});

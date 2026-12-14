import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {fixture} from './fixture.mjs';
import {commonSource} from './common-source.mjs';

const file = path => readFile(new URL('../' + path, import.meta.url));
const json = async path => JSON.parse(await file(path));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('release inputs match the reviewed library projection and notices', async () => {
  const inventory = await json('docs/projection.json');
  for (const [path, hash] of Object.entries(inventory.sha256))
    assert.equal(digest(await file(path)), hash, 'Review changed release input ' + path);
  const engine = 'packages/virtuoso-import/engine/';
  const symbols = JSON.parse(await file(engine + 'canvas-symbols.json'));
  const review = inventory[symbols.symbols.length];
  assert.ok(review, 'Review the new Canvas symbol inventory before packaging');
  // Allow later MCP versions to reproduce the same data without changing the provenance header.
  const normalized = (await file(engine + 'canvas-symbols.json')).toString().replace(
    JSON.stringify(symbols.generatedFrom.canvasMcp), JSON.stringify(review.verifiedMcp));
  assert.equal(digest(normalized), review.symbolsSha256, 'Review changed symbol data against the licensing schedule');
  assert.deepEqual(symbols.primitives, []);
  assert.equal(symbols.generatedFrom.catalog, undefined);
  const ids = symbols.symbols.map(s => s.symbolId);
  const expected = Object.keys(inventory.definitionSha256).filter(id =>
    symbols.symbols.length === 139 || !inventory['139'].additionalIds.includes(id));
  assert.deepEqual(ids.sort(), expected.sort());
  const definitions = await json(engine + 'canvas-components.json');
  assert.deepEqual(definitions.map(d => d.symbol.id).sort(), inventory.capturedDefinitions);
  const {build} = await json('canvas-plugin.json');
  for (const path of ['docs', 'rules', 'packages/virtuoso-import/engine'])
    assert.ok(build.files.includes(path), 'Missing archive input ' + path);
});

test('default drawings are limited to the synthetic resistor, transistor and two port fixtures', async () => {
  const {devices} = await json('rules/builtin/mappings.json');
  const {rules} = await json('rules/builtin/common.json');
  const source = commonSource();
  const components = [fixture().instances[0], ...source.instances.filter(i => i.id !== 'R1' && i.id !== 'X1')];
  const keys = components.map(i => i.library + '/' + i.cell);
  assert.deepEqual(Object.keys(devices).sort(), keys.sort());
  for (const part of components) {
    const rule = devices[part.library + '/' + part.cell];
    const terminals = part.terminals.length ? part.terminals :
      source.symbols.find(s => s.id === part.symbolId).terminals;
    assert.deepEqual(Object.keys(rule.pins).sort(), terminals.map(t => t.name).sort());
    assert.equal(rule.model, undefined);
  }
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].mapping.pins, devices['analogLib/res'].pins);
});

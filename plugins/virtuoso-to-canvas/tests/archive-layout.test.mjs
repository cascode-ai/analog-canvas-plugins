// The release archive holds the manifest's build.files plus the manifest, README
// and LICENSE. The converter must run from that set alone, offline, and the set
// must not carry tests, development dependencies or personal data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fixture} from './fixture.mjs';
import {triangleCircuit} from './common-source.mjs';
import {canvas, root} from './canvas.mjs';
import {runLocal} from '../dist/packages/canvas-local/index.js';

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));

function extraPinFigure(overlapsInput) {
  const source = triangleCircuit();
  const master = source.symbols.find(item => item.id === 'buffer-symbol');
  const instance = source.instances.find(item => item.id === 'X1');
  const localCenter = overlapsInput ? [-0.375, 0] : [0.375, 0.25];
  const worldCenter = overlapsInput ? [0.375, 0.375] : [1.125, 0.625];
  master.terminals[1].pins.push({worldCenter: localCenter, localCenter, instanceId: null});
  instance.terminals[1].pins.push({worldCenter, localCenter, instanceId: null});
  const wire = source.shapes.find(item => item.id === 'w-out');
  wire.points = overlapsInput
    ? [worldCenter, [0.375, 0.75], [1.375, 0.75], [1.375, 0.375]]
    : [worldCenter, [1.375, 0.625], [1.375, 0.375]];
  return source;
}

function pinNameVariants() {
  const source = fixture();
  const [master] = source.symbols;
  master.shapes = [
    {id: 'body', layer: 'device', type: 'rect', bbox: [[-0.1, -0.0625], [0.1, 0.0625]]},
    {id: 'plus-lead', layer: 'device', type: 'line', points: [[0, 0.125], [0, 0.0625]]},
    {id: 'minus-lead', layer: 'device', type: 'line', points: [[0, -0.125], [0, -0.0625]]},
  ];
  const labelled = structuredClone(master);
  labelled.id = 'res-symbol-labelled';
  labelled.shapes.push({id: 'plus-name', layer: 'pin', type: 'label', text: 'PLUS', visible: true});
  source.symbols.push(labelled);

  const third = structuredClone(source.instances[0]);
  Object.assign(third, {id: 'R3', name: 'R3', position: [2, 0]});
  for (const terminal of third.terminals) {
    const [x, y] = terminal.pins[0].worldCenter;
    terminal.pins[0].worldCenter = [x + 2, y];
    source.nets.find(net => net.id === terminal.netId).terminals
      .push({instanceId: third.id, pinName: terminal.name});
  }
  for (const shape of source.shapes.slice(0, 4)) {
    const moved = {...shape, id: shape.id + '-r3'};
    if (shape.points) moved.points = shape.points.map(([x, y]) => [x + 2, y]);
    if (shape.position) moved.position = [shape.position[0] + 2, shape.position[1]];
    source.shapes.push(moved);
  }
  source.instances.push(third);
  source.instances[1].symbolId = labelled.id;
  for (const instance of source.instances) {
    Object.assign(instance, {library: 'exampleLib', cell: 'pinNameProbe',
      transform: [instance.position, 'R0', 1]});
  }
  return source;
}

async function reopen(out, names) {
  const inspect = (target, detail) => ({tool: 'inspect', args: {target, detail}});
  const results = await runLocal(canvas, out, [
    inspect({kind: 'document'}, 'parts'),
    ...names.map(name => inspect({kind: 'net', name})),
    {tool: 'render', args: {}},
  ]);
  for (const result of results) assert.equal(result.ok, true, JSON.stringify(result.value));
  const parts = results[0].value.parts;
  const byId = new Map(parts.map(part => [part.id, part.name]));
  const members = new Map(names.map((name, index) => [name, results[index + 1].value.terminals
    .map(pin => (byId.get(pin.instanceId) ?? name) + '.' + pin.pinName).sort()]));
  const image = results.at(-1).content.find(block => block.mimeType === 'image/svg+xml');
  assert.ok(image?.data);
  return {parts, members, svg: Buffer.from(image.data, 'base64').toString('utf8')};
}

test('the archive file set converts snapshots on its own', async t => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'canvas-plugin.json'), 'utf8'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtc-archive-'));
  try {
    const install = path.join(dir, 'virtuoso-to-canvas');
    for (const name of ['canvas-plugin.json', 'README.md', 'LICENSE', ...manifest.build.files])
      await fs.cp(path.join(root, name), path.join(install, name),
        {recursive: true, filter: source => !source.split(path.sep).includes('__pycache__')});
    for (const absent of ['tests', 'personal', '.venv', 'node_modules/typescript', 'node_modules/@types', 'scripts/build.mjs'])
      await assert.rejects(fs.stat(path.join(install, absent)), {code: 'ENOENT'}, absent);
    const env = {...process.env, CANVAS_MCP: ''};
    delete env.VC_ROOT;
    const cli = path.join(install, 'dist/packages/cli/src/main.js');
    async function convert(name, snapshot, args = []) {
      const source = path.join(dir, name + '.snapshot.json'), out = path.join(dir, name);
      await fs.writeFile(source, JSON.stringify(snapshot));
      const result = spawnSync(process.execPath, [cli, 'convert', source, '--out', out, ...args],
        {cwd: dir, encoding: 'utf8', env});
      if (result.error) throw result.error;
      return {out, result};
    }
    await t.test('converts offline without Canvas', async () => {
      const {out, result} = await convert('design', fixture());
      assert.equal(result.status, 0, result.stderr);
      assert.equal((await json(path.join(out, 'project.icproj.json'))).schemaVersion, 48);
      assert.equal(JSON.parse(result.stdout).result.validation.structureValid, true);
    });
    await t.test('rejects distinct Nets sharing a source contact with or without Canvas', async () => {
      for (const [name, args] of [['offline-conflict', []], ['checked-conflict', ['--canvas-mcp', canvas.bin]]]) {
        const {out, result} = await convert(name, extraPinFigure(true), args);
        assert.equal(result.status, 1, result.stdout || result.stderr);
        await assert.rejects(fs.stat(out), {code: 'ENOENT'});
        const {error} = await json(path.join(out + '.failed', 'error.json'));
        assert.equal(error.code, 'CONNECTIVITY_MISMATCH');
        assert.match(error.message, /X1\.A.*MID.*X1\.Y.*OUT/);
        assert.deepEqual(error.details.position, [0.375, 0.375]);
      }
    });
    await t.test('keeps same-terminal figures attached to their own Net', async () => {
      const {out, result} = await convert('same-terminal', extraPinFigure(false));
      assert.equal(result.status, 0, result.stderr);
      const report = await json(path.join(out, 'report.json'));
      assert.deepEqual(report.mergedPinFigures, [{sourceId: 'X1', pin: 'Y', figures: 2}]);
      const {members} = await reopen(out, ['MID', 'OUT']);
      assert.deepEqual(members.get('MID'), ['M1.D', 'R1.2', 'X1.A']);
      assert.deepEqual(members.get('OUT'), ['OUT.P', 'X1.Y']);
    });
    await t.test('reuses only artwork with the same visible pin names', async () => {
      const {out, result} = await convert('name-variants', pinNameVariants());
      assert.equal(result.status, 0, result.stderr);
      const {parts, members, svg} = await reopen(out, ['VIN', 'GND']);
      const types = ['R1', 'R2', 'R3'].map(name => parts.find(part => part.name === name).symbol);
      assert.equal(types[0], types[2]);
      assert.notEqual(types[0], types[1]);
      const project = await json(path.join(out, 'project.icproj.json'));
      const shown = types.map(type => project.componentDefinitions.find(item => item.symbol.id === type)
        .symbol.pins.find(pin => pin.name === 'PLUS').presentation.showName === true);
      assert.deepEqual(shown, [false, true, false]);
      assert.equal([...svg.matchAll(/data-pin-name="PLUS"/g)].length, 1);
      assert.deepEqual(members.get('VIN').filter(name => /^R/.test(name)), ['R1.PLUS', 'R2.PLUS', 'R3.PLUS']);
      assert.deepEqual(members.get('GND').filter(name => /^R/.test(name)), ['R1.MINUS', 'R2.MINUS', 'R3.MINUS']);
    });
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});

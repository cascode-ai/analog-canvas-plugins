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
import {root} from './canvas.mjs';

test('the archive file set converts a snapshot on its own', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'canvas-plugin.json'), 'utf8'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vtc-archive-'));
  try {
    const install = path.join(dir, 'virtuoso-to-canvas');
    for (const name of ['canvas-plugin.json', 'README.md', 'LICENSE', ...manifest.build.files])
      await fs.cp(path.join(root, name), path.join(install, name),
        {recursive: true, filter: source => !source.split(path.sep).includes('__pycache__')});
    for (const absent of ['tests', 'personal', '.venv', 'node_modules/typescript', 'node_modules/@types', 'scripts/build.mjs'])
      await assert.rejects(fs.stat(path.join(install, absent)), {code: 'ENOENT'}, absent);
    const source = path.join(dir, 'design.snapshot.json'), out = path.join(dir, 'design');
    await fs.writeFile(source, JSON.stringify(fixture()));
    // A Virtuoso host converts without Canvas; nothing outside the folder is reachable.
    const env = {...process.env, CANVAS_MCP: ''};
    delete env.VC_ROOT;
    const run = spawnSync(process.execPath, [path.join(install, 'dist/packages/cli/src/main.js'), 'convert', source, '--out', out],
      {cwd: dir, encoding: 'utf8', env});
    assert.equal(run.status, 0, run.stderr);
    const project = JSON.parse(await fs.readFile(path.join(out, 'project.icproj.json'), 'utf8'));
    assert.equal(project.schemaVersion, 48);
    assert.equal(JSON.parse(run.stdout).result.validation.structureValid, true);
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
});

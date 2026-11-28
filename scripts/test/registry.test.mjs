// Behavior of the registry command, observed through its process: exit code,
// messages, and the README and _site/index.json it writes into a fixture copy.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const command = fileURLToPath(new URL('../registry.mjs', import.meta.url))
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))

async function copyFixture(t, name) {
  const root = await mkdtemp(join(tmpdir(), `registry-${name}-`))
  t.after(() => rm(root, { recursive: true, force: true }))
  await cp(join(fixtures, name), root, { recursive: true })
  return root
}

function registry(root, args = [], env = {}) {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [command, '--root', root, ...args],
      { env: { ...process.env, GITHUB_ACTIONS: '', ...env } },
      (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout: unixLines(stdout), stderr: unixLines(stderr) }),
    )
  })
}

const unixLines = text => text.replaceAll('\r\n', '\n')
const readIndex = async root => JSON.parse(await readFile(join(root, '_site/index.json'), 'utf8'))

test('builds index.json from the listed plugins, leaving archived ones out', async t => {
  const root = await copyFixture(t, 'valid')

  const result = await registry(root)

  assert.equal(result.stderr, '')
  assert.equal(result.code, 0)
  assert.deepEqual(await readIndex(root), {
    indexVersion: 1,
    plugins: [
      {
        id: 'netlist-bridge',
        name: 'Netlist Bridge',
        description: 'Converts <legacy> netlists [for tests].',
        kind: 'tool',
        runsIn: 'Linux | Windows command line',
        worksWith: { 'project-file': '3', rnl: '0.4' },
        maintainers: [],
        hosting: 'registered',
        source: 'https://github.com/example/netlist-bridge',
        install: 'pip install netlist-bridge',
      },
      {
        id: 'sample-skill',
        name: 'Sample Skill',
        description: 'An Agent Skill used by the registry tests.',
        kind: 'agent',
        runsIn: 'Any Agent host with Canvas MCP',
        worksWith: { 'agent-api': '3.0' },
        maintainers: ['octocat'],
        hosting: 'hosted',
        version: '0.1.0',
        source: 'https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/sample-skill',
      },
    ],
  })
})

const readReadme = root => readFile(join(root, 'README.md'), 'utf8')

// Replaces the fixture's README table with a stale one; returns the README as it was.
async function makeTableStale(root) {
  const readme = await readReadme(root)
  const stale = '<!-- plugins:start -->\n| Plugin |\n| --- |\n| [Removed](https://example.com) |\n<!-- plugins:end -->'
  await writeFile(join(root, 'README.md'), readme.replace(/<!-- plugins:start -->[\s\S]*<!-- plugins:end -->/, stale))
  return readme
}

test('regenerates the README table between its markers and keeps the text around it', async t => {
  const root = await copyFixture(t, 'valid')
  const current = await makeTableStale(root)

  const result = await registry(root)

  assert.equal(result.stderr, '')
  assert.equal(result.code, 0)
  assert.equal(await readReadme(root), current)
})

test('--check accepts a current README table and still builds index.json', async t => {
  const root = await copyFixture(t, 'valid')

  const result = await registry(root, ['--check'])

  assert.equal(result.stderr, '')
  assert.equal(result.code, 0)
  assert.equal((await readIndex(root)).plugins.length, 2)
})

test('--check names a stale README table and writes nothing', async t => {
  const root = await copyFixture(t, 'valid')
  await makeTableStale(root)
  const stale = await readReadme(root)

  const result = await registry(root, ['--check'])

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'README.md: readme-table: the plugin table is out of date; run `node --run build` and commit README.md\n' +
      '1 problem; nothing was written.\n',
  )
  assert.equal(await readReadme(root), stale)
  await assert.rejects(readIndex(root), { code: 'ENOENT' })
})

test('names a README without the table markers', async t => {
  const root = await copyFixture(t, 'valid')
  await writeFile(join(root, 'README.md'), '# No table here\n')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'README.md: readme-table: needs the markers <!-- plugins:start --> and <!-- plugins:end -->\n' +
      '1 problem; nothing was written.\n',
  )
})

test('names each bad manifest and what is wrong in it', async t => {
  const root = await copyFixture(t, 'bad-manifest')

  const result = await registry(root)

  assert.equal(result.code, 1)
  const [brokenJson, ...rest] = result.stderr.split('\n')
  assert.match(brokenJson, /^plugins\/broken-json\/canvas-plugin\.json:4: manifest: is not valid JSON: \S/)
  assert.deepEqual(rest, [
    'plugins/hosted-fields/canvas-plugin.json: manifest: /maintainers must not be empty',
    'plugins/hosted-fields/canvas-plugin.json: manifest: /version must be a semantic version such as 1.2.0 or 0.1.0-rc.1',
    'plugins/hosted-fields/canvas-plugin.json: manifest: /build/runtime must be one of "python", "node"',
    'plugins/hosted-fields/canvas-plugin.json: manifest: /build/files/0 must be a relative path inside the plugin folder',
    'plugins/no-manifest/canvas-plugin.json: manifest: is missing',
    'plugins/wrong-fields/canvas-plugin.json: manifest: is missing "description"',
    'plugins/wrong-fields/canvas-plugin.json: manifest: /kind must be one of "eda", "agent", "tool"',
    'plugins/wrong-fields/canvas-plugin.json: manifest: /runsIn must be one line of text without surrounding spaces',
    'plugins/wrong-fields/canvas-plugin.json: manifest: /worksWith/spice is not a Canvas interface key; ' +
      'use one of "project-file", "rnl", "agent-api", "eda-source"',
    'plugins/wrong-fields/canvas-plugin.json: manifest: /source must be a GitHub repository URL such as https://github.com/owner/repo',
    'plugins/wrong-fields/canvas-plugin.json: manifest: /version is not a field of a registered plugin manifest',
    'plugins/wrong-fields/canvas-plugin.json: manifest: /homepage is not a field of a registered plugin manifest',
    '13 problems; nothing was written.',
    '',
  ])
  await assert.rejects(readIndex(root), { code: 'ENOENT' })
})

test('names a manifest whose id is not its folder name', async t => {
  const root = await copyFixture(t, 'id-mismatch')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/schematic-tool/canvas-plugin.json: id-matches-folder: id "schematic-tools" must equal the folder name "schematic-tool"\n' +
      '1 problem; nothing was written.\n',
  )
})

test('names a plugin whose id an archived folder already holds', async t => {
  const root = await copyFixture(t, 'duplicate-id')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/netlist-bridge/canvas-plugin.json: unique-id: id "netlist-bridge" is also used by ' +
      'archive/netlist-bridge; ids are first come and unique (RULES.md rule 2)\n' +
      '1 problem; nothing was written.\n',
  )
})

test('names every extra file in a registered folder', async t => {
  const root = await copyFixture(t, 'registered-extra-files')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/netlist-bridge/README.md: registered-manifest-only: a registered plugin folder holds only canvas-plugin.json\n' +
      'plugins/netlist-bridge/docs/usage.md: registered-manifest-only: a registered plugin folder holds only canvas-plugin.json\n' +
      '2 problems; nothing was written.\n',
  )
})

test('names a file over 1 MB and accepts one of exactly 1 MB', async t => {
  const root = await copyFixture(t, 'valid')
  await writeFile(join(root, 'plugins/sample-skill/skill/limit.bin'), Buffer.alloc(1024 * 1024))
  await writeFile(join(root, 'plugins/sample-skill/skill/model.bin'), Buffer.alloc(1024 * 1024 + 1))

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/sample-skill/skill/model.bin: file-size: is 1048577 bytes; a file in a plugin folder may be at most 1 MB (1048576 bytes)\n' +
      '1 problem; nothing was written.\n',
  )
})

test('names a hosted folder without the two README sections or its own LICENSE', async t => {
  const root = await copyFixture(t, 'hosted-folder')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/missing-section/README.md: hosted-readme: needs the sections "Install" and "Use with Canvas"; ' +
      '"Use with Canvas" is missing\n' +
      'plugins/no-license/LICENSE: hosted-license: is missing; a hosted plugin carries its own LICENSE\n' +
      'plugins/no-readme/README.md: hosted-readme: is missing; ' +
      'a hosted plugin needs README.md with the sections "Install" and "Use with Canvas"\n' +
      '3 problems; nothing was written.\n',
  )
})

test('names each line that reaches for Canvas source, and leaves archived folders alone', async t => {
  const root = await copyFixture(t, 'canvas-source')

  const result = await registry(root)

  const rule = 'plugins use only published interfaces and released Canvas artifacts (RULES.md rule 3)'
  const plugin = 'plugins/uses-canvas-source'
  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    `${plugin}/package.json:5: canvas-artifacts-only: fetches Canvas source (github:cascode-ai/analog-canvas); ${rule}\n` +
      `${plugin}/requirements.txt:1: canvas-artifacts-only: fetches Canvas source (git+https://github.com/cascode-ai/analog-canvas); ${rule}\n` +
      `${plugin}/scripts/fetch-canvas.sh:4: canvas-artifacts-only: ` +
      `fetches Canvas source (git clone --depth 1 https://github.com/cascode-ai/analog-canvas); ${rule}\n` +
      `${plugin}/src/index.js:2: canvas-artifacts-only: refers to @icm/project, which is Canvas source; ${rule}\n` +
      '4 problems; nothing was written.\n',
  )
})

test('names a file where plugins/ expects only plugin folders', async t => {
  const root = await copyFixture(t, 'valid')
  await writeFile(join(root, 'plugins/notes.md'), 'Notes belong in a plugin folder or in the docs.\n')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(result.stderr, 'plugins/notes.md: plugin-folder: plugins/ holds only plugin folders\n1 problem; nothing was written.\n')
})

test('names a symbolic link inside a plugin folder', async t => {
  const root = await copyFixture(t, 'valid')
  try {
    await symlink('../../../README.md', join(root, 'plugins/sample-skill/skill/link.md'))
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('this system does not allow symbolic links')
    throw error
  }

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/sample-skill/skill/link.md: regular-files: is a symbolic link; a plugin folder holds only files and folders\n' +
      '1 problem; nothing was written.\n',
  )
})

test('inside GitHub Actions, also prints each problem as an annotation on its file and line', async t => {
  const root = await copyFixture(t, 'canvas-source')

  const result = await registry(root, [], { GITHUB_ACTIONS: 'true' })

  const annotations = result.stdout.split('\n').filter(line => line.startsWith('::error '))
  assert.equal(annotations.length, 4)
  assert.equal(
    annotations[3],
    '::error file=plugins/uses-canvas-source/src/index.js,line=2,title=canvas-artifacts-only::refers to @icm/project, ' +
      'which is Canvas source; plugins use only published interfaces and released Canvas artifacts (RULES.md rule 3)',
  )
})

test('names a missing README', async t => {
  const root = await copyFixture(t, 'valid')
  await rm(join(root, 'README.md'))

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(result.stderr, 'README.md: readme-table: is missing\n1 problem; nothing was written.\n')
})

test('names plugins/ or archive/ when it is a file instead of a folder', async t => {
  const root = await copyFixture(t, 'valid')
  await rm(join(root, 'archive'), { recursive: true })
  await writeFile(join(root, 'archive'), 'Not a folder.\n')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(result.stderr, 'archive: plugin-folder: must be a folder\n1 problem; nothing was written.\n')
})

test('rejects an unknown option and prints the usage', async t => {
  const root = await copyFixture(t, 'valid')

  const result = await registry(root, ['--fix'])

  assert.equal(result.code, 2)
  assert.match(result.stderr, /^Usage: node scripts\/registry\.mjs \[--check\] \[--root <dir>\]$/m)
})

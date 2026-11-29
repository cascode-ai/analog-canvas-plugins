// Behavior of the registry command, observed through its process: exit code,
// messages, and what it writes into a fixture copy (README, _site/index.json,
// dist/). GitHub is a JSON file the command reads and writes in place of the API.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { addHostedPlugin, commit, copyFixture, githubFake, readIndex, registry } from './support.mjs'

const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex')
// Read with Python's zipfile, an implementation independent of the one under test.
const zipNames = path =>
  execFileSync('python', ['-c', 'import sys, zipfile; print("\\n".join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))', path], {
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean)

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
        latest: null,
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
  assert.match(result.stderr, /^Usage: node scripts\/registry\.mjs \[--check\] \[--base <commit>\] \[--root <dir>\]$/m)
  assert.match(result.stderr, /^ {7}node scripts\/registry\.mjs --release \[--root <dir>\]$/m)
})

test('builds each hosted plugin in an isolated folder with the pinned Canvas, then packages it', async t => {
  const root = await copyFixture(t, 'valid')

  const result = await registry(root)

  assert.equal(result.stderr, '')
  assert.equal(result.code, 0)
  assert.match(result.stdout, /^Built plugins\/sample-skill in isolation\.$/m)
  const dist = join(root, 'dist/sample-skill-0.1.0')
  assert.deepEqual(zipNames(join(dist, 'sample-skill-0.1.0.zip')), [
    'sample-skill/LICENSE',
    'sample-skill/README.md',
    'sample-skill/canvas-plugin.json',
    'sample-skill/skill/SKILL.md',
  ])
  assert.equal(
    await readFile(join(dist, 'SHA256SUMS.txt'), 'utf8'),
    `${await sha256(join(dist, 'sample-skill-0.1.0.zip'))}  sample-skill-0.1.0.zip\n`,
  )
})

test('a changed Canvas asset fails before any plugin is built', async t => {
  const root = await copyFixture(t, 'valid')
  await writeFile(join(root, '.canvas/0.0.1/analog-canvas-headless-0.0.1.mjs'), 'export const fake = false\n')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.match(
    result.stderr,
    /^\.canvas\/0\.0\.1\/analog-canvas-headless-0\.0\.1\.mjs: canvas-asset: has SHA-256 [0-9a-f]{64}, not the 6678ac6c[0-9a-f]{56} that SHA256SUMS\.txt of Canvas MCP 0\.0\.1 lists\n1 problem; nothing was written\.\n$/,
  )
  assert.doesNotMatch(result.stdout, /Building/)
})

test('a lock digest that is not the release digest fails before any plugin is built', async t => {
  const root = await copyFixture(t, 'valid')
  const lock = JSON.parse(await readFile(join(root, 'canvas.lock.json'), 'utf8'))
  await writeFile(join(root, 'canvas.lock.json'), `${JSON.stringify({ ...lock, sha256sums: '0'.repeat(64) })}\n`)

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.match(
    result.stderr,
    /^canvas\.lock\.json: canvas-lock: pins SHA256SUMS\.txt of Canvas MCP 0\.0\.1 at 0{64}, but it has SHA-256 2e529288[0-9a-f]{56}\n1 problem; nothing was written\.\n$/,
  )
  assert.doesNotMatch(result.stdout, /Building/)
})

const runsInCheckout = (dir, script) => execFileSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' })

test('a plugin that reads a file outside its own folder fails its isolated build', async t => {
  const root = await copyFixture(t, 'valid')
  const dir = await addHostedPlugin(
    root,
    'reads-outside',
    { 'check.mjs': "import { readFileSync } from 'node:fs'\nreadFileSync('../sample-skill/skill/SKILL.md')\n" },
    { test: 'node check.mjs' },
  )
  runsInCheckout(dir, 'check.mjs')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.match(
    result.stderr,
    /^plugins\/reads-outside\/canvas-plugin\.json: isolated-build: the test command "node check\.mjs" exited with 1 in an isolated copy of plugins\/reads-outside\/; its output reports: Error: ENOENT.*\n1 problem; nothing was written\.\n$/,
  )
})

test('a plugin that imports @icm/* fails its isolated build, even where the checkout could resolve it', async t => {
  const root = await copyFixture(t, 'valid')
  await mkdir(join(root, 'node_modules/@icm/project'), { recursive: true })
  await writeFile(join(root, 'node_modules/@icm/project/package.json'), '{ "name": "@icm/project", "type": "module", "main": "index.js" }\n')
  await writeFile(join(root, 'node_modules/@icm/project/index.js'), 'export const canvasSource = true\n')
  const dir = await addHostedPlugin(
    root,
    'imports-canvas',
    { 'check.mjs': "const scope = ['@', 'icm'].join('')\nawait import(`${scope}/project`)\n" },
    { test: 'node check.mjs' },
  )
  runsInCheckout(dir, 'check.mjs')

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.match(
    result.stderr,
    /^plugins\/imports-canvas\/canvas-plugin\.json: isolated-build: the test command "node check\.mjs" exited with 1 in an isolated copy of plugins\/imports-canvas\/; its output reports: .*ERR_MODULE_NOT_FOUND.*@icm\/project.*\n1 problem; nothing was written\.\n$/,
  )
})

test('packages what the build command made, and names a files entry that matches nothing', async t => {
  const root = await copyFixture(t, 'valid')
  const make = "import { mkdirSync, writeFileSync } from 'node:fs'\nmkdirSync('out')\nwriteFileSync('out/tool.txt', 'built')\n"
  await addHostedPlugin(root, 'makes-output', { 'make.mjs': make }, { build: 'node make.mjs', test: 'node --version', files: ['out/'] })

  const built = await registry(root)

  assert.equal(built.stderr, '')
  assert.deepEqual(zipNames(join(root, 'dist/makes-output-0.1.0/makes-output-0.1.0.zip')), [
    'makes-output/LICENSE',
    'makes-output/README.md',
    'makes-output/canvas-plugin.json',
    'makes-output/out/tool.txt',
  ])

  const manifestPath = join(root, 'plugins/makes-output/canvas-plugin.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  await writeFile(manifestPath, JSON.stringify({ ...manifest, build: { ...manifest.build, files: ['out/', 'docs/'] } }))
  const missing = await registry(root)

  assert.equal(missing.code, 1)
  assert.equal(
    missing.stderr,
    'plugins/makes-output/canvas-plugin.json: package: the files entries "docs/" match nothing after the build\n' +
      '1 problem; nothing was written.\n',
  )
})

async function setVersion(root, id, version) {
  const path = join(root, 'plugins', id, 'canvas-plugin.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
}

const fakeRelease = (id, version, digest, prerelease = false) => ({
  tag: `${id}-v${version}`,
  prerelease,
  assets: [{ name: `${id}-${version}.zip`, sha256: digest }],
})
const readGitHub = async root => JSON.parse(await readFile(githubFake(root), 'utf8'))
const download = (id, version) =>
  `https://github.com/cascode-ai/analog-canvas-plugins/releases/download/${id}-v${version}/${id}-${version}.zip`

test('raising a version releases its zip and SHA256SUMS.txt, with notes that name the pinned Canvas', async t => {
  const root = await copyFixture(t, 'valid')
  await writeFile(githubFake(root), JSON.stringify({ releases: [fakeRelease('sample-skill', '0.1.0', 'a'.repeat(64))] }))
  const base = commit(root, 'base')
  await setVersion(root, 'sample-skill', '0.2.0')
  const merged = commit(root, 'raise sample-skill to 0.2.0')

  const checked = await registry(root, ['--check', '--base', base])

  assert.equal(checked.stderr, '')
  assert.equal(checked.code, 0)
  const zipPath = join(root, 'dist/sample-skill-0.2.0/sample-skill-0.2.0.zip')
  const plan = JSON.parse(await readFile(join(root, 'dist/release-plan.json'), 'utf8'))
  assert.deepEqual(plan, { commit: merged, canvas: '0.0.1', releases: [{ id: 'sample-skill', version: '0.2.0', prerelease: false }] })
  assert.deepEqual((await readIndex(root)).plugins[1].latest, {
    version: '0.2.0',
    download: download('sample-skill', '0.2.0'),
    sha256: await sha256(zipPath),
  })

  await rm(join(root, '_site'), { recursive: true })
  const released = await registry(root, ['--release'])

  assert.equal(released.stderr, '')
  assert.equal(released.code, 0)
  const release = (await readGitHub(root)).releases.find(({ tag }) => tag === 'sample-skill-v0.2.0')
  assert.equal(release.target, merged)
  assert.equal(release.prerelease, false)
  assert.match(release.notes, /Canvas MCP 0\.0\.1/)
  assert.deepEqual(
    release.assets.map(({ name, sha256 }) => [name, sha256]),
    [
      ['sample-skill-0.2.0.zip', await sha256(zipPath)],
      ['SHA256SUMS.txt', await sha256(join(root, 'dist/sample-skill-0.2.0/SHA256SUMS.txt'))],
    ],
  )
  // The release step writes the index from GitHub's own list, not from what the build left.
  assert.deepEqual((await readIndex(root)).plugins[1].latest, {
    version: '0.2.0',
    download: download('sample-skill', '0.2.0'),
    sha256: await sha256(zipPath),
  })
})

// Checks and plans the release of sample-skill 0.2.0 from a fresh fixture; returns { root, base, merged }.
async function planRelease(t) {
  const root = await copyFixture(t, 'valid')
  const base = commit(root, 'base')
  await setVersion(root, 'sample-skill', '0.2.0')
  const merged = commit(root, 'raise sample-skill to 0.2.0')
  const checked = await registry(root, ['--check', '--base', base])
  assert.equal(checked.stderr, '')
  return { root, base, merged }
}

test('a release that exists is left as it is, and checking its commit again still passes', async t => {
  const { root, base } = await planRelease(t)
  await registry(root, ['--release'])

  const again = await registry(root, ['--release'])
  const rechecked = await registry(root, ['--check', '--base', base])

  assert.equal(again.stderr, '')
  assert.match(again.stdout, /^sample-skill-v0\.2\.0 exists already; left as it is\.$/m)
  assert.equal((await readGitHub(root)).releases.filter(({ tag }) => tag === 'sample-skill-v0.2.0').length, 1)
  assert.equal(rechecked.stderr, '')
  assert.deepEqual(JSON.parse(await readFile(join(root, 'dist/release-plan.json'), 'utf8')).releases, [])
})

test('a zip that no longer matches its SHA256SUMS.txt is not released', async t => {
  const { root } = await planRelease(t)
  await writeFile(join(root, 'dist/sample-skill-0.2.0/sample-skill-0.2.0.zip'), 'not the archive that was built')

  const released = await registry(root, ['--release'])

  assert.equal(released.code, 1)
  assert.match(released.stderr, /^registry: dist\/sample-skill-0\.2\.0\/sample-skill-0\.2\.0\.zip does not match its SHA256SUMS\.txt; nothing was released\n$/)
  assert.equal((await readGitHub(root)).releases.length, 0)
})

test('a release that exists without its zip is an error, not a success', async t => {
  const { root, merged } = await planRelease(t)
  await writeFile(githubFake(root), JSON.stringify({ releases: [{ tag: 'sample-skill-v0.2.0', target: merged, prerelease: false, assets: [] }] }))

  const released = await registry(root, ['--release'])

  assert.equal(released.code, 1)
  assert.match(released.stderr, /^registry: sample-skill-v0\.2\.0 exists without sample-skill-0\.2\.0\.zip; delete that Release and run the release again\n$/)
})

test('a base commit that cannot be read stops the check with one line', async t => {
  const root = await copyFixture(t, 'valid')
  commit(root, 'base')

  const result = await registry(root, ['--check', '--base', 'f'.repeat(40)])

  assert.equal(result.code, 1)
  assert.match(result.stderr, /^registry: could not read the base commit f{40}: .+\n$/)
})

test('keeps the executable bit of scripts in the isolated copy and in the zip', { skip: process.platform === 'win32' && 'Windows keeps no executable bits' }, async t => {
  const root = await copyFixture(t, 'valid')
  const dir = await addHostedPlugin(root, 'runs-script', { 'run.sh': '#!/bin/sh\necho ran\n' }, { test: './run.sh' })
  await chmod(join(dir, 'run.sh'), 0o755)

  const result = await registry(root)

  assert.equal(result.stderr, '')
  const zip = join(root, 'dist/runs-script-0.1.0/runs-script-0.1.0.zip')
  const mode = execFileSync('python', ['-c', 'import sys, zipfile; print(oct(zipfile.ZipFile(sys.argv[1]).getinfo(sys.argv[2]).external_attr >> 16))', zip, 'runs-script/run.sh'], {
    encoding: 'utf8',
  })
  assert.equal(mode.trim(), '0o100755')
})

// A local stand-in for the parts of GitHub's REST API that the registry uses:
// listing releases page by page, and creating one as a draft, uploading its
// assets, then publishing it; listing open issues and Canvas's releases. It
// records each request, and the authorization it came with.
async function fakeGitHubApi(t, releases, { issues = [], canvasReleases = [] } = {}) {
  const releasesPath = '/repos/cascode-ai/analog-canvas-plugins/releases'
  const state = { releases: releases.map((release, index) => ({ id: index + 1, draft: false, ...release })), requests: [], authorizations: [] }
  const pageOf = (url, items) => {
    const [page, perPage] = [Number(url.searchParams.get('page')), Number(url.searchParams.get('per_page'))]
    return items.slice((page - 1) * perPage, page * perPage)
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const url = new URL(request.url, 'http://localhost')
    state.requests.push(`${request.method} ${url.pathname.replace(/\/\d+(\/|$)/, '/{id}$1')}`)
    state.authorizations.push(request.headers.authorization)
    const reply = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(value === undefined ? '' : JSON.stringify(value))
    }
    const id = Number(/\/releases\/(\d+)/.exec(url.pathname)?.[1])
    const release = state.releases.find(candidate => candidate.id === id)
    if (request.method === 'GET' && url.pathname === '/repos/cascode-ai/analog-canvas-plugins/issues') return reply(200, pageOf(url, issues))
    if (request.method === 'GET' && url.pathname === '/repos/cascode-ai/analog-canvas/releases') return reply(200, pageOf(url, canvasReleases))
    if (request.method === 'GET' && url.pathname === releasesPath) return reply(200, pageOf(url, state.releases))
    if (request.method === 'POST' && url.pathname === releasesPath) {
      const input = JSON.parse(body)
      const created = { id: state.releases.length + 1, ...input, assets: [] }
      state.releases.push(created)
      return reply(201, { ...created, upload_url: `http://127.0.0.1:${server.address().port}/uploads${releasesPath}/${created.id}/assets{?name,label}` })
    }
    if (request.method === 'POST' && url.pathname.startsWith(`/uploads${releasesPath}/`)) {
      const asset = { name: url.searchParams.get('name'), size: body.length, digest: `sha256:${createHash('sha256').update(body).digest('hex')}` }
      release.assets.push(asset)
      return reply(201, asset)
    }
    if (request.method === 'PATCH' && release) return reply(200, Object.assign(release, JSON.parse(body)))
    reply(404, { message: 'Not Found' })
  })
  await new Promise(listening => server.listen(0, '127.0.0.1', listening))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, state }
}

test('through the REST API, reads every page of releases and publishes a release only after its assets upload', async t => {
  const others = Array.from({ length: 150 }, (_, index) => ({ tag_name: `other-tool-v1.0.${index}`, prerelease: false, assets: [] }))
  const zipDigest = `sha256:${'c'.repeat(64)}`
  others.splice(120, 0, { tag_name: 'sample-skill-v0.2.0', target_commitish: 'main', prerelease: false, assets: [{ name: 'sample-skill-0.2.0.zip', digest: zipDigest }] })
  const api = await fakeGitHubApi(t, others)
  const root = await copyFixture(t, 'valid')
  const env = { REGISTRY_GITHUB_FAKE: '', REGISTRY_GITHUB_API: api.url, GITHUB_TOKEN: 'test-token' }
  const base = commit(root, 'base')
  await setVersion(root, 'sample-skill', '0.2.0')
  commit(root, 'raise sample-skill to 0.2.0, released on the second page')

  const reused = await registry(root, ['--check', '--base', base], env)

  assert.match(reused.stderr, /version 0\.2\.0 is not above 0\.2\.0, already released as sample-skill-v0\.2\.0/)

  await setVersion(root, 'sample-skill', '0.3.0')
  commit(root, 'raise sample-skill to 0.3.0')
  const checked = await registry(root, ['--check', '--base', base], env)
  api.state.requests.length = 0
  const released = await registry(root, ['--release'], env)

  assert.equal(checked.stderr, '')
  assert.equal(released.stderr, '')
  const release = api.state.releases.find(({ tag_name }) => tag_name === 'sample-skill-v0.3.0')
  assert.equal(release.draft, false)
  assert.equal(release.make_latest, 'false')
  const zipPath = join(root, 'dist/sample-skill-0.3.0/sample-skill-0.3.0.zip')
  assert.deepEqual(
    release.assets.map(({ name, digest }) => [name, digest]),
    [
      ['sample-skill-0.3.0.zip', `sha256:${await sha256(zipPath)}`],
      ['SHA256SUMS.txt', `sha256:${await sha256(join(root, 'dist/sample-skill-0.3.0/SHA256SUMS.txt'))}`],
    ],
  )
  assert.deepEqual(api.state.requests.filter(request => !request.startsWith('GET ')), [
    'POST /repos/cascode-ai/analog-canvas-plugins/releases',
    'POST /uploads/repos/cascode-ai/analog-canvas-plugins/releases/{id}/assets',
    'POST /uploads/repos/cascode-ai/analog-canvas-plugins/releases/{id}/assets',
    'PATCH /repos/cascode-ai/analog-canvas-plugins/releases/{id}',
  ])
  assert.equal((await readIndex(root)).plugins[1].latest.sha256, await sha256(zipPath))
})

test('--snapshot saves with a token what the runs that build plugins read, and those runs then ask GitHub nothing', async t => {
  const zip = { name: 'sample-skill-0.1.0.zip', digest: `sha256:${'d'.repeat(64)}` }
  const api = await fakeGitHubApi(t, [{ tag_name: 'sample-skill-v0.1.0', target_commitish: 'main', prerelease: false, assets: [zip] }], {
    issues: [
      { number: 3, title: 'sample-skill fails the weekly check', body: '<!-- plugin-health: sample-skill -->', created_at: '2026-11-01T00:00:00Z' },
      { number: 4, title: 'A pull request', body: '', created_at: '2026-11-02T00:00:00Z', pull_request: {} },
    ],
    canvasReleases: [{ tag_name: 'mcp-v0.0.1', prerelease: false, draft: false }],
  })
  const root = await copyFixture(t, 'valid')
  const snapshot = join(root, 'github-snapshot.json')
  const rest = { REGISTRY_GITHUB_FAKE: '', REGISTRY_GITHUB_API: api.url }

  const saved = await registry(root, ['--snapshot', snapshot], { ...rest, GITHUB_TOKEN: 'read-only-token' })

  assert.equal(saved.stderr, '')
  assert.equal(saved.code, 0)
  assert.match(saved.stdout, /^Saved 1 release, 1 open issue and 1 Canvas release from GitHub in .*github-snapshot\.json\.$/m)
  assert.deepEqual(api.state.requests, [
    'GET /repos/cascode-ai/analog-canvas-plugins/releases',
    'GET /repos/cascode-ai/analog-canvas-plugins/issues',
    'GET /repos/cascode-ai/analog-canvas/releases',
  ])
  assert.deepEqual(new Set(api.state.authorizations), new Set(['Bearer read-only-token']))

  api.state.requests.length = 0
  const env = { ...rest, GITHUB_TOKEN: '', REGISTRY_GITHUB_SNAPSHOT: snapshot }
  const checked = await registry(root, ['--check'], env)
  const tested = await registry(root, ['--weekly'], env)

  assert.equal(checked.stderr, '')
  assert.equal(checked.code, 0)
  assert.equal((await readIndex(root)).plugins[1].latest.sha256, 'd'.repeat(64))
  assert.equal(tested.stderr, '')
  assert.match(tested.stdout, /^Tested 1 hosted plugin against Canvas MCP 0\.0\.1: none fails; wrote dist\/weekly\.json\.$/m)
  assert.deepEqual(api.state.requests, [])
})

test('a snapshot answers only what it saved, and a missing one stops the run', async t => {
  const root = await copyFixture(t, 'valid')
  const snapshot = join(root, 'github-snapshot.json')
  await writeFile(snapshot, JSON.stringify({ releases: [], issues: [], canvasReleases: [] }))
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'dist/weekly.json'), JSON.stringify({ canvas: JSON.parse(await readFile(join(root, 'canvas.lock.json'), 'utf8')), results: [] }))

  const reported = await registry(root, ['--report'], { REGISTRY_GITHUB_FAKE: '', REGISTRY_GITHUB_SNAPSHOT: snapshot })
  const missing = await registry(root, ['--check'], { REGISTRY_GITHUB_FAKE: '', REGISTRY_GITHUB_SNAPSHOT: join(root, 'none.json') })

  assert.equal(reported.code, 1)
  assert.match(reported.stderr, /^registry: the GitHub snapshot .*github-snapshot\.json holds releases, issues and Canvas releases; ask GitHub itself for repository\(\)\n$/)
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /^registry: could not read the GitHub snapshot .*none\.json: ENOENT/)
})

test('lowering a version fails the check', async t => {
  const root = await copyFixture(t, 'valid')
  await setVersion(root, 'sample-skill', '0.2.0')
  const base = commit(root, 'base')
  await setVersion(root, 'sample-skill', '0.1.0')
  commit(root, 'lower sample-skill to 0.1.0')

  const result = await registry(root, ['--check', '--base', base])

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/sample-skill/canvas-plugin.json: version-increases: version 0.1.0 is lower than 0.2.0 at the base; versions only increase\n' +
      '1 problem; nothing was written.\n',
  )
})

test('reusing a released version fails the check', async t => {
  const root = await copyFixture(t, 'valid')
  const releases = [fakeRelease('sample-skill', '0.1.0', 'a'.repeat(64)), fakeRelease('sample-skill', '0.2.0', 'b'.repeat(64))]
  await writeFile(githubFake(root), JSON.stringify({ releases }))
  const base = commit(root, 'base, back at 0.1.0 after a revert')
  await setVersion(root, 'sample-skill', '0.2.0')
  commit(root, 'raise sample-skill to 0.2.0 again')

  const result = await registry(root, ['--check', '--base', base])

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/sample-skill/canvas-plugin.json: version-increases: version 0.2.0 is not above 0.2.0, ' +
      'already released as sample-skill-v0.2.0; versions only increase\n' +
      '1 problem; nothing was written.\n',
  )
})

test('a pre-release version makes a pre-release that is never the latest in the index', async t => {
  const root = await copyFixture(t, 'valid')
  await writeFile(githubFake(root), JSON.stringify({ releases: [fakeRelease('sample-skill', '0.1.0', 'a'.repeat(64))] }))
  const base = commit(root, 'base')
  await setVersion(root, 'sample-skill', '0.2.0-rc.1')
  commit(root, 'pre-release sample-skill 0.2.0-rc.1')

  const checked = await registry(root, ['--check', '--base', base])
  const released = await registry(root, ['--release'])

  assert.equal(checked.stderr, '')
  assert.equal(released.stderr, '')
  const latest = { version: '0.1.0', download: download('sample-skill', '0.1.0'), sha256: 'a'.repeat(64) }
  assert.deepEqual((await readIndex(root)).plugins[1].latest, latest)
  const release = (await readGitHub(root)).releases.find(({ tag }) => tag === 'sample-skill-v0.2.0-rc.1')
  assert.equal(release.prerelease, true)
})

test('builds only the hosted plugins that changed since the base, and every one when the lock changes', async t => {
  const root = await copyFixture(t, 'valid')
  const base = commit(root, 'base')

  const unchanged = await registry(root, ['--check', '--base', base])

  assert.equal(unchanged.stderr, '')
  assert.doesNotMatch(unchanged.stdout, /Building/)
  assert.deepEqual(JSON.parse(await readFile(join(root, 'dist/release-plan.json'), 'utf8')).releases, [])

  const lock = JSON.parse(await readFile(join(root, 'canvas.lock.json'), 'utf8'))
  await writeFile(join(root, 'canvas.lock.json'), `${JSON.stringify(lock, null, 4)}\n`)
  const relocked = await registry(root, ['--check', '--base', base])

  assert.equal(relocked.stderr, '')
  assert.match(relocked.stdout, /^Built plugins\/sample-skill in isolation\.$/m)
})

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

test('builds template/ on every check, and never lists or releases it', async t => {
  const root = await copyFixture(t, 'valid')
  await addHostedPlugin(root, 'template', { 'check.mjs': '' }, { test: 'node check.mjs' }, join(root, 'template'))
  const base = commit(root, 'base')

  const result = await registry(root, ['--check', '--base', base])

  assert.equal(result.stderr, '')
  assert.match(result.stdout, /^Built template in isolation\.$/m)
  assert.deepEqual((await readIndex(root)).plugins.map(({ id }) => id), ['netlist-bridge', 'sample-skill'])
  assert.deepEqual(JSON.parse(await readFile(join(root, 'dist/release-plan.json'), 'utf8')).releases, [])
})

test('a plugin cannot take the id that template/ holds', async t => {
  const root = await copyFixture(t, 'valid')
  await addHostedPlugin(root, 'template', { 'check.mjs': '' }, { test: 'node check.mjs' }, join(root, 'template'))
  await addHostedPlugin(root, 'template', { 'check.mjs': '' }, { test: 'node check.mjs' })

  const result = await registry(root)

  assert.equal(result.code, 1)
  assert.equal(
    result.stderr,
    'plugins/template/canvas-plugin.json: unique-id: id "template" is also used by template; ids are first come and unique (RULES.md rule 2)\n' +
      '1 problem; nothing was written.\n',
  )
})

test('an unmodified copy of template/ under a new id passes with the pinned Canvas', async t => {
  const lock = JSON.parse(await readFile(join(repoRoot, 'canvas.lock.json'), 'utf8'))
  const cache = join(repoRoot, '.canvas', lock.version)
  if (!existsSync(join(cache, `analog-canvas-headless-${lock.version}.mjs`))) {
    assert.ok(!process.env.CI, 'CI runs node --run check before the tests, which downloads the pinned Canvas')
    return t.skip('run node --run check first: it downloads the pinned Canvas')
  }
  const root = await mkdtemp(join(tmpdir(), 'registry-template-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'README.md'), '# A fresh registry\n\n<!-- plugins:start -->\n<!-- plugins:end -->\n')
  await cp(join(repoRoot, 'canvas.lock.json'), join(root, 'canvas.lock.json'))
  await cp(cache, join(root, '.canvas', lock.version), { recursive: true })
  await cp(join(repoRoot, 'template'), join(root, 'plugins/my-netlist-reader'), { recursive: true })
  const manifestPath = join(root, 'plugins/my-netlist-reader/canvas-plugin.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, id: 'my-netlist-reader' }, null, 2)}\n`)

  const result = await registry(root)

  assert.equal(result.stderr, '')
  assert.equal(result.code, 0)
  assert.match(result.stdout, /^Built plugins\/my-netlist-reader in isolation\.$/m)
  assert.ok(existsSync(join(root, 'dist/my-netlist-reader-0.1.0/my-netlist-reader-0.1.0.zip')))
})

// The weekly check (#2708), observed through the command: --weekly builds and
// tests every hosted plugin against the newest Canvas MCP release, --report
// turns that and GitHub's state into health issues, the one upgrade pull
// request and the index. GitHub is the JSON file of support.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { addHostedPlugin, commit, copyFixture, githubFake, readIndex, registry } from './support.mjs'

const INTERFACES = {
  'project-file': { writes: 87, oldestRead: 24 },
  rnl: { writes: '0.4', oldestRead: '0.4' },
  'agent-api': { writes: '3.0', oldestRead: '3.0' },
}
const DAY_MS = 24 * 60 * 60 * 1000
const digest = data => createHash('sha256').update(data).digest('hex')
const daysAgo = days => new Date(Date.now() - days * DAY_MS).toISOString()

// Publishes a Canvas MCP release in the fixture's asset cache, made from the
// fixture's 0.0.1 assets, with an interfaces.json when given. Returns the
// SHA-256 of its SHA256SUMS.txt.
async function addCanvasRelease(root, version, interfaces) {
  const from = join(root, '.canvas/0.0.1')
  const to = join(root, '.canvas', version)
  const files = {
    [`analog-canvas-mcp-server-${version}.tgz`]: await readFile(join(from, 'analog-canvas-mcp-server-0.0.1.tgz')),
    [`analog-canvas-headless-${version}.mjs`]: await readFile(join(from, 'analog-canvas-headless-0.0.1.mjs')),
    ...(interfaces && { 'interfaces.json': `${JSON.stringify({ schemaVersion: 1, interfaces }, null, 2)}\n` }),
  }
  await mkdir(to, { recursive: true })
  let sums = ''
  for (const [name, data] of Object.entries(files)) {
    await writeFile(join(to, name), data)
    sums += `${digest(data)}  ${name}\n`
  }
  await writeFile(join(to, 'SHA256SUMS.txt'), sums)
  return digest(sums)
}

const lockText = (version, sha256sums) => `${JSON.stringify({ version, sha256sums }, null, 2)}\n`
const pin = (root, version, sha256sums) => writeFile(join(root, 'canvas.lock.json'), lockText(version, sha256sums))
const mcp = (version, prerelease = false) => ({ tag: `mcp-v${version}`, prerelease })

const readGitHub = async root => JSON.parse(await readFile(githubFake(root), 'utf8'))
async function editGitHub(root, change) {
  const state = await readGitHub(root)
  change(state)
  await writeFile(githubFake(root), JSON.stringify(state))
}
// GitHub as the valid fixture expects it: no newer Canvas, the registered source public with a release.
const githubWith = (root, state) =>
  writeFile(
    githubFake(root),
    JSON.stringify({
      releases: [],
      canvasReleases: [mcp('0.0.1')],
      repositories: { 'example/netlist-bridge': { private: false, archived: false, releases: 1 } },
      ...state,
    }),
  )

async function editManifest(root, id, fields) {
  const path = join(root, 'plugins', id, 'canvas-plugin.json')
  await writeFile(path, `${JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), ...fields }, null, 2)}\n`)
}

// A hosted plugin whose test passes only against Canvas MCP 0.0.1.
async function addPluginForOldCanvas(root, id, maintainers = ['octocat']) {
  const check =
    "if (!process.env.ANALOG_CANVAS_HEADLESS.endsWith('analog-canvas-headless-0.0.1.mjs')) {\n" +
    "  console.error('Error: works only with Canvas MCP 0.0.1')\n  process.exit(1)\n}\n"
  await addHostedPlugin(root, id, { 'check.mjs': check }, { test: 'node check.mjs' })
  await editManifest(root, id, { maintainers })
}

// Both runs of the weekly workflow; returns the report run.
async function weekly(root, env = {}) {
  const tested = await registry(root, ['--weekly'], env)
  assert.equal(tested.stderr, '')
  assert.equal(tested.code, 0)
  const reported = await registry(root, ['--report'], env)
  assert.equal(reported.stderr, '')
  assert.equal(reported.code, 0)
  return reported
}

const openIssues = async root => (await readGitHub(root)).issues?.filter(({ state }) => state === 'open') ?? []
const rowOf = (body, id) => body.split('\n').find(line => line.startsWith(`| [\`${id}\`]`))
const failsOnNewer = id =>
  `the test command "node check.mjs" exited with 1 in an isolated copy of plugins/${id}/; its output reports: Error: works only with Canvas MCP 0.0.1`

test('a newer Canvas MCP release opens exactly one upgrade pull request, with a result for every hosted plugin', async t => {
  const root = await copyFixture(t, 'valid')
  await addPluginForOldCanvas(root, 'old-canvas-only')
  const main = commit(root, 'main')
  const newer = await addCanvasRelease(root, '0.0.2', INTERFACES)
  // A pre-release and a release of something else do not count.
  await githubWith(root, { canvasReleases: [mcp('0.0.3', true), { tag: 'desktop-preview-1', prerelease: false }, mcp('0.0.2'), mcp('0.0.1')] })

  const tested = await registry(root, ['--weekly'])

  assert.equal(tested.code, 0)
  assert.match(tested.stdout, /^Building plugins\/sample-skill in isolation against Canvas MCP 0\.0\.2\.$/m)
  assert.match(tested.stdout, /^Tested 2 hosted plugins against Canvas MCP 0\.0\.2: old-canvas-only fails; wrote dist\/weekly\.json\.$/m)

  const first = await registry(root, ['--report'])

  assert.equal(first.stderr, '')
  assert.equal(first.code, 0)
  let state = await readGitHub(root)
  assert.equal(state.pulls.length, 1)
  const [pull] = state.pulls
  assert.deepEqual({ ...pull, body: undefined }, { number: 2, title: 'Pin Canvas MCP 0.0.2', body: undefined, head: 'canvas-upgrade', base: 'main', state: 'open' })
  assert.equal(state.branches['canvas-upgrade'].base, main)
  assert.equal(state.branches['canvas-upgrade'].files['canvas.lock.json'], lockText('0.0.2', newer))
  assert.equal(
    rowOf(pull.body, 'sample-skill'),
    '| [`sample-skill`](https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/sample-skill) | Passes | ' +
      'agent-api 3.0: supported; Canvas MCP 0.0.2 reads 3.0 to 3.0 |',
  )
  assert.equal(
    rowOf(pull.body, 'old-canvas-only'),
    `| [\`old-canvas-only\`](https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/old-canvas-only) | **Fails**: ${failsOnNewer('old-canvas-only')} | — |`,
  )
  assert.match(rowOf(pull.body, 'netlist-bridge'), /\| Registered; built in its own repository \| \*\*project-file 3: older than 24, the oldest that Canvas MCP 0\.0\.2 reads\*\*; rnl 0\.4: supported/)
  assert.match(pull.body, /^Pins Canvas MCP \[0\.0\.2\]\(https:\/\/github\.com\/cascode-ai\/analog-canvas\/releases\/tag\/mcp-v0\.0\.2\) in place of \[0\.0\.1\]/)
  assert.deepEqual(state.dispatches, [{ workflow: 'registry.yml', ref: 'canvas-upgrade' }])
  assert.match(first.stdout, /^- Upgrade pull request #2 opened: Canvas MCP 0\.0\.1 → 0\.0\.2; started `check` on canvas-upgrade\.$/m)

  // The dispatched check has run on the branch; the next week finds the same release.
  await editGitHub(root, state => (state.checkRuns = [{ commit: state.branches['canvas-upgrade'].head, name: 'check' }]))
  const second = await weekly(root)

  state = await readGitHub(root)
  assert.equal(state.pulls.length, 1)
  assert.equal(state.dispatches.length, 1)
  assert.match(second.stdout, /^- Upgrade pull request #2 updated: Canvas MCP 0\.0\.1 → 0\.0\.2; `check` has already run on its head\.$/m)

  // A later release updates the same pull request and starts the check on its new head.
  const latest = await addCanvasRelease(root, '0.0.3', INTERFACES)
  await editGitHub(root, state => (state.canvasReleases[0] = mcp('0.0.3')))
  await weekly(root)

  state = await readGitHub(root)
  assert.equal(state.pulls.length, 1)
  assert.equal(state.pulls[0].title, 'Pin Canvas MCP 0.0.3')
  assert.equal(state.branches['canvas-upgrade'].files['canvas.lock.json'], lockText('0.0.3', latest))
  assert.deepEqual(state.dispatches, [
    { workflow: 'registry.yml', ref: 'canvas-upgrade' },
    { workflow: 'registry.yml', ref: 'canvas-upgrade' },
  ])
})

test('a hosted plugin failing on the newer release keeps one issue, which mentions its maintainers and names core maintainers', async t => {
  const root = await copyFixture(t, 'valid')
  await addPluginForOldCanvas(root, 'old-canvas-only', ['octocat', 'arcadia-1'])
  commit(root, 'main')
  await addCanvasRelease(root, '0.0.2', INTERFACES)
  await githubWith(root, { canvasReleases: [mcp('0.0.2')] })

  await weekly(root)
  await weekly(root)

  const issues = await openIssues(root)
  assert.equal(issues.length, 1)
  const [issue] = issues
  assert.equal(issue.title, 'old-canvas-only fails the weekly check')
  assert.equal(issue.body.split('\n')[0], '<!-- plugin-health: old-canvas-only -->')
  assert.ok(issue.body.includes(`- Fails against Canvas MCP 0.0.2: ${failsOnNewer('old-canvas-only')}\n`))
  assert.ok(issue.body.includes('Maintainers: @octocat, `arcadia-1`.'))
  assert.doesNotMatch(issue.body, /@arcadia-1/i)
})

test('a registered entry that declares an unsupported version gets one issue, and the first run after the fix closes it', async t => {
  const root = await copyFixture(t, 'valid')
  await pin(root, '0.0.1', await addCanvasRelease(root, '0.0.1', INTERFACES))
  await githubWith(root)

  const first = await weekly(root)
  const second = await weekly(root)

  let issues = await openIssues(root)
  assert.equal(issues.length, 1)
  assert.equal(issues[0].title, 'netlist-bridge fails the weekly check')
  assert.ok(issues[0].body.includes('- `worksWith` gives project-file 3: older than 24, the oldest that Canvas MCP 0.0.1 reads.\n'))
  assert.ok(issues[0].body.includes('It lists no maintainers; anyone may adopt it'))
  assert.doesNotMatch(issues[0].body, /@/)
  assert.match(first.stdout, /^- Opened #1: `netlist-bridge` fails\.$/m)
  assert.match(second.stdout, /^- #1: `netlist-bridge` still fails, as reported\.$/m)
  assert.match(first.stdout, /^- Canvas MCP 0\.0\.1 is the newest release; no upgrade to propose\.$/m)
  assert.equal((await readGitHub(root)).pulls, undefined)

  await editManifest(root, 'netlist-bridge', { worksWith: { rnl: '0.4', 'project-file': '48' } })
  const fixed = await weekly(root)

  assert.match(fixed.stdout, /^- Closed #1: `netlist-bridge` passes\.$/m)
  const [closed] = (await readGitHub(root)).issues
  assert.equal(closed.state, 'closed')
  assert.match(closed.comments[0], /finds no problem with `netlist-bridge`/)
})

test('a pinned release without interfaces.json leaves worksWith unchecked, which is no failure', async t => {
  const root = await copyFixture(t, 'valid')
  const removed = { number: 4, title: 'gone fails the weekly check', body: '<!-- plugin-health: gone -->\nIt failed.', state: 'open', createdAt: daysAgo(3) }
  await githubWith(root, { issues: [removed] })

  const reported = await weekly(root)

  assert.match(reported.stdout, /^- `worksWith`: not checked; Canvas MCP 0\.0\.1 publishes no interfaces\.json\.$/m)
  assert.match(reported.stdout, /^- Closed #4: `gone` is no longer listed\.$/m)
  assert.deepEqual(await openIssues(root), [])
})

test("a registered entry's repository must be public, not archived, and have a Release", async t => {
  const root = await copyFixture(t, 'valid')
  const source = 'https://github.com/example/netlist-bridge'
  await githubWith(root, { repositories: {} })

  await weekly(root)

  let [issue] = await openIssues(root)
  assert.ok(issue.body.includes(`- Its \`source\` ${source} is not a public repository.\n`))

  await editGitHub(root, state => (state.repositories['example/netlist-bridge'] = { private: false, archived: true, releases: 0 }))
  await weekly(root)

  const issues = await openIssues(root)
  assert.equal(issues.length, 1)
  ;[issue] = issues
  assert.ok(issue.body.includes(`- Its \`source\` ${source} is archived.\n- Its \`source\` ${source} has no Release.\n`))
  assert.doesNotMatch(issue.body, /not a public repository/)

  await editGitHub(root, state => (state.repositories['example/netlist-bridge'] = { private: false, archived: false, releases: 2 }))
  await weekly(root)

  assert.deepEqual(await openIssues(root), [])
})

test('after 60 days unresolved, the index marks the plugin needs-maintainer, and its failure no longer blocks the upgrade', async t => {
  const root = await copyFixture(t, 'valid')
  await addPluginForOldCanvas(root, 'abandoned')
  await addPluginForOldCanvas(root, 'recent')
  assert.equal((await registry(root)).code, 0)
  const base = commit(root, 'main')
  const newer = await addCanvasRelease(root, '0.0.2', INTERFACES)
  const issue = (number, id, days) => ({ number, title: `${id} fails the weekly check`, body: `<!-- plugin-health: ${id} -->\nIt fails.`, state: 'open', createdAt: daysAgo(days) })
  await githubWith(root, { canvasReleases: [mcp('0.0.2')], issues: [issue(7, 'abandoned', 61), issue(8, 'recent', 59)] })

  const reported = await weekly(root)

  const index = await readIndex(root)
  assert.deepEqual(
    index.plugins.map(({ id, status }) => [id, status]),
    [
      ['abandoned', 'needs-maintainer'],
      ['netlist-bridge', undefined],
      ['recent', undefined],
      ['sample-skill', undefined],
    ],
  )
  assert.match(reported.stdout, /^- Needs a maintainer, and no longer blocks an upgrade: `abandoned` \(#7\)\.$/m)
  const { pulls, issues } = await readGitHub(root)
  assert.match(rowOf(pulls[0].body, 'abandoned'), /\| Fails; needs a maintainer \(#7\), so it does not block: the test command/)
  assert.match(rowOf(pulls[0].body, 'recent'), /\| \*\*Fails\*\*: the test command/)
  assert.match(issues.find(({ number }) => number === 7).body, /open for more than 60 days, so the index marks `abandoned` `needs-maintainer`/)
  assert.match(issues.find(({ number }) => number === 8).body, /If it is still open on \d{4}-\d{2}-\d{2}, the index marks `recent` `needs-maintainer`/)

  // The check that the weekly run starts on the upgrade branch.
  await pin(root, '0.0.2', newer)
  commit(root, 'Pin Canvas MCP 0.0.2')
  const checked = await registry(root, ['--check', '--base', base])

  assert.equal(checked.code, 1)
  assert.match(checked.stdout, /^plugins\/abandoned fails, but it needs a maintainer \(#7\), so it does not block: the test command/m)
  assert.equal(
    checked.stderr,
    `plugins/recent/canvas-plugin.json: isolated-build: ${failsOnNewer('recent')}\n1 problem; nothing was written.\n`,
  )

  // A merge publishes the same status.
  await registry(root, ['--release'])
  assert.equal((await readIndex(root)).plugins[0].status, 'needs-maintainer')
})

test("reports Canvas's index copy: skipped while it does not exist, older when it differs, current when it matches", async t => {
  const root = await copyFixture(t, 'valid')
  await githubWith(root)

  const missing = await weekly(root)

  assert.match(missing.stdout, /^- Canvas's index copy: skipped; config\/plugins-index\.json on cascode-ai\/analog-canvas main does not exist yet\.$/m)

  await editGitHub(root, state => (state.canvasIndexCopy = { indexVersion: 1, plugins: [] }))
  const older = await weekly(root, { GITHUB_ACTIONS: 'true' })

  assert.match(older.stdout, /^- Canvas's index copy: config\/plugins-index\.json on cascode-ai\/analog-canvas main is older than the current index; refresh it in Canvas\.$/m)
  assert.match(older.stdout, /^::warning title=Canvas's index copy::is older than the current index$/m)

  const current = await readIndex(root)
  await editGitHub(root, state => (state.canvasIndexCopy = current))
  const matching = await weekly(root)

  assert.match(matching.stdout, /^- Canvas's index copy: config\/plugins-index\.json on cascode-ai\/analog-canvas main matches the current index\.$/m)
})

test('a newer release whose asset does not match its SHA256SUMS.txt stops the weekly run before any plugin is built', async t => {
  const root = await copyFixture(t, 'valid')
  await addCanvasRelease(root, '0.0.2', INTERFACES)
  await writeFile(join(root, '.canvas/0.0.2/analog-canvas-headless-0.0.2.mjs'), 'export const tampered = true\n')
  await githubWith(root, { canvasReleases: [mcp('0.0.2')] })

  const tested = await registry(root, ['--weekly'])

  assert.equal(tested.code, 1)
  assert.match(
    tested.stderr,
    /^\.canvas\/0\.0\.2\/analog-canvas-headless-0\.0\.2\.mjs: canvas-asset: has SHA-256 [0-9a-f]{64}, not the [0-9a-f]{64} that SHA256SUMS\.txt of Canvas MCP 0\.0\.2 lists\n1 problem; nothing was written\.\n$/,
  )
  assert.doesNotMatch(tested.stdout, /Building/)
})

test('the report takes results only for the release that is newest now', async t => {
  const root = await copyFixture(t, 'valid')
  await githubWith(root)
  assert.equal((await registry(root, ['--weekly'])).code, 0)
  await addCanvasRelease(root, '0.0.2', INTERFACES)
  await editGitHub(root, state => state.canvasReleases.push(mcp('0.0.2')))

  const reported = await registry(root, ['--report'])

  assert.equal(reported.code, 1)
  assert.match(reported.stderr, /^registry: dist\/weekly\.json tested Canvas MCP 0\.0\.1 \([0-9a-f]{64}\), not 0\.0\.2 \([0-9a-f]{64}\); run --weekly again\n$/)
  assert.equal((await readGitHub(root)).pulls, undefined)
})

const isTracking = ({ body }) => body.startsWith('<!-- canvas-upgrade -->')

test('when GitHub refuses the workflow a pull request, it keeps the branch and one tracking issue with the link to open it, and still writes the index', async t => {
  const root = await copyFixture(t, 'valid')
  commit(root, 'main')
  const newer = await addCanvasRelease(root, '0.0.2', INTERFACES)
  // As in an organization that does not allow GitHub Actions to create pull requests.
  await githubWith(root, { canvasReleases: [mcp('0.0.2')], pullsRefused: true })

  const first = await weekly(root)
  await rm(join(root, '_site'), { recursive: true })
  const second = await weekly(root, { GITHUB_ACTIONS: 'true' })

  let state = await readGitHub(root)
  assert.equal(state.pulls, undefined)
  assert.equal(state.branches['canvas-upgrade'].files['canvas.lock.json'], lockText('0.0.2', newer))
  assert.deepEqual(state.dispatches[0], { workflow: 'registry.yml', ref: 'canvas-upgrade' })
  const tracking = state.issues.filter(isTracking)
  assert.equal(tracking.length, 1)
  const [issue] = tracking
  assert.equal(issue.state, 'open')
  assert.equal(issue.title, 'Open the pull request that pins Canvas MCP 0.0.2')
  assert.ok(issue.body.includes('(https://github.com/cascode-ai/analog-canvas-plugins/compare/main...canvas-upgrade?expand=1)'))
  assert.ok(issue.body.includes('`chenzc24` or `Arcadia-1`'))
  assert.doesNotMatch(issue.body, /@/)
  assert.match(rowOf(issue.body, 'sample-skill'), /\| Passes \| agent-api 3\.0: supported/)
  assert.match(rowOf(issue.body, 'netlist-bridge'), /\| Registered; built in its own repository \|/)
  assert.match(first.stdout, /^- GitHub Actions may not open pull requests here, so tracking issue #1 opened with the link to open one: Canvas MCP 0\.0\.1 → 0\.0\.2; started `check` on canvas-upgrade\.$/m)
  assert.match(second.stdout, /^- GitHub Actions may not open pull requests here, so tracking issue #1 kept with the link to open one: /m)
  assert.match(second.stdout, /^::warning title=Upgrade pull request::GitHub Actions may not open pull requests here; open it from tracking issue #1$/m)
  assert.equal((await readIndex(root)).indexVersion, 1)

  // A core maintainer opens it by hand; the next run keeps it current and closes the tracking issue.
  await editGitHub(root, state => (state.pulls = [{ number: 9, title: 'Upgrade', body: '', head: 'canvas-upgrade', base: 'main', state: 'open' }]))
  const opened = await weekly(root)

  state = await readGitHub(root)
  assert.equal(state.pulls[0].title, 'Pin Canvas MCP 0.0.2')
  const closed = state.issues.find(isTracking)
  assert.equal(closed.state, 'closed')
  assert.match(closed.comments[0], /#9/)
  assert.match(opened.stdout, /^- Upgrade pull request #9 updated: /m)
})

test('once the newer release is pinned, the next run closes the tracking issue', async t => {
  const root = await copyFixture(t, 'valid')
  const tracking = { number: 3, title: 'Open the pull request that pins Canvas MCP 0.0.1', body: '<!-- canvas-upgrade -->\nOpen it.', state: 'open', createdAt: daysAgo(7) }
  await githubWith(root, { issues: [tracking], pullsRefused: true })

  const reported = await weekly(root)

  const [closed] = (await readGitHub(root)).issues
  assert.equal(closed.state, 'closed')
  assert.match(closed.comments[0], /Canvas MCP 0\.0\.1 is pinned/)
  assert.match(reported.stdout, /^- Closed tracking issue #3: Canvas MCP 0\.0\.1 is pinned\.$/m)
})

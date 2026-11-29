// The weekly check, as two runs of the one command, the way --check and
// --release split a merge:
//   --weekly  builds and tests every hosted plugin against the newest Canvas
//             MCP release, or the pinned one when none is newer. No token;
//             plugin code runs here. Writes dist/weekly.json.
//   --report  runs no plugin code. From dist/weekly.json and GitHub it keeps
//             one issue per failing plugin, opens or updates the one upgrade
//             pull request and starts its check, compares Canvas's index copy,
//             and builds the index with each plugin's status.
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildEach } from './build.mjs'
import { canvasReleaseUrl, LOCK, lockFor, lockText, newestAbove, prepareCanvas, readInterfaces, readLock } from './canvas.mjs'
import { isRegistered, loadFolders, readText } from './folders.mjs'
import { headCommit } from './git.mjs'
import { CANVAS_INDEX_COPY, CANVAS_REPOSITORY, openGitHub, REPOSITORY_URL } from './github.mjs'
import { compareInterfaces } from './interfaces.mjs'
import { healthIssues, healthMarker, needsMaintainer, needsMaintainerFrom, statusesOf, UNRESOLVED_DAYS } from './issues.mjs'
import { buildIndex } from './outputs.mjs'
import { byFileAndLine, CANVAS_CACHE, listIssues, listReleases } from './registry.mjs'
import { checkFolders } from './rules.mjs'

export const WEEKLY = 'dist/weekly.json'
export const UPGRADE_BRANCH = 'canvas-upgrade'
// The workflow and job whose check the ruleset requires on every pull request.
const CHECK_WORKFLOW = 'registry.yml'
const CHECK = 'check'
// Core maintainers watch every issue here; they are named, never mentioned.
const CORE_MAINTAINERS = ['chenzc24', 'Arcadia-1']
const log = message => console.log(message)

// Returns { problems } or { problems: [], weekly: { canvas: lock, results: [{ id, passed, message? }] } }.
// A failing plugin is a result, not a problem.
export async function runWeekly(root) {
  const folders = await loadFolders(root)
  const problems = checkFolders(folders).sort(byFileAndLine)
  if (problems.length > 0) return { problems }
  const lock = await readLock(root)
  if (lock.problem) return { problems: [lock.problem] }
  const cache = join(root, CANVAS_CACHE)
  const newer = newestAbove(lock.version, await listCanvasReleases(openGitHub()))
  const target = newer === undefined ? { lock } : await lockFor(root, cache, newer)
  if (target.problem) return { problems: [target.problem] }

  const hosted = folders.plugins.filter(folder => !isRegistered(folder.manifest))
  let results = []
  if (hosted.length > 0) {
    const prepared = await prepareCanvas(root, cache, target.lock)
    if (prepared.problems.length > 0) return { problems: prepared.problems }
    results = await buildEach(hosted, prepared.canvas, log)
  }
  return {
    problems,
    weekly: {
      canvas: target.lock,
      results: results.map(({ folder, problems: failures }) =>
        failures.length === 0 ? { id: folder.manifest.id, passed: true } : { id: folder.manifest.id, passed: false, message: failures[0].message },
      ),
    },
  }
}

// Returns { problems } or { problems: [], index, report }, where report is the
// Markdown summary of the run.
export async function runReport(root, now = new Date()) {
  const folders = await loadFolders(root)
  const problems = checkFolders(folders).sort(byFileAndLine)
  if (problems.length > 0) return { problems }
  const lock = await readLock(root)
  if (lock.problem) return { problems: [lock.problem] }
  const github = openGitHub()
  const cache = join(root, CANVAS_CACHE)
  const weekly = await readWeekly(root)

  // What --weekly tested must be what is newest now, with the same digest: this
  // run takes only the plugin results from it.
  const newer = newestAbove(lock.version, await listCanvasReleases(github))
  const upgrade = newer === undefined ? undefined : await lockFor(root, cache, newer)
  if (upgrade?.problem) return { problems: [upgrade.problem] }
  const tested = upgrade?.lock ?? lock
  if (!isDeepStrictEqual(weekly.canvas, tested)) {
    throw new Error(`${WEEKLY} tested Canvas MCP ${weekly.canvas.version} (${weekly.canvas.sha256sums}), not ${tested.version} (${tested.sha256sums}); run --weekly again`)
  }
  const pinned = await readInterfaces(root, cache, lock)
  if (pinned.problems.length > 0) return { problems: pinned.problems }
  const proposed = upgrade && (await readInterfaces(root, cache, upgrade.lock))
  if (proposed?.problems.length > 0) return { problems: proposed.problems }

  const findings = []
  for (const { manifest } of folders.plugins) {
    const interfaces = compareInterfaces(manifest.worksWith, pinned.interfaces, lock.version)
    const found = interfaces.filter(({ supported }) => !supported).map(({ text }) => `\`worksWith\` gives ${text}.`)
    if (isRegistered(manifest)) found.push(...(await repositoryProblems(github, manifest.source)))
    const result = weekly.results.find(({ id }) => id === manifest.id)
    if (!isRegistered(manifest)) {
      if (result === undefined) found.push(`The weekly run did not build it against Canvas MCP ${tested.version}.`)
      else if (!result.passed) found.push(`Fails against Canvas MCP ${tested.version}: ${result.message}`)
    }
    findings.push({ manifest, problems: found, result })
  }

  const report = [`# Weekly check, ${day(now)}`, '']
  const open = await keepIssues(github, findings, now, report)
  const marked = needsMaintainer(open, now)
  const index = buildIndex(
    folders.plugins.map(folder => folder.manifest),
    await listReleases(github, folders.plugins.filter(folder => !isRegistered(folder.manifest))),
    statusesOf(marked),
  )

  report.push(
    pinned.interfaces === null
      ? `- \`worksWith\`: not checked; Canvas MCP ${lock.version} publishes no interfaces.json.`
      : `- \`worksWith\`: checked against the interfaces.json of Canvas MCP ${lock.version}.`,
  )
  if (upgrade === undefined) report.push(`- Canvas MCP ${lock.version} is the newest release; no upgrade to propose.`)
  else {
    const head = headCommit(root)
    const pull = await proposeUpgrade(github, { lock, upgrade: upgrade.lock, findings, marked, interfaces: proposed.interfaces, head, now })
    report.push(
      `- Upgrade pull request #${pull.number} ${pull.action}: Canvas MCP ${lock.version} → ${upgrade.lock.version}; ` +
        (pull.started ? `started \`${CHECK}\` on ${UPGRADE_BRANCH}.` : `\`${CHECK}\` has already run on its head.`),
    )
  }
  const copy = await compareCopy(github, index)
  report.push(`- Canvas's index copy: ${describeCopy(copy)}`)
  report.push(
    marked.size === 0
      ? '- Every listed plugin is active.'
      : `- Needs a maintainer, and no longer blocks an upgrade: ${[...marked].map(([id, issue]) => `\`${id}\` (#${issue.number})`).join(', ')}.`,
  )
  return { problems, index, report: `${report.join('\n')}\n`, staleCopy: copy.state === 'older' }
}

export async function writeWeekly(root, weekly) {
  await mkdir(dirname(join(root, WEEKLY)), { recursive: true })
  await writeFile(join(root, WEEKLY), `${JSON.stringify(weekly, null, 2)}\n`)
}

async function readWeekly(root) {
  const text = await readText(join(root, WEEKLY))
  if (text === undefined) throw new Error(`${WEEKLY} is missing; run --weekly first`)
  return JSON.parse(text)
}

async function listCanvasReleases(github) {
  try {
    return await github.listCanvasReleases()
  } catch (error) {
    throw new Error(`could not list the releases of ${CANVAS_REPOSITORY}: ${error.message}`)
  }
}

// RULES.md rule 1: the source repository is public and has at least one Release.
async function repositoryProblems(github, source) {
  const name = new URL(source).pathname.slice(1)
  const repository = await github.repository(name)
  if (repository === undefined || repository.private) return [`Its \`source\` ${source} is not a public repository.`]
  return [
    ...(repository.archived ? [`Its \`source\` ${source} is archived.`] : []),
    ...(repository.released ? [] : [`Its \`source\` ${source} has no Release.`]),
  ]
}

// One open issue per failing plugin: opened on the first failing run, its body
// kept current, and closed by the first run that finds no problem or no longer
// lists the plugin. Returns the open health issues afterwards, by plugin id.
async function keepIssues(github, findings, now, report) {
  const open = healthIssues(await listIssues(github))
  const listed = new Set(findings.map(({ manifest }) => manifest.id))
  const lines = []
  for (const { manifest, problems } of findings) {
    const { id } = manifest
    const issue = open.get(id)
    if (problems.length === 0) {
      if (issue === undefined) continue
      await github.closeIssue(issue.number, `The weekly check on ${day(now)} finds no problem with \`${id}\`.`)
      open.delete(id)
      lines.push(`- Closed #${issue.number}: \`${id}\` passes.`)
      continue
    }
    const title = `${id} fails the weekly check`
    if (issue === undefined) {
      const body = issueBody(manifest, problems, now.toISOString(), now)
      const created = await github.createIssue({ title, body })
      open.set(id, { number: created.number, title, body, createdAt: created.createdAt })
      lines.push(`- Opened #${created.number}: \`${id}\` fails.`)
    } else {
      const body = issueBody(manifest, problems, issue.createdAt, now)
      if (body !== issue.body) {
        await github.updateIssue(issue.number, { body })
        open.set(id, { ...issue, body })
        lines.push(`- Updated #${issue.number}: \`${id}\` still fails.`)
      } else lines.push(`- #${issue.number}: \`${id}\` still fails, as reported.`)
    }
  }
  for (const [id, issue] of open) {
    if (listed.has(id)) continue
    await github.closeIssue(issue.number, `\`${id}\` is no longer listed in plugins/.`)
    open.delete(id)
    lines.push(`- Closed #${issue.number}: \`${id}\` is no longer listed.`)
  }
  report.push(...(lines.length > 0 ? lines : ['- Every listed plugin passes; no health issue is open.']))
  return open
}

// The same problems give the same body, so an unchanged issue is not edited.
function issueBody(manifest, problems, createdAt, now) {
  const { id, maintainers } = manifest
  const due = needsMaintainerFrom(createdAt)
  const named = maintainers.map(login => (CORE_MAINTAINERS.some(core => core.toLowerCase() === login.toLowerCase()) ? `\`${login}\`` : `@${login}`))
  return [
    healthMarker(id),
    `The weekly check finds a problem with [\`${id}\`](${REPOSITORY_URL}/tree/main/plugins/${id}):`,
    '',
    ...problems.map(problem => `- ${problem}`),
    '',
    named.length > 0
      ? `Maintainers: ${named.join(', ')}.`
      : `It lists no maintainers; anyone may adopt it (see [CONTRIBUTING.md](${REPOSITORY_URL}/blob/main/CONTRIBUTING.md#adopt-a-plugin)).`,
    '',
    due < now
      ? `This issue has been open for more than ${UNRESOLVED_DAYS} days, so the index marks \`${id}\` \`needs-maintainer\` and it no longer blocks Canvas upgrades. ` +
        'A core maintainer may move it to `archive/` (RULES.md rule 5).'
      : `The first weekly run that finds no problem closes this issue. If it is still open on ${day(due)}, the index marks \`${id}\` ` +
        '`needs-maintainer` and it no longer blocks Canvas upgrades (RULES.md rule 5).',
    '',
  ].join('\n')
}

// Opens or updates the one pull request that pins the newer release, then
// starts the required check on its branch: GITHUB_TOKEN's own pushes and pull
// requests start no workflow, but its workflow_dispatch does.
async function proposeUpgrade(github, { lock, upgrade, findings, marked, interfaces, head, now }) {
  const branchHead = await github.updateBranch(UPGRADE_BRANCH, head, LOCK, lockText(upgrade), `Pin Canvas MCP ${upgrade.version}`)
  const title = `Pin Canvas MCP ${upgrade.version}`
  const body = upgradeBody({ lock, upgrade, findings, marked, interfaces, head, now })
  const pull = await github.openPull(UPGRADE_BRANCH)
  let number
  let action
  if (pull === undefined) {
    ;({ number } = await github.createPull({ title, body, head: UPGRADE_BRANCH, base: 'main' }))
    action = 'opened'
  } else {
    await github.updatePull(pull.number, { title, body })
    ;({ number } = pull)
    action = 'updated'
  }
  const started = (await github.checkRuns(branchHead, CHECK)) === 0
  if (started) await github.dispatchWorkflow(CHECK_WORKFLOW, UPGRADE_BRANCH)
  return { number, action, started }
}

function upgradeBody({ lock, upgrade, findings, marked, interfaces, head, now }) {
  const rows = findings.map(({ manifest, result }) => {
    const { id } = manifest
    const issue = marked.get(id)
    let built
    if (isRegistered(manifest)) built = 'Registered; built in its own repository'
    else if (result === undefined) built = 'Not built'
    else if (result.passed) built = 'Passes'
    else if (issue !== undefined) built = `Fails; needs a maintainer (#${issue.number}), so it does not block: ${result.message}`
    else built = `**Fails**: ${result.message}`
    const verdicts = compareInterfaces(manifest.worksWith, interfaces, upgrade.version)
    const works = interfaces === null ? 'Not checked' : verdicts.map(({ supported, text }) => (supported ? text : `**${text}**`)).join('; ') || '—'
    return `| [\`${id}\`](${REPOSITORY_URL}/tree/main/plugins/${id}) | ${cell(built)} | ${cell(works)} |`
  })
  return [
    `Pins Canvas MCP [${upgrade.version}](${canvasReleaseUrl(upgrade.version)}) in place of [${lock.version}](${canvasReleaseUrl(lock.version)}). ` +
      `\`${LOCK}\` names the release and the SHA-256 of its SHA256SUMS.txt, as the weekly run downloaded it.`,
    '',
    `## Each plugin on Canvas MCP ${upgrade.version}`,
    '',
    '| Plugin | Build and test | `worksWith` |',
    '| --- | --- | --- |',
    ...rows,
    '',
    `This pull request merges once \`${CHECK}\` passes on it, which builds and tests every hosted plugin on this branch against the new pin. ` +
      `Pull requests opened with \`GITHUB_TOKEN\` start no workflow, so the weekly run starts \`${CHECK}\` with \`workflow_dispatch\`. ` +
      'A plugin marked `needs-maintainer` does not block it. Fix a failing plugin on this branch or in its own pull request.',
    '',
    `Written by the weekly run on ${day(now)}, for main at ${head.slice(0, 7)}.`,
    '',
  ].join('\n')
}

// { state: 'missing' | 'current' | 'older' }
async function compareCopy(github, index) {
  let text
  try {
    text = await github.canvasIndexCopy()
  } catch (error) {
    throw new Error(`could not read ${CANVAS_INDEX_COPY} of ${CANVAS_REPOSITORY}: ${error.message}`)
  }
  if (text === undefined) return { state: 'missing' }
  let copy
  try {
    copy = JSON.parse(text)
  } catch {
    return { state: 'older' }
  }
  return { state: isDeepStrictEqual(copy, index) ? 'current' : 'older' }
}

function describeCopy({ state }) {
  const where = `${CANVAS_INDEX_COPY} on ${CANVAS_REPOSITORY} main`
  if (state === 'missing') return `skipped; ${where} does not exist yet.`
  if (state === 'current') return `${where} matches the current index.`
  return `${where} is older than the current index; refresh it in Canvas.`
}

const day = date => date.toISOString().slice(0, 10)
// Table cells hold one line, with pipes escaped.
const cell = text => text.replace(/\s*\r?\n\s*/g, ' ').replaceAll('|', '\\|')

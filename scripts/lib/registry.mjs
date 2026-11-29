// The pipeline behind the one command: load every folder and check it against
// the rules, check versions against the base and the releases, build each
// changed hosted plugin in isolation against the pinned Canvas, then derive
// the README plugin table, the index and the release plan from the same
// manifests. Each step runs only when every earlier one found no problem.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildEach } from './build.mjs'
import { LOCK, prepareCanvas } from './canvas.mjs'
import { isRegistered, loadFolders, readText } from './folders.mjs'
import { blobId, headCommit, readBase } from './git.mjs'
import { openGitHub, REPOSITORY } from './github.mjs'
import { healthIssues, needsMaintainer, statusesOf } from './issues.mjs'
import { buildIndex, TABLE_END, TABLE_START, withPluginTable } from './outputs.mjs'
import { releasePlanned } from './release.mjs'
import { checkFolders } from './rules.mjs'
import { checkVersions, releaseTag } from './versions.mjs'

export const README = 'README.md'
export const INDEX_PATH = '_site/index.json'
export const CANVAS_CACHE = '.canvas'
const log = message => console.log(message)

// Returns { problems } sorted by file and line. When there are none it also
// returns what to write: readme (only when it changes), index, archives
// ([{ id, version, name, data, sha256 }]), plan (with a base:
// { commit, canvas, releases }), and the listed and archived folder counts.
// With check, a README table that would change is a problem instead.
export async function runRegistry(root, { check = false, base: baseRef } = {}) {
  const folders = await loadFolders(root)
  const problems = checkFolders(folders).sort(byFileAndLine)
  if (problems.length > 0) return { problems }

  const manifests = folders.plugins.map(folder => folder.manifest)
  const readme = (await readText(join(root, README)))?.replaceAll('\r\n', '\n')
  const updated = readme === undefined ? undefined : withPluginTable(readme, manifests)
  const readmeProblem = describeReadmeProblem(readme, updated, check)
  if (readmeProblem !== undefined) return { problems: [{ file: README, rule: 'readme-table', message: readmeProblem }] }

  const base = readBase(root, baseRef)
  const head = base && headCommit(root)
  const hosted = folders.plugins.filter(folder => !isRegistered(folder.manifest))
  const github = openGitHub()
  const releases = await listReleases(github, hosted)
  const versions = checkVersions(hosted, base, releases, head)
  if (versions.problems.length > 0) return { problems: versions.problems }

  // A check also builds template/, so the plugin everyone copies keeps working.
  const toBuild = [...(await changedSince(root, base, hosted)), ...(check && folders.template ? [folders.template] : [])]
  const built = await buildHosted(root, toBuild, { base, planned: versions.planned, github })
  if (built.problems.length > 0) return { problems: built.problems }
  const planned = versions.planned.map(release => ({ ...release, archive: built.archives.find(archive => archive.id === release.id) }))
  return {
    problems,
    readme: updated === readme ? undefined : updated,
    index: buildIndex(manifests, [...releases, ...planned.map(asRelease)]),
    archives: built.archives,
    plan: base && { commit: head, canvas: built.canvasVersion, releases: planned.map(({ archive, ...release }) => release) },
    listed: folders.plugins.length,
    archived: folders.archived.length,
  }
}

// After a merge: creates the Releases the check planned, then builds the index
// from this checkout's manifests, GitHub's own list of releases and the open
// health issues, so what is published never depends on files the plugin
// builds could reach. Returns { problems } or { problems: [], index }.
export async function runRelease(root) {
  const github = openGitHub()
  await releasePlanned(root, github, log)
  const folders = await loadFolders(root)
  const problems = checkFolders(folders).sort(byFileAndLine)
  if (problems.length > 0) return { problems }
  const hosted = folders.plugins.filter(folder => !isRegistered(folder.manifest))
  const statuses = statusesOf(needsMaintainer(healthIssues(await listIssues(github))))
  return { problems, index: buildIndex(folders.plugins.map(folder => folder.manifest), await listReleases(github, hosted), statuses) }
}

// Only hosted plugins have releases, so without one nothing is asked of GitHub.
export async function listReleases(github, hosted) {
  if (hosted.length === 0) return []
  try {
    return await github.listReleases()
  } catch (error) {
    throw new Error(`could not list the releases of ${REPOSITORY}: ${error.message}`)
  }
}

export async function listIssues(github) {
  try {
    return await github.listIssues()
  } catch (error) {
    throw new Error(`could not list the issues of ${REPOSITORY}: ${error.message}`)
  }
}

// Every hosted plugin without a base or when canvas.lock.json changed; else those whose folder changed.
async function changedSince(root, base, hosted) {
  if (base === undefined) return hosted
  const lock = await readFile(join(root, LOCK)).catch(() => Buffer.alloc(0))
  if (base.blobOf(LOCK) !== blobId(lock)) return hosted
  return hosted.filter(folder => base.changed(folder))
}

// Nothing downloads when no hosted plugin needs building. Each failing build
// is a problem, unless it is tolerated.
async function buildHosted(root, folders, context) {
  if (folders.length === 0) return { problems: [], archives: [] }
  const { problems, canvas } = await prepareCanvas(root, join(root, CANVAS_CACHE))
  if (problems.length > 0) return { problems }
  const results = await buildEach(folders, canvas, log)
  const failed = results.filter(result => result.problems.length > 0)
  const passing = await tolerated(failed, context)
  return {
    problems: failed.filter(result => !passing.has(result)).flatMap(result => result.problems),
    archives: results
      .filter(result => result.archive !== undefined)
      .map(({ folder, archive }) => ({ id: folder.manifest.id, version: folder.manifest.version, ...archive })),
    canvasVersion: canvas.version,
  }
}

// A plugin that needs a maintainer no longer blocks a Canvas upgrade: its
// failing build passes while its folder is as it was at the base, so that only
// the Canvas pin changed under it, and while it is not being released. Issues
// are listed only when such a build fails. Returns the tolerated results.
async function tolerated(failed, { base, planned, github }) {
  const candidates = failed.filter(
    ({ folder }) => folder.dir.startsWith('plugins/') && !base?.changed(folder) && !planned.some(({ id }) => id === folder.manifest.id),
  )
  if (candidates.length === 0) return new Set()
  const marked = needsMaintainer(healthIssues(await listIssues(github)))
  const passing = new Set()
  for (const result of candidates) {
    const issue = marked.get(result.folder.manifest.id)
    if (issue === undefined) continue
    log(`${result.folder.dir} fails, but it needs a maintainer (#${issue.number}), so it does not block: ${result.problems[0].message}`)
    passing.add(result)
  }
  return passing
}

// A planned release in the shape GitHub lists releases, so the index counts it.
const asRelease = ({ id, version, prerelease, archive }) => ({
  tag: releaseTag(id, version),
  prerelease,
  assets: [{ name: archive.name, sha256: archive.sha256 }],
})

function describeReadmeProblem(readme, updated, check) {
  if (readme === undefined) return 'is missing'
  if (updated === undefined) return `needs the markers ${TABLE_START} and ${TABLE_END}`
  if (check && updated !== readme) return 'the plugin table is out of date; run `node --run build` and commit README.md'
  return undefined
}

export function byFileAndLine(a, b) {
  return (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0)
}

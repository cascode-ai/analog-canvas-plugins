// The pipeline behind the one command: load every folder and check it against
// the rules, check versions against the base and the releases, build each
// changed hosted plugin in isolation against the pinned Canvas, then derive
// the README plugin table, the index and the release plan from the same
// manifests. Each step runs only when every earlier one found no problem.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256 } from './archive.mjs'
import { buildInIsolation } from './build.mjs'
import { LOCK, prepareCanvas } from './canvas.mjs'
import { isRegistered, loadFolders, readText } from './folders.mjs'
import { blobId, headCommit, readBase } from './git.mjs'
import { openGitHub } from './github.mjs'
import { buildIndex, TABLE_END, TABLE_START, withPluginTable } from './outputs.mjs'
import { checkFolders } from './rules.mjs'
import { archiveName, checkVersions, releaseTag } from './versions.mjs'

export const README = 'README.md'
export const INDEX_PATH = '_site/index.json'
export const DIST = 'dist'
export const RELEASE_PLAN = 'dist/release-plan.json'
const CANVAS_CACHE = '.canvas'

// Returns { problems } sorted by file and line. When there are none it also
// returns what to write: readme (only when it changes), index, archives
// ([{ id, version, name, data, sha256 }]), plan (with a base:
// { commit, canvas, releases }), and the listed and archived folder counts.
// With check, a README table that would change is a problem instead.
export async function runRegistry(root, { check = false, base: baseRef, github = openGitHub(), log = console.log } = {}) {
  const folders = await loadFolders(root)
  const problems = checkFolders(folders).sort(byFileAndLine)
  if (problems.length > 0) return { problems }

  const manifests = folders.plugins.map(folder => folder.manifest)
  const readme = (await readText(join(root, README)))?.replaceAll('\r\n', '\n')
  const updated = readme === undefined ? undefined : withPluginTable(readme, manifests)
  const readmeProblem = describeReadmeProblem(readme, updated, check)
  if (readmeProblem !== undefined) return { problems: [{ file: README, rule: 'readme-table', message: readmeProblem }] }

  const base = readBase(root, baseRef)
  const hosted = folders.plugins.filter(folder => !isRegistered(folder.manifest))
  const releases = hosted.length > 0 ? await github.listReleases() : []
  const versions = checkVersions(hosted, base, releases)
  if (versions.problems.length > 0) return { problems: versions.problems }

  // A check also builds template/, so the plugin everyone copies keeps working.
  const toBuild = [...(await changedSince(root, base, hosted)), ...(check && folders.template ? [folders.template] : [])]
  const built = await buildHosted(root, toBuild, log)
  if (built.problems.length > 0) return { problems: built.problems }
  const planned = versions.planned.map(release => ({ ...release, archive: built.archives.find(archive => archive.id === release.id) }))
  return {
    problems,
    readme: updated === readme ? undefined : updated,
    index: buildIndex(manifests, [...releases, ...planned.map(asRelease)]),
    archives: built.archives,
    plan: base && { commit: headCommit(root), canvas: built.canvasVersion, releases: planned.map(({ archive, ...release }) => release) },
    listed: folders.plugins.length,
    archived: folders.archived.length,
  }
}

// Creates the Releases that dist/release-plan.json lists, from the archives
// next to it; a release that already exists is left as it is. A check without
// a base plans nothing, so a missing plan releases nothing.
export async function runRelease(root, { github = openGitHub(), log = console.log } = {}) {
  const text = await readText(join(root, RELEASE_PLAN))
  if (text === undefined) return log(`No ${RELEASE_PLAN}; nothing to release.`)
  const plan = JSON.parse(text)
  const existing = new Set((await github.listReleases()).map(({ tag }) => tag))
  for (const { id, version, prerelease } of plan.releases) {
    const tag = releaseTag(id, version)
    if (existing.has(tag)) {
      log(`${tag} exists already; left as it is.`)
      continue
    }
    const dir = join(root, DIST, `${id}-${version}`)
    const name = archiveName(id, version)
    const assets = [
      { name, data: await readFile(join(dir, name)) },
      { name: 'SHA256SUMS.txt', data: await readFile(join(dir, 'SHA256SUMS.txt')) },
    ]
    if (assets[1].data.toString('utf8') !== `${sha256(assets[0].data)}  ${name}\n`) {
      throw new Error(`${dir}: ${name} does not match its SHA256SUMS.txt; nothing was released for ${tag}`)
    }
    const canvas = `Canvas MCP ${plan.canvas} (https://github.com/cascode-ai/analog-canvas/releases/tag/mcp-v${plan.canvas})`
    const notes = `Built and tested in isolation against ${canvas}.\n\nCheck the download against SHA256SUMS.txt.\n`
    await github.createRelease({ tag, target: plan.commit, title: `${id} ${version}`, notes, prerelease, assets })
    log(`Released ${tag}.`)
  }
}

// Every hosted plugin without a base or when canvas.lock.json changed; else those whose folder changed.
async function changedSince(root, base, hosted) {
  if (base === undefined) return hosted
  const lock = await readFile(join(root, LOCK)).catch(() => Buffer.alloc(0))
  if (base.blobOf(LOCK) !== blobId(lock)) return hosted
  return hosted.filter(folder => base.changed(folder))
}

// Nothing downloads when no hosted plugin needs building.
async function buildHosted(root, folders, log) {
  if (folders.length === 0) return { problems: [], archives: [] }
  const { problems, canvas } = await prepareCanvas(root, join(root, CANVAS_CACHE))
  if (problems.length > 0) return { problems }
  const archives = []
  for (const folder of folders) {
    log(`Building ${folder.dir} in isolation against Canvas MCP ${canvas.version}.`)
    const result = await buildInIsolation(folder, canvas, log)
    if (result.problems.length > 0) return { problems: result.problems }
    log(`Built ${folder.dir} in isolation.`)
    archives.push({ id: folder.manifest.id, version: folder.manifest.version, ...result.archive })
  }
  return { problems: [], archives, canvasVersion: canvas.version }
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

function byFileAndLine(a, b) {
  return (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0)
}

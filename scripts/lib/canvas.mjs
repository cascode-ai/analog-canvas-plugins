// The pinned Canvas. canvas.lock.json names one Canvas MCP release and the
// SHA-256 of its SHA256SUMS.txt; the MCP package, the headless bundle and
// interfaces.json are checked against that file before anything uses them.
// Assets download once into a cache folder per version and are checked again
// on every run. A lock is { version, sha256sums }.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { sha256, untarGz } from './archive.mjs'
import { readText } from './folders.mjs'
import { CANVAS_REPOSITORY } from './github.mjs'
import { compareVersions } from './versions.mjs'

export const LOCK = 'canvas.lock.json'
export const INTERFACES = 'interfaces.json'
const CANVAS_RELEASES = `https://github.com/${CANVAS_REPOSITORY}/releases`
const SUMS = 'SHA256SUMS.txt'
const MCP_TAG = /^mcp-v(\d+\.\d+\.\d+)$/

export const canvasReleaseUrl = version => `${CANVAS_RELEASES}/tag/mcp-v${version}`
export const lockText = ({ version, sha256sums }) => `${JSON.stringify({ version, sha256sums }, null, 2)}\n`

// Returns { problems } or, when every asset checks out,
// { problems: [], canvas: { version, mcpFiles: [{ path, data }], headless: { name, data } } }.
// The lock defaults to canvas.lock.json.
export async function prepareCanvas(root, cacheDir, pinned) {
  const lock = pinned ?? (await readLock(root))
  if (lock.problem) return { problems: [lock.problem] }
  const { version } = lock
  const sums = await readSums(root, cacheDir, lock)
  if (sums.problem) return { problems: [sums.problem] }
  const assets = {}
  const problems = []
  for (const [key, name] of [
    ['mcp', `analog-canvas-mcp-server-${version}.tgz`],
    ['headless', `analog-canvas-headless-${version}.mjs`],
  ]) {
    const asset = await readListed(root, cacheDir, version, sums.listed, name)
    if (asset.problem) problems.push(asset.problem)
    else assets[key] = { name, data: asset.data }
  }
  if (problems.length > 0) return { problems }
  return { problems, canvas: { version, mcpFiles: untarGz(assets.mcp.data), headless: assets.headless } }
}

// What the release publishes about its interfaces: { problems: [], interfaces }
// with the interfaces of its interfaces.json, or null when SHA256SUMS.txt lists
// no such file, as before Canvas MCP 0.17.128; or { problems }.
export async function readInterfaces(root, cacheDir, lock) {
  const sums = await readSums(root, cacheDir, lock)
  if (sums.problem) return { problems: [sums.problem] }
  if (!sums.listed.has(INTERFACES)) return { problems: [], interfaces: null }
  const asset = await readListed(root, cacheDir, lock.version, sums.listed, INTERFACES)
  if (asset.problem) return { problems: [asset.problem] }
  const problem = message => ({ problems: [{ file: displayPath(root, join(cacheDir, lock.version, INTERFACES)), rule: 'canvas-asset', message }] })
  let published
  try {
    published = JSON.parse(asset.data.toString('utf8'))
  } catch (error) {
    return problem(`is not valid JSON: ${error.message}`)
  }
  const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
  if (published?.schemaVersion !== 1 || !isObject(published.interfaces) || !Object.values(published.interfaces).every(isObject)) {
    return problem('is not { "schemaVersion": 1, "interfaces": { <key>: { "writes", "oldestRead" } } }')
  }
  return { problems: [], interfaces: published.interfaces }
}

// The highest Canvas MCP version above the pinned one among the releases
// ([{ tag, prerelease }]); pre-releases and other tags are left out. Or undefined.
export function newestAbove(version, releases) {
  return releases
    .filter(release => !release.prerelease)
    .map(release => MCP_TAG.exec(release.tag)?.[1])
    .filter(found => found !== undefined && compareVersions(found, version) > 0)
    .sort(compareVersions)
    .at(-1)
}

// A lock for the release, from its SHA256SUMS.txt as it downloads now: { lock } or { problem }.
export async function lockFor(root, cacheDir, version) {
  const sums = await fetchAsset(join(cacheDir, version), version, SUMS)
  if (sums.problem) return { problem: { file: displayPath(root, join(cacheDir, version, SUMS)), rule: 'canvas-asset', message: sums.problem } }
  return { lock: { version, sha256sums: sha256(sums.data) } }
}

export async function readLock(root) {
  const problem = message => ({ problem: { file: LOCK, rule: 'canvas-lock', message } })
  const text = await readText(join(root, LOCK))
  if (text === undefined) return problem('is missing; it pins the Canvas MCP release that hosted plugins build against')
  let lock
  try {
    lock = JSON.parse(text)
  } catch (error) {
    return problem(`is not valid JSON: ${error.message}`)
  }
  if (!/^\d+\.\d+\.\d+$/.test(lock?.version ?? '')) return problem('needs "version": the Canvas MCP version, such as 0.17.127')
  if (!/^[0-9a-f]{64}$/.test(lock.sha256sums ?? '')) return problem('needs "sha256sums": the SHA-256 of that release\'s SHA256SUMS.txt')
  return lock
}

// The release's SHA256SUMS.txt checked against the lock: { listed: Map name → SHA-256 } or { problem }.
async function readSums(root, cacheDir, { version, sha256sums }) {
  const sums = await fetchAsset(join(cacheDir, version), version, SUMS)
  if (sums.problem) return { problem: { file: displayPath(root, join(cacheDir, version, SUMS)), rule: 'canvas-asset', message: sums.problem } }
  const sumsDigest = sha256(sums.data)
  if (sumsDigest !== sha256sums) {
    return { problem: { file: LOCK, rule: 'canvas-lock', message: `pins ${SUMS} of Canvas MCP ${version} at ${sha256sums}, but it has SHA-256 ${sumsDigest}` } }
  }
  const listed = new Map(
    sums.data
      .toString('utf8')
      .split(/\r?\n/)
      .map(line => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
      .filter(Boolean)
      .map(([, digest, name]) => [name, digest]),
  )
  return { listed }
}

// An asset that SHA256SUMS.txt lists, with the digest it lists: { data } or { problem }.
async function readListed(root, cacheDir, version, listed, name) {
  const fail = message => ({ problem: { file: displayPath(root, join(cacheDir, version, name)), rule: 'canvas-asset', message } })
  const expected = listed.get(name)
  const asset = await fetchAsset(join(cacheDir, version), version, name)
  if (asset.problem) return fail(asset.problem)
  if (expected === undefined) return fail(`is not listed in ${SUMS} of Canvas MCP ${version}`)
  const digest = sha256(asset.data)
  if (digest !== expected) return fail(`has SHA-256 ${digest}, not the ${expected} that ${SUMS} of Canvas MCP ${version} lists`)
  return { data: asset.data }
}

// { data } from the cache, downloading it first when it is not there; or { problem }.
async function fetchAsset(dir, version, name) {
  const path = join(dir, name)
  try {
    return { data: await readFile(path) }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const url = `${CANVAS_RELEASES}/download/mcp-v${version}/${name}`
  let response
  try {
    response = await fetch(url)
  } catch (error) {
    return { problem: `could not be downloaded from ${url}: ${error.message}` }
  }
  if (!response.ok) return { problem: `could not be downloaded from ${url}: HTTP ${response.status}` }
  const data = Buffer.from(await response.arrayBuffer())
  await mkdir(dir, { recursive: true })
  await writeFile(path, data)
  return { data }
}

function displayPath(root, path) {
  const inside = relative(root, path)
  return inside.startsWith('..') || isAbsolute(inside) ? path : inside.split(sep).join('/')
}

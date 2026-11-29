// The pinned Canvas. canvas.lock.json names one Canvas MCP release and the
// SHA-256 of its SHA256SUMS.txt; the MCP package and the headless bundle are
// checked against that file before any plugin sees them. Assets download once
// into a cache folder per version and are checked again on every run.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { sha256, untarGz } from './archive.mjs'
import { readText } from './folders.mjs'

export const LOCK = 'canvas.lock.json'
const CANVAS_RELEASES = 'https://github.com/cascode-ai/analog-canvas/releases'

export const canvasReleaseUrl = version => `${CANVAS_RELEASES}/tag/mcp-v${version}`

// Returns { problems } or, when every asset checks out,
// { problems: [], canvas: { version, mcpFiles: [{ path, data }], headless: { name, data } } }.
export async function prepareCanvas(root, cacheDir) {
  const lock = await readLock(root)
  if (lock.problem) return { problems: [lock.problem] }
  const { version, sha256sums } = lock
  const cachePath = name => displayPath(root, join(cacheDir, version, name))
  const fetchCached = name => fetchAsset(join(cacheDir, version), version, name)

  const sums = await fetchCached('SHA256SUMS.txt')
  if (sums.problem) return { problems: [{ file: cachePath('SHA256SUMS.txt'), rule: 'canvas-asset', message: sums.problem }] }
  const sumsDigest = sha256(sums.data)
  if (sumsDigest !== sha256sums) {
    const message = `pins SHA256SUMS.txt of Canvas MCP ${version} at ${sha256sums}, but it has SHA-256 ${sumsDigest}`
    return { problems: [{ file: LOCK, rule: 'canvas-lock', message }] }
  }

  const listed = new Map(
    sums.data
      .toString('utf8')
      .split(/\r?\n/)
      .map(line => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
      .filter(Boolean)
      .map(([, digest, name]) => [name, digest]),
  )
  const assets = {}
  const problems = []
  for (const [key, name] of [
    ['mcp', `analog-canvas-mcp-server-${version}.tgz`],
    ['headless', `analog-canvas-headless-${version}.mjs`],
  ]) {
    const asset = await fetchCached(name)
    const expected = listed.get(name)
    const digest = asset.data && sha256(asset.data)
    if (asset.problem) problems.push({ file: cachePath(name), rule: 'canvas-asset', message: asset.problem })
    else if (expected === undefined) {
      problems.push({ file: cachePath(name), rule: 'canvas-asset', message: `is not listed in SHA256SUMS.txt of Canvas MCP ${version}` })
    } else if (digest !== expected) {
      const message = `has SHA-256 ${digest}, not the ${expected} that SHA256SUMS.txt of Canvas MCP ${version} lists`
      problems.push({ file: cachePath(name), rule: 'canvas-asset', message })
    } else assets[key] = { name, data: asset.data }
  }
  if (problems.length > 0) return { problems }
  return { problems, canvas: { version, mcpFiles: untarGz(assets.mcp.data), headless: assets.headless } }
}

async function readLock(root) {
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

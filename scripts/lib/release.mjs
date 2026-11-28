// What a merge releases. A check with a base writes dist/<id>-<version>/ with
// the zip and its SHA256SUMS.txt for every plugin it built, and
// dist/release-plan.json naming the versions to release. The release step,
// which runs no plugin code, creates those Releases.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256 } from './archive.mjs'
import { canvasReleaseUrl } from './canvas.mjs'
import { readText } from './folders.mjs'
import { archiveName, releaseTag } from './versions.mjs'

export const DIST = 'dist'
const RELEASE_PLAN = `${DIST}/release-plan.json`
const distDir = (id, version) => `${DIST}/${id}-${version}`
const sumsLine = (digest, name) => `${digest}  ${name}\n`

// archives: [{ id, version, name, data, sha256 }]; plan: { commit, canvas, releases } or undefined.
export async function writeDist(root, archives, plan) {
  await rm(join(root, DIST), { recursive: true, force: true })
  for (const { id, version, name, data, sha256: digest } of archives) {
    const dir = join(root, distDir(id, version))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, name), data)
    await writeFile(join(dir, 'SHA256SUMS.txt'), sumsLine(digest, name))
  }
  if (plan) {
    await mkdir(join(root, DIST), { recursive: true })
    await writeFile(join(root, RELEASE_PLAN), `${JSON.stringify(plan, null, 2)}\n`)
  }
}

// Creates the planned Releases. Every archive is checked against its
// SHA256SUMS.txt before the first one is created; a Release that exists with
// its zip is left as it is, and one without it is an error.
export async function releasePlanned(root, github, log) {
  const text = await readText(join(root, RELEASE_PLAN))
  if (text === undefined) return log(`No ${RELEASE_PLAN}; nothing to release.`)
  const plan = JSON.parse(text)
  const existing = new Map((await github.listReleases()).map(release => [release.tag, release]))
  const pending = []
  for (const { id, version, prerelease } of plan.releases) {
    const tag = releaseTag(id, version)
    const name = archiveName(id, version)
    const released = existing.get(tag)
    if (released?.assets.some(asset => asset.name === name)) {
      log(`${tag} exists already; left as it is.`)
      continue
    }
    if (released) throw new Error(`${tag} exists without ${name}; delete that Release and run the release again`)
    const dir = distDir(id, version)
    const archive = await readFile(join(root, dir, name))
    const sums = await readFile(join(root, dir, 'SHA256SUMS.txt'))
    if (sums.toString('utf8') !== sumsLine(sha256(archive), name)) {
      throw new Error(`${dir}/${name} does not match its SHA256SUMS.txt; nothing was released`)
    }
    pending.push({ tag, title: `${id} ${version}`, prerelease, assets: [{ name, data: archive }, { name: 'SHA256SUMS.txt', data: sums }] })
  }
  const notes =
    `Built and tested in isolation against Canvas MCP ${plan.canvas} (${canvasReleaseUrl(plan.canvas)}).\n\n` +
    'Check the download against SHA256SUMS.txt.\n'
  for (const release of pending) {
    await github.createRelease({ ...release, target: plan.commit, notes })
    log(`Released ${release.tag}.`)
  }
}

// Versions of hosted plugins: semantic-version order, and the releases tagged
// <id>-v<version> in this repository.
import { REPOSITORY_URL } from './github.mjs'

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/

// Negative, zero or positive, by semantic-version precedence.
export function compareVersions(a, b) {
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return Math.sign(x.core[i] - y.core[i])
  if (x.pre.length === 0 || y.pre.length === 0) return Math.sign(y.pre.length - x.pre.length)
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]]
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1
    const [pNumeric, qNumeric] = [/^\d+$/.test(p), /^\d+$/.test(q)]
    if (pNumeric && qNumeric && Number(p) !== Number(q)) return Math.sign(Number(p) - Number(q))
    if (pNumeric !== qNumeric) return pNumeric ? -1 : 1
    if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

export const isPrerelease = version => version.includes('-')
export const releaseTag = (id, version) => `${id}-v${version}`
export const archiveName = (id, version) => `${id}-${version}.zip`

// [{ version, prerelease, release }] for every release of the plugin, highest first.
export function releasesOf(id, releases) {
  const prefix = `${id}-v`
  return releases
    .filter(release => release.tag.startsWith(prefix) && SEMVER.test(release.tag.slice(prefix.length)))
    .map(release => ({ version: release.tag.slice(prefix.length), prerelease: release.prerelease, release }))
    .sort((a, b) => compareVersions(b.version, a.version))
}

// Versions only increase. With a base, a hosted plugin whose version changed
// must be above its base version and above every version already released,
// and it is planned for release; a Release of it at head (the commit being
// checked) means a rerun, which plans nothing. Without a base, a version below
// a released one is a problem. Returns { problems, planned: [{ id, version, prerelease }] }.
export function checkVersions(hosted, base, releases, head) {
  const problems = []
  const planned = []
  for (const { manifest, manifestPath } of hosted) {
    const { id, version } = manifest
    const highest = releasesOf(id, releases)[0]
    const previous = base?.manifestAt(manifestPath)?.version
    const problem = message => problems.push({ file: manifestPath, rule: 'version-increases', message: `${message}; versions only increase` })
    if (base === undefined) {
      if (highest && compareVersions(version, highest.version) < 0) problem(`version ${version} is below ${highest.version}, already released`)
    } else if (previous === version || (highest?.version === version && highest.release.target === head)) {
      continue
    } else if (previous !== undefined && compareVersions(version, previous) < 0) {
      problem(`version ${version} is lower than ${previous} at the base`)
    } else if (highest && compareVersions(version, highest.version) <= 0) {
      problem(`version ${version} is not above ${highest.version}, already released as ${highest.release.tag}`)
    } else {
      planned.push({ id, version, prerelease: isPrerelease(version) })
    }
  }
  return { problems, planned }
}

// What the index shows as a hosted plugin's latest release: the highest that
// is not a pre-release, or null.
export function latestRelease(id, releases) {
  const latest = releasesOf(id, releases).find(({ prerelease }) => !prerelease)
  if (latest === undefined) return null
  const name = archiveName(id, latest.version)
  return {
    version: latest.version,
    download: `${REPOSITORY_URL}/releases/download/${latest.release.tag}/${name}`,
    sha256: latest.release.assets.find(asset => asset.name === name)?.sha256 ?? null,
  }
}

function parse(version) {
  const dash = version.indexOf('-')
  return {
    core: (dash === -1 ? version : version.slice(0, dash)).split('.').map(Number),
    pre: dash === -1 ? [] : version.slice(dash + 1).split('.'),
  }
}

// The registry's view of this repository's GitHub Releases. When
// REGISTRY_GITHUB_FAKE names a JSON file, that file stands in for the API, so
// tests read and write releases without a network.
//   listReleases() → [{ tag, prerelease, assets: [{ name, sha256 }] }]
//   createRelease({ tag, target, title, notes, prerelease, assets: [{ name, data }] })
import { readFile, writeFile } from 'node:fs/promises'
import { sha256 } from './archive.mjs'

export const REPOSITORY = 'cascode-ai/analog-canvas-plugins'

export function openGitHub(env = process.env) {
  return env.REGISTRY_GITHUB_FAKE ? fakeGitHub(env.REGISTRY_GITHUB_FAKE) : apiGitHub(env.GITHUB_TOKEN)
}

function fakeGitHub(path) {
  const read = async () => JSON.parse(await readFile(path, 'utf8'))
  return {
    async listReleases() {
      return (await read()).releases
    },
    async createRelease({ assets, ...release }) {
      const state = await read()
      state.releases.push({ ...release, assets: assets.map(({ name, data }) => ({ name, sha256: sha256(data), size: data.length })) })
      await writeFile(path, `${JSON.stringify(state, null, 2)}\n`)
    },
  }
}

function apiGitHub(token) {
  const request = async (url, init = {}) => {
    const response = await fetch(url, {
      ...init,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'analog-canvas-plugins-registry',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    })
    if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${url} answered HTTP ${response.status}: ${await response.text()}`)
    return response.json()
  }
  return {
    async listReleases() {
      const releases = []
      for (let page = 1; ; page++) {
        const batch = await request(`https://api.github.com/repos/${REPOSITORY}/releases?per_page=100&page=${page}`)
        releases.push(
          ...batch.map(release => ({
            tag: release.tag_name,
            prerelease: release.prerelease,
            assets: release.assets.map(asset => ({ name: asset.name, sha256: asset.digest?.replace(/^sha256:/, '') })),
          })),
        )
        if (batch.length < 100) return releases
      }
    },
    async createRelease({ tag, target, title, notes, prerelease, assets }) {
      const release = await request(`https://api.github.com/repos/${REPOSITORY}/releases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tag_name: tag, target_commitish: target, name: title, body: notes, prerelease, make_latest: 'false' }),
      })
      for (const { name, data } of assets) {
        await request(`https://uploads.github.com/repos/${REPOSITORY}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: data,
        })
      }
    },
  }
}

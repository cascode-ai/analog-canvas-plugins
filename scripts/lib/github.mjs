// The registry's view of this repository's GitHub Releases. When
// REGISTRY_GITHUB_FAKE names a JSON file, that file stands in for the API, so
// tests read and write releases without a network; REGISTRY_GITHUB_API points
// the real client at another server.
//   listReleases() → [{ tag, target, prerelease, assets: [{ name, sha256 }] }], drafts left out
//   createRelease({ tag, target, title, notes, prerelease, assets: [{ name, data }] })
import { readFile, writeFile } from 'node:fs/promises'
import { sha256 } from './archive.mjs'

export const REPOSITORY = 'cascode-ai/analog-canvas-plugins'
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`

export function openGitHub(env = process.env) {
  if (env.REGISTRY_GITHUB_FAKE) return fakeGitHub(env.REGISTRY_GITHUB_FAKE)
  return apiGitHub(env.REGISTRY_GITHUB_API ?? 'https://api.github.com', env.GITHUB_TOKEN)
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

function apiGitHub(api, token) {
  const releasesUrl = `${api}/repos/${REPOSITORY}/releases`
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
    return response.status === 204 ? undefined : response.json()
  }
  return {
    async listReleases() {
      const releases = []
      for (let page = 1; ; page++) {
        const batch = await request(`${releasesUrl}?per_page=100&page=${page}`)
        for (const release of batch.filter(release => !release.draft)) {
          releases.push({
            tag: release.tag_name,
            target: release.target_commitish,
            prerelease: release.prerelease,
            assets: release.assets.map(asset => ({ name: asset.name, sha256: asset.digest?.replace(/^sha256:/, '') })),
          })
        }
        if (batch.length < 100) return releases
      }
    },
    // A draft first, published only once every asset has uploaded, so a failed
    // upload never leaves a public Release without its files.
    async createRelease({ tag, target, title, notes, prerelease, assets }) {
      const draft = await request(releasesUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tag_name: tag, target_commitish: target, name: title, body: notes, prerelease, draft: true, make_latest: 'false' }),
      })
      try {
        const uploads = draft.upload_url.replace(/\{.*\}$/, '')
        for (const { name, data } of assets) {
          await request(`${uploads}?name=${encodeURIComponent(name)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: data,
          })
        }
        await request(`${releasesUrl}/${draft.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ draft: false }),
        })
      } catch (error) {
        await request(`${releasesUrl}/${draft.id}`, { method: 'DELETE' }).catch(() => undefined)
        throw error
      }
    },
  }
}

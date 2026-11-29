// The registry's view of GitHub: this repository's Releases, issues, the one
// upgrade pull request and its check, the Canvas repository's MCP releases and
// index copy, and the repositories that registered plugins name. When
// REGISTRY_GITHUB_FAKE names a JSON file, that file stands in for the API, so
// tests read and write all of it without a network; REGISTRY_GITHUB_API points
// the real client at another server. When REGISTRY_GITHUB_SNAPSHOT names the
// file that saveSnapshot wrote, the three listings come from it: a run that
// builds plugins then needs no token, and GitHub's limit on requests without
// one cannot stop it.
//   listReleases() → [{ tag, target, prerelease, assets: [{ name, sha256 }] }], drafts left out
//   createRelease({ tag, target, title, notes, prerelease, assets: [{ name, data }] })
//   listCanvasReleases() → [{ tag, prerelease }] of the Canvas repository, drafts left out
//   canvasIndexCopy() → the text of Canvas's committed index copy on main, or undefined
//   repository('owner/name') → { private, archived, released }, or undefined when GitHub shows none
//   listIssues() → [{ number, title, body, createdAt }], the open issues
//   createIssue({ title, body }) → { number, createdAt }; updateIssue(number, { title, body })
//   closeIssue(number, comment)
//   updateBranch(branch, base, path, text, message) → head: creates the branch at the commit
//     base, or merges base into it, then commits text to path when it differs there
//   openPull(branch) → { number, title, body }, or undefined; createPull({ title, body, head, base })
//     → { number }, or throws PullsNotAllowed; updatePull(number, { title, body })
//   checkRuns(commit, name) → how many check runs of that name the commit has
//   dispatchWorkflow(file, ref) starts that workflow on the branch ref
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { sha256 } from './archive.mjs'

export const REPOSITORY = 'cascode-ai/analog-canvas-plugins'
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`
export const CANVAS_REPOSITORY = 'cascode-ai/analog-canvas'
export const CANVAS_INDEX_COPY = 'config/plugins-index.json'
const NOT_ALLOWED = /not permitted to create or approve pull requests/

// GitHub refuses GITHUB_TOKEN a pull request while the repository or its
// organization does not allow GitHub Actions to create them.
export class PullsNotAllowed extends Error {}

export function openGitHub(env = process.env) {
  if (env.REGISTRY_GITHUB_FAKE) return fakeGitHub(env.REGISTRY_GITHUB_FAKE)
  if (env.REGISTRY_GITHUB_SNAPSHOT) return snapshotGitHub(env.REGISTRY_GITHUB_SNAPSHOT)
  return apiGitHub(env.REGISTRY_GITHUB_API ?? 'https://api.github.com', env.GITHUB_TOKEN)
}

// Saves what the runs that build plugins read from GitHub: { releases, issues,
// canvasReleases }. Returns it.
export async function saveSnapshot(github, path) {
  const snapshot = { releases: await github.listReleases(), issues: await github.listIssues(), canvasReleases: await github.listCanvasReleases() }
  await writeFile(path, `${JSON.stringify(snapshot, null, 2)}\n`)
  return snapshot
}

// Read once, when the run starts, so nothing a plugin build writes later changes it.
function snapshotGitHub(path) {
  let snapshot
  try {
    snapshot = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`could not read the GitHub snapshot ${path}: ${error.message}`)
  }
  const saved = {
    listReleases: async () => snapshot.releases,
    listIssues: async () => snapshot.issues,
    listCanvasReleases: async () => snapshot.canvasReleases,
  }
  // Every other method refuses; `then` stays undefined, so the client is no promise.
  return new Proxy(saved, {
    get: (target, name) =>
      target[name] ??
      (typeof name !== 'string' || name === 'then'
        ? undefined
        : async () => {
            throw new Error(`the GitHub snapshot ${path} holds releases, issues and Canvas releases; ask GitHub itself for ${name}()`)
          }),
  })
}

// The file holds { releases, canvasReleases, canvasIndexCopy, repositories:
// { 'owner/name': { private, archived, releases } }, issues, pulls, branches,
// checkRuns, dispatches, pullsRefused }; every key but releases may be left
// out. pullsRefused: true refuses pull requests the way such a GitHub does.
function fakeGitHub(path) {
  const read = async () => JSON.parse(await readFile(path, 'utf8'))
  const write = state => writeFile(path, `${JSON.stringify(state, null, 2)}\n`)
  const change = async edit => {
    const state = await read()
    const result = edit(state)
    await write(state)
    return result
  }
  const nextNumber = state => Math.max(0, ...[...(state.issues ?? []), ...(state.pulls ?? [])].map(({ number }) => number)) + 1
  const issue = (state, number) => state.issues.find(candidate => candidate.number === number)
  return {
    async listReleases() {
      return (await read()).releases
    },
    async createRelease({ assets, ...release }) {
      await change(state => {
        state.releases.push({ ...release, assets: assets.map(({ name, data }) => ({ name, sha256: sha256(data), size: data.length })) })
      })
    },
    async listCanvasReleases() {
      return (await read()).canvasReleases ?? []
    },
    async canvasIndexCopy() {
      const copy = (await read()).canvasIndexCopy
      return copy === undefined || copy === null ? undefined : typeof copy === 'string' ? copy : JSON.stringify(copy)
    },
    async repository(name) {
      const repository = (await read()).repositories?.[name]
      return repository && { private: repository.private, archived: repository.archived, released: repository.releases > 0 }
    },
    async listIssues() {
      return ((await read()).issues ?? []).filter(({ state }) => state === 'open').map(({ number, title, body, createdAt }) => ({ number, title, body, createdAt }))
    },
    async createIssue({ title, body }) {
      return change(state => {
        const created = { number: nextNumber(state), title, body, state: 'open', createdAt: new Date().toISOString(), comments: [] }
        state.issues = [...(state.issues ?? []), created]
        return { number: created.number, createdAt: created.createdAt }
      })
    },
    async updateIssue(number, fields) {
      await change(state => void Object.assign(issue(state, number), fields))
    },
    async closeIssue(number, comment) {
      await change(state => {
        const closed = issue(state, number)
        closed.comments = [...(closed.comments ?? []), comment]
        closed.state = 'closed'
      })
    },
    async updateBranch(branch, base, path, text, message) {
      return change(state => {
        state.branches ??= {}
        const current = state.branches[branch] ?? { files: {} }
        const files = { ...current.files, [path]: text }
        const head = createHash('sha1').update(JSON.stringify({ base, files })).digest('hex')
        state.branches[branch] = { base, files, head, message: files[path] === current.files[path] ? current.message : message }
        return head
      })
    },
    async openPull(branch) {
      const pull = ((await read()).pulls ?? []).find(({ head, state }) => head === branch && state === 'open')
      return pull && { number: pull.number, title: pull.title, body: pull.body }
    },
    async createPull({ title, body, head, base }) {
      if ((await read()).pullsRefused) throw new PullsNotAllowed('GitHub Actions is not permitted to create or approve pull requests.')
      return change(state => {
        const created = { number: nextNumber(state), title, body, head, base, state: 'open' }
        state.pulls = [...(state.pulls ?? []), created]
        return { number: created.number }
      })
    },
    async updatePull(number, fields) {
      await change(state => void Object.assign(state.pulls.find(pull => pull.number === number), fields))
    },
    async checkRuns(commit, name) {
      return ((await read()).checkRuns ?? []).filter(run => run.commit === commit && run.name === name).length
    },
    async dispatchWorkflow(file, ref) {
      await change(state => {
        state.dispatches = [...(state.dispatches ?? []), { workflow: file, ref }]
      })
    },
  }
}

function apiGitHub(api, token) {
  const repo = `${api}/repos/${REPOSITORY}`
  const releasesUrl = `${repo}/releases`
  // JSON by default; { raw: true } returns the text, and { missing: true } returns undefined on HTTP 404.
  const request = async (url, init = {}) => {
    const { raw, missing, ...options } = init
    const response = await fetch(url, {
      ...options,
      headers: {
        accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'analog-canvas-plugins-registry',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      },
    })
    if (missing && response.status === 404) return undefined
    if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${url} answered HTTP ${response.status}: ${await response.text()}`)
    if (response.status === 204) return undefined
    return raw ? response.text() : response.json()
  }
  const send = (url, method, body) => request(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  // Every item of a listing, page by page.
  const everyPage = async url => {
    const items = []
    for (let page = 1; ; page++) {
      const batch = await request(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
      items.push(...batch)
      if (batch.length < 100) return items
    }
  }
  return {
    async listReleases() {
      return (await everyPage(releasesUrl))
        .filter(release => !release.draft)
        .map(release => ({
          tag: release.tag_name,
          target: release.target_commitish,
          prerelease: release.prerelease,
          assets: release.assets.map(asset => ({ name: asset.name, sha256: asset.digest?.replace(/^sha256:/, '') })),
        }))
    },
    // A draft first, published only once every asset has uploaded, so a failed
    // upload never leaves a public Release without its files.
    async createRelease({ tag, target, title, notes, prerelease, assets }) {
      const draft = await send(releasesUrl, 'POST', { tag_name: tag, target_commitish: target, name: title, body: notes, prerelease, draft: true, make_latest: 'false' })
      try {
        const uploads = draft.upload_url.replace(/\{.*\}$/, '')
        for (const { name, data } of assets) {
          await request(`${uploads}?name=${encodeURIComponent(name)}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: data,
          })
        }
        await send(`${releasesUrl}/${draft.id}`, 'PATCH', { draft: false })
      } catch (error) {
        await request(`${releasesUrl}/${draft.id}`, { method: 'DELETE' }).catch(() => undefined)
        throw error
      }
    },
    async listCanvasReleases() {
      return (await everyPage(`${api}/repos/${CANVAS_REPOSITORY}/releases`))
        .filter(release => !release.draft)
        .map(release => ({ tag: release.tag_name, prerelease: release.prerelease }))
    },
    canvasIndexCopy() {
      return request(`${api}/repos/${CANVAS_REPOSITORY}/contents/${CANVAS_INDEX_COPY}?ref=main`, { raw: true, missing: true })
    },
    // A private repository answers 404 like a missing one, unless the token may read it.
    async repository(name) {
      const found = await request(`${api}/repos/${name}`, { missing: true })
      if (found === undefined) return undefined
      const releases = await request(`${api}/repos/${name}/releases?per_page=10`)
      return { private: found.private, archived: found.archived, released: releases.some(release => !release.draft) }
    },
    async listIssues() {
      return (await everyPage(`${repo}/issues?state=open`))
        .filter(issue => issue.pull_request === undefined)
        .map(issue => ({ number: issue.number, title: issue.title, body: issue.body ?? '', createdAt: issue.created_at }))
    },
    async createIssue({ title, body }) {
      const created = await send(`${repo}/issues`, 'POST', { title, body })
      return { number: created.number, createdAt: created.created_at }
    },
    async updateIssue(number, fields) {
      await send(`${repo}/issues/${number}`, 'PATCH', fields)
    },
    async closeIssue(number, comment) {
      await send(`${repo}/issues/${number}/comments`, 'POST', { body: comment })
      await send(`${repo}/issues/${number}`, 'PATCH', { state: 'closed', state_reason: 'completed' })
    },
    // Only fast-forward updates: a branch that has moved on keeps its commits,
    // and one that conflicts with base is an error to resolve by hand.
    async updateBranch(branch, base, path, text, message) {
      const ref = `${repo}/git/ref/heads/${branch}`
      if ((await request(ref, { missing: true })) === undefined) {
        await send(`${repo}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: base })
      } else {
        try {
          await send(`${repo}/merges`, 'POST', { base: branch, head: base, commit_message: `Merge main into ${branch}` })
        } catch (error) {
          throw new Error(`could not merge main into ${branch}; resolve it there or delete the branch: ${error.message}`)
        }
      }
      const file = await request(`${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`)
      if (Buffer.from(file.content, 'base64').toString('utf8') !== text) {
        const content = Buffer.from(text).toString('base64')
        return (await send(`${repo}/contents/${path}`, 'PUT', { message, content, sha: file.sha, branch })).commit.sha
      }
      return (await request(ref)).object.sha
    },
    async openPull(branch) {
      const [pull] = await request(`${repo}/pulls?state=open&head=${REPOSITORY.split('/')[0]}:${encodeURIComponent(branch)}`)
      return pull && { number: pull.number, title: pull.title, body: pull.body ?? '' }
    },
    async createPull({ title, body, head, base }) {
      try {
        return { number: (await send(`${repo}/pulls`, 'POST', { title, body, head, base })).number }
      } catch (error) {
        if (!NOT_ALLOWED.test(error.message)) throw error
        throw new PullsNotAllowed(error.message)
      }
    },
    async updatePull(number, fields) {
      await send(`${repo}/pulls/${number}`, 'PATCH', fields)
    },
    async checkRuns(commit, name) {
      return (await request(`${repo}/commits/${commit}/check-runs?check_name=${encodeURIComponent(name)}`)).total_count
    },
    async dispatchWorkflow(file, ref) {
      await send(`${repo}/actions/workflows/${file}/dispatches`, 'POST', { ref })
    },
  }
}

// Loads every plugin folder, checks it against the rules and derives the
// outputs from the same manifests: the README plugin table and the index
// published on GitHub Pages.
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createValidator } from './schema.mjs'

export const REPOSITORY = 'https://github.com/cascode-ai/analog-canvas-plugins'
export const README = 'README.md'
export const INDEX_PATH = '_site/index.json'
export const MANIFEST = 'canvas-plugin.json'
export const MAX_FILE_BYTES = 1024 * 1024
const TABLE_START = '<!-- plugins:start -->'
const TABLE_END = '<!-- plugins:end -->'
const HOSTED_SECTIONS = ['Install', 'Use with Canvas']

// Text that pulls Canvas source into a plugin: the private @icm/* packages, or
// the Canvas repository through git or a source download. Release assets under
// github.com/cascode-ai/analog-canvas/releases/ are released artifacts and pass.
const CANVAS_REPO = String.raw`cascode-ai/analog-canvas(?![\w-])`
const CANVAS_SOURCE = [
  { pattern: /@icm\/[\w.-]+/i, describe: match => `refers to ${match}, which is Canvas source` },
  {
    pattern: new RegExp(
      [
        String.raw`(?:git\+[a-z]+://|github:|git@github\.com:)\S*?${CANVAS_REPO}`, // git dependency or remote
        String.raw`(?:raw\.githubusercontent|codeload\.github)\.com/${CANVAS_REPO}`, // raw files, source archives
        String.raw`github\.com/cascode-ai/analog-canvas/(?:archive|tarball|zipball|raw)/`,
        String.raw`cascode-ai/analog-canvas\.git\b`,
        String.raw`\bgit\s+(?:clone|submodule\s+add)\b.*${CANVAS_REPO}`,
        String.raw`(?<quote>["'])${CANVAS_REPO}(?:#[^"']*)?\k<quote>`, // npm's "owner/repo" shorthand
      ].join('|'),
      'i',
    ),
    describe: match => `fetches Canvas source (${match})`,
  },
]

const validateManifest = createValidator(
  JSON.parse(await readFile(new URL('../../schema/canvas-plugin.schema.json', import.meta.url), 'utf8')),
)

// Returns { problems: [{ file, line?, rule, message }] } and, when there are
// none, the outputs to write: { readme (only when it changes), index, listed, archived }.
// With check, a README table that would change is a problem instead.
export async function runRegistry(root, { check = false } = {}) {
  const problems = []
  // plugins/ holds the listed plugins. archive/ holds unlisted, unbuilt plugins
  // waiting for a maintainer: their folder names keep their ids, and only the
  // rules for files (size, no links) apply to them.
  const plugins = await loadArea(root, 'plugins', problems)
  const archived = await loadArea(root, 'archive', problems)
  for (const folder of plugins) folder.manifest = await readManifest(root, folder, problems)
  for (const folder of [...plugins, ...archived]) checkFileSizes(folder, problems)
  for (const folder of plugins) checkPlugin(folder, problems)
  checkUniqueIds(plugins, archived, problems)
  if (problems.length > 0) return { problems: sortProblems(problems) }

  const listed = plugins.map(folder => folder.manifest)
  const readme = (await readText(join(root, README)))?.replaceAll('\r\n', '\n')
  const updated = readme === undefined ? undefined : spliceTable(readme, renderTable(listed))
  if (updated === undefined) {
    problems.push({ file: README, rule: 'readme-table', message: `needs the markers ${TABLE_START} and ${TABLE_END}` })
  } else if (check && updated !== readme) {
    problems.push({
      file: README,
      rule: 'readme-table',
      message: 'the plugin table is out of date; run `node --run build` and commit README.md',
    })
  }
  if (problems.length > 0) return { problems }
  return {
    problems,
    readme: updated === readme ? undefined : updated,
    index: { indexVersion: 1, plugins: listed.map(indexEntry) },
    listed: plugins.length,
    archived: archived.length,
  }
}

async function loadArea(root, area, problems) {
  const folders = []
  for (const entry of await readEntries(join(root, area))) {
    const dir = `${area}/${entry.name}`
    if (entry.isDirectory()) {
      folders.push({ name: entry.name, dir, files: await listFiles(root, dir, problems), manifest: undefined })
    } else {
      problems.push({ file: dir, rule: 'plugin-folder', message: `${area}/ holds only plugin folders` })
    }
  }
  return folders
}

// The parsed manifest, or undefined when it is missing or not JSON.
async function readManifest(root, folder, problems) {
  const file = `${folder.dir}/${MANIFEST}`
  const text = await readText(join(root, file))
  if (text === undefined) {
    problems.push({ file, rule: 'manifest', message: 'is missing' })
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    const line = Number(/\(line (\d+) column \d+\)/.exec(error.message)?.[1]) || undefined
    problems.push({ file, line, rule: 'manifest', message: `is not valid JSON: ${error.message}` })
    return undefined
  }
}

// Every file below dir as { path, size, content }, with paths relative to the
// root; content is a Buffer for files within the size limit. Links and other
// special files are problems, so nothing is read from outside the folder.
async function listFiles(root, dir, problems) {
  const files = []
  for (const entry of await readEntries(join(root, dir))) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, path, problems)))
      continue
    }
    if (!entry.isFile()) {
      const what = entry.isSymbolicLink() ? 'a symbolic link' : 'not a regular file'
      problems.push({ file: path, rule: 'regular-files', message: `is ${what}; a plugin folder holds only files and folders` })
      continue
    }
    const { size } = await stat(join(root, path))
    files.push({ path, size, content: size <= MAX_FILE_BYTES ? await readFile(join(root, path)) : undefined })
  }
  return files
}

function checkFileSizes(folder, problems) {
  for (const { path, size } of folder.files) {
    if (size > MAX_FILE_BYTES) {
      problems.push({
        file: path,
        rule: 'file-size',
        message: `is ${size} bytes; a file in a plugin folder may be at most 1 MB (${MAX_FILE_BYTES} bytes)`,
      })
    }
  }
}

function checkPlugin(folder, problems) {
  checkCanvasSource(folder, problems)
  if (folder.manifest === undefined) return
  const file = `${folder.dir}/${MANIFEST}`
  for (const { pointer, message } of validateManifest(folder.manifest)) {
    problems.push({ file, rule: 'manifest', message: pointer ? `${pointer} ${message}` : message })
  }
  if (!isObject(folder.manifest)) return
  const { id } = folder.manifest
  if (typeof id === 'string' && id !== folder.name) {
    problems.push({ file, rule: 'id-matches-folder', message: `id "${id}" must equal the folder name "${folder.name}"` })
  }
  if (isRegistered(folder.manifest)) {
    for (const { path } of folder.files) {
      if (path !== file) {
        problems.push({ file: path, rule: 'registered-manifest-only', message: `a registered plugin folder holds only ${MANIFEST}` })
      }
    }
  } else {
    checkHostedFolder(folder, problems)
  }
}

function checkHostedFolder(folder, problems) {
  const readme = folder.files.find(({ path }) => path === `${folder.dir}/README.md`)
  const sections = HOSTED_SECTIONS.map(section => `"${section}"`).join(' and ')
  if (readme === undefined) {
    problems.push({
      file: `${folder.dir}/README.md`,
      rule: 'hosted-readme',
      message: `is missing; a hosted plugin needs README.md with the sections ${sections}`,
    })
  } else if (readme.content !== undefined) {
    const headings = headingsOf(readme.content.toString('utf8'))
    const missing = HOSTED_SECTIONS.filter(section => !headings.has(section.toLowerCase()))
    if (missing.length > 0) {
      const names = missing.map(section => `"${section}"`).join(' and ')
      problems.push({
        file: readme.path,
        rule: 'hosted-readme',
        message: `needs the sections ${sections}; ${names} ${missing.length === 1 ? 'is' : 'are'} missing`,
      })
    }
  }
  if (!folder.files.some(({ path }) => path === `${folder.dir}/LICENSE`)) {
    problems.push({ file: `${folder.dir}/LICENSE`, rule: 'hosted-license', message: 'is missing; a hosted plugin carries its own LICENSE' })
  }
}

// One problem per line of text that matches CANVAS_SOURCE. Binary files and
// files over the size limit are not read.
function checkCanvasSource(folder, problems) {
  for (const { path, content } of folder.files) {
    if (content === undefined || content.subarray(0, 8000).includes(0)) continue
    for (const [index, text] of content.toString('utf8').split(/\r?\n/).entries()) {
      for (const { pattern, describe } of CANVAS_SOURCE) {
        const match = pattern.exec(text)
        if (match === null) continue
        problems.push({
          file: path,
          line: index + 1,
          rule: 'canvas-artifacts-only',
          message: `${describe(match[0])}; plugins use only published interfaces and released Canvas artifacts (RULES.md rule 3)`,
        })
        break
      }
    }
  }
}

// Lower-cased ATX heading texts outside fenced code blocks.
function headingsOf(markdown) {
  const headings = new Set()
  let fence
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1][0]
    if (marker !== undefined && (fence === undefined || marker === fence)) {
      fence = fence === undefined ? marker : undefined
      continue
    }
    const heading = fence === undefined && /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)?.[1]
    if (heading) headings.add(heading.toLowerCase())
  }
  return headings
}

// An archived folder already holds its id, so only plugins/ manifests are reported.
function checkUniqueIds(plugins, archived, problems) {
  const claims = [
    ...plugins
      .filter(folder => typeof folder.manifest?.id === 'string')
      .map(folder => ({ id: folder.manifest.id, file: `${folder.dir}/${MANIFEST}`, archived: false })),
    ...archived.map(folder => ({ id: folder.name, file: folder.dir, archived: true })),
  ]
  for (const [id, sharing] of Map.groupBy(claims, claim => claim.id)) {
    for (const claim of sharing.filter(claim => !claim.archived && sharing.length > 1)) {
      const others = sharing.filter(other => other !== claim).map(other => other.file)
      problems.push({
        file: claim.file,
        rule: 'unique-id',
        message: `id "${id}" is also used by ${others.join(', ')}; ids are first come and unique (RULES.md rule 2)`,
      })
    }
  }
}

// The schema makes the same choice: a manifest with "source" is a registered entry.
const isRegistered = manifest => Object.hasOwn(manifest, 'source')
// Where a user reads about the plugin: its repository, or its folder here.
const sourceOf = manifest => (isRegistered(manifest) ? manifest.source : `${REPOSITORY}/tree/main/plugins/${manifest.id}`)

function renderTable(manifests) {
  const rows = manifests.map(manifest => {
    const { id, name, kind, runsIn, worksWith, description } = manifest
    const interfaces = Object.entries(sortKeys(worksWith)).map(([key, version]) => `${key} ${version}`).join(', ')
    return `| [${cell(name)}](${sourceOf(manifest)}) | \`${id}\` | ${kind} | ${cell(runsIn)} | ${interfaces || '—'} | ${cell(description)} |`
  })
  return [
    TABLE_START,
    '<!-- Generated by `node --run build` from plugins/*/canvas-plugin.json. Edit the manifests, not this table. -->',
    '| Plugin | Id | Kind | Runs in | Works with | What it does |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    TABLE_END,
  ].join('\n')
}

// Manifest text renders as plain text: Markdown and HTML characters are escaped.
const cell = text => text.replace(/[\\`*_[\]<>|~&]/g, '\\$&')

function spliceTable(readme, table) {
  const start = readme.indexOf(TABLE_START)
  const end = start === -1 ? -1 : readme.indexOf(TABLE_END, start)
  if (end === -1) return undefined
  return readme.slice(0, start) + table + readme.slice(end + TABLE_END.length)
}

function indexEntry(manifest) {
  const { id, name, description, kind, runsIn, worksWith, maintainers } = manifest
  const entry = { id, name, description, kind, runsIn, worksWith: sortKeys(worksWith), maintainers }
  if (isRegistered(manifest)) return { ...entry, hosting: 'registered', source: manifest.source, install: manifest.install }
  return { ...entry, hosting: 'hosted', version: manifest.version, source: sourceOf(manifest) }
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function readEntries(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const sortKeys = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => compare(a, b)))
const sortProblems = problems => problems.sort((a, b) => compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0))

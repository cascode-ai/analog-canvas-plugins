// The rules every folder is checked against. A problem is { file, line?, rule, message }.
import { readFile } from 'node:fs/promises'
import { isRegistered, MANIFEST, MAX_FILE_BYTES } from './folders.mjs'
import { createValidator } from './schema.mjs'

const HOSTED_SECTIONS = ['Install', 'Use with Canvas']
const ARTIFACTS_ONLY = 'plugins use only published interfaces and released Canvas artifacts (RULES.md rule 3)'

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

// Folders in plugins/ follow every rule, and so does template/, the hosted
// plugin to copy. Folders in archive/ hold unlisted, unbuilt plugins waiting for
// a maintainer: their names keep their ids, and only the rules for files apply.
export function checkFolders({ plugins, archived, template, strays }) {
  const checked = template ? [...plugins, template] : plugins
  return [
    ...strays.map(path =>
      problem(path, 'plugin-folder', path.includes('/') ? `${path.split('/')[0]}/ holds only plugin folders` : 'must be a folder'),
    ),
    ...[...checked, ...archived].flatMap(fileProblems),
    ...checked.flatMap(pluginProblems),
    ...uniqueIdProblems(plugins, template ? [...archived, template] : archived),
  ]
}

function fileProblems({ files, specialFiles }) {
  return [
    ...specialFiles.map(({ path, symbolicLink }) =>
      problem(path, 'regular-files', `is ${symbolicLink ? 'a symbolic link' : 'not a regular file'}; a plugin folder holds only files and folders`),
    ),
    ...files
      .filter(({ size }) => size > MAX_FILE_BYTES)
      .map(({ path, size }) =>
        problem(path, 'file-size', `is ${size} bytes; a file in a plugin folder may be at most 1 MB (${MAX_FILE_BYTES} bytes)`),
      ),
  ]
}

function pluginProblems(folder) {
  const { manifest, manifestError, manifestPath } = folder
  const problems = canvasSourceProblems(folder)
  if (manifestError) return [...problems, problem(manifestPath, 'manifest', manifestError.message, manifestError.line)]
  for (const { pointer, message } of validateManifest(manifest)) {
    problems.push(problem(manifestPath, 'manifest', pointer ? `${pointer} ${message}` : message))
  }
  if (!isObject(manifest)) return problems
  if (typeof manifest.id === 'string' && manifest.id !== folder.name) {
    problems.push(problem(manifestPath, 'id-matches-folder', `id "${manifest.id}" must equal the folder name "${folder.name}"`))
  }
  return [...problems, ...(isRegistered(manifest) ? registeredProblems(folder) : hostedProblems(folder))]
}

function registeredProblems({ files, manifestPath }) {
  return files
    .filter(({ path }) => path !== manifestPath)
    .map(({ path }) => problem(path, 'registered-manifest-only', `a registered plugin folder holds only ${MANIFEST}`))
}

function hostedProblems({ dir, files }) {
  const problems = []
  const readme = files.find(({ path }) => path === `${dir}/README.md`)
  if (readme === undefined) {
    problems.push(
      problem(`${dir}/README.md`, 'hosted-readme', `is missing; a hosted plugin needs README.md with the sections ${quoted(HOSTED_SECTIONS)}`),
    )
  } else if (readme.content !== undefined) {
    const headings = headingsOf(readme.content.toString('utf8'))
    const missing = HOSTED_SECTIONS.filter(section => !headings.has(section.toLowerCase()))
    if (missing.length > 0) {
      const verb = missing.length === 1 ? 'is' : 'are'
      problems.push(
        problem(readme.path, 'hosted-readme', `needs the sections ${quoted(HOSTED_SECTIONS)}; ${quoted(missing)} ${verb} missing`),
      )
    }
  }
  if (!files.some(({ path }) => path === `${dir}/LICENSE`)) {
    problems.push(problem(`${dir}/LICENSE`, 'hosted-license', 'is missing; a hosted plugin carries its own LICENSE'))
  }
  return problems
}

// Lower-cased ATX heading texts outside fenced code blocks. A fence closes only
// on a line of its own character, at least as long, with no info string.
function headingsOf(markdown) {
  const headings = new Set()
  let fence
  for (const line of markdown.split(/\r?\n/)) {
    const [, marker, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (marker !== undefined && fence === undefined) {
      fence = marker
    } else if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && info.trim() === '') {
      fence = undefined
    } else if (fence === undefined) {
      const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)?.[1]
      if (heading) headings.add(heading.toLowerCase())
    }
  }
  return headings
}

// One problem per line that matches CANVAS_SOURCE. Binary files and files over
// the size limit are not read.
function canvasSourceProblems({ files }) {
  const problems = []
  for (const { path, content } of files) {
    if (content === undefined || content.subarray(0, 8000).includes(0)) continue
    for (const [index, text] of content.toString('utf8').split(/\r?\n/).entries()) {
      for (const { pattern, describe } of CANVAS_SOURCE) {
        const match = pattern.exec(text)
        if (match === null) continue
        problems.push(problem(path, 'canvas-artifacts-only', `${describe(match[0])}; ${ARTIFACTS_ONLY}`, index + 1))
        break
      }
    }
  }
  return problems
}

// Folders that already hold their id by name (archive/ folders and template/)
// are never reported; only plugins/ manifests are.
function uniqueIdProblems(plugins, reservedFolders) {
  const claims = [
    ...plugins
      .filter(({ manifest }) => typeof manifest?.id === 'string')
      .map(({ manifest, manifestPath }) => ({ id: manifest.id, file: manifestPath, reserved: false })),
    ...reservedFolders.map(({ name, dir }) => ({ id: name, file: dir, reserved: true })),
  ]
  const problems = []
  for (const [id, sharing] of Map.groupBy(claims, claim => claim.id)) {
    if (sharing.length < 2) continue
    for (const claim of sharing.filter(claim => !claim.reserved)) {
      const others = sharing.filter(other => other !== claim).map(other => other.file)
      problems.push(
        problem(claim.file, 'unique-id', `id "${id}" is also used by ${others.join(', ')}; ids are first come and unique (RULES.md rule 2)`),
      )
    }
  }
  return problems
}

const problem = (file, rule, message, line) => (line === undefined ? { file, rule, message } : { file, line, rule, message })
const quoted = names => names.map(name => `"${name}"`).join(' and ')
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

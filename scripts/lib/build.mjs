// Builds one hosted plugin the way CI does. Its folder is copied alone into an
// empty directory beside the pinned Canvas, its build and test commands run
// there with a minimal environment, and its files are packaged with its
// manifest, README and LICENSE. A reference to another folder or to Canvas
// source finds nothing there, so the build fails.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { sha256, zip } from './archive.mjs'
import { MANIFEST } from './folders.mjs'

// What a build may see of the caller's environment: enough to find the pinned
// runtimes and a temporary directory. Tokens and CI variables stay out.
const PASSED_ENVIRONMENT = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'LANG']
const SHIPPED_WITH_FILES = [MANIFEST, 'README.md', 'LICENSE']
const COMMAND_TIMEOUT_MS = 15 * 60 * 1000

// Returns { problems } or { problems: [], archive: { name, data, sha256 } }.
export async function buildInIsolation(folder, canvas, log) {
  const { manifest, manifestPath } = folder
  const workDir = await mkdtemp(join(tmpdir(), `plugin-${manifest.id}-`))
  try {
    const pluginDir = join(workDir, manifest.id)
    for (const { path, content } of folder.files) await writeFileIn(pluginDir, path.slice(folder.dir.length + 1), content)
    const canvasDir = join(workDir, 'canvas')
    for (const { path, data } of canvas.mcpFiles) await writeFileIn(join(canvasDir, 'mcp'), path, data)
    await writeFileIn(canvasDir, canvas.headless.name, canvas.headless.data)
    const env = {
      ...Object.fromEntries(PASSED_ENVIRONMENT.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
      CANVAS_MCP: join(canvasDir, 'mcp', 'package', 'bin', 'analog-canvas-mcp.mjs'),
      ANALOG_CANVAS_HEADLESS: join(canvasDir, canvas.headless.name),
    }

    for (const step of ['build', 'test']) {
      const command = manifest.build[step]
      if (command === undefined) continue
      const { code, summary } = await run(command, pluginDir, env, log)
      if (code !== 0) {
        const output = summary ? `; its output reports: ${summary}` : ''
        const message = `the ${step} command "${command}" exited with ${code} in an isolated copy of ${folder.dir}/${output}`
        return { problems: [{ file: manifestPath, rule: 'isolated-build', message }] }
      }
    }

    const built = await filesBelow(pluginDir)
    const missing = manifest.build.files.filter(entry => !built.some(path => covers(entry, path)))
    if (missing.length > 0) {
      const message = `the files entries ${missing.map(entry => `"${entry}"`).join(', ')} match nothing after the build`
      return { problems: [{ file: manifestPath, rule: 'package', message }] }
    }
    const shipped = built.filter(path => SHIPPED_WITH_FILES.includes(path) || manifest.build.files.some(entry => covers(entry, path)))
    const entries = []
    for (const path of shipped.sort()) entries.push({ name: `${manifest.id}/${path}`, data: await readFile(join(pluginDir, path)) })
    const data = zip(entries)
    return { problems: [], archive: { name: `${manifest.id}-${manifest.version}.zip`, data, sha256: sha256(data) } }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

// A files entry names a file or a folder, with or without a trailing slash.
function covers(entry, path) {
  const prefix = entry.replace(/\/+$/, '')
  return path === prefix || path.startsWith(`${prefix}/`)
}

function run(command, cwd, env, log) {
  log(`$ ${command}`)
  return new Promise(done => {
    const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: COMMAND_TIMEOUT_MS })
    let tail = ''
    const keep = chunk => {
      process.stdout.write(chunk)
      tail = (tail + chunk.toString('utf8')).slice(-2000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', error => done({ code: error.code ?? 1, summary: error.message }))
    child.on('close', (code, signal) => {
      // The last line that reads like an error, else the last line: Node ends a crash with its version.
      const lines = tail.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      const error = lines.findLast(line => /error|exception|fail/i.test(line) && !line.startsWith('at '))
      done({ code: code ?? signal, summary: error ?? lines.at(-1) })
    })
  })
}

async function writeFileIn(dir, path, data) {
  const target = join(dir, ...path.split('/'))
  if (relative(dir, target).startsWith('..')) throw new Error(`refusing to write ${path} outside ${dir}`)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, data)
}

// Paths of all files below dir, relative to it, with forward slashes.
async function filesBelow(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries.filter(entry => entry.isFile()).map(entry => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
}

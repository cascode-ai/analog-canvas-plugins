// Builds one hosted plugin the way CI does. Its folder is copied alone into an
// empty directory beside the pinned Canvas, its build and test commands run
// there with a minimal environment, and its files are packaged with its
// manifest, README and LICENSE. A relative reference to another folder or to
// Canvas source finds nothing there, so the build fails. This isolates by
// copying, not by sandboxing: the commands still run as the CI user.
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { sha256, zip } from './archive.mjs'
import { MANIFEST } from './folders.mjs'
import { archiveName } from './versions.mjs'

// What a build may see of the caller's environment: enough to find the pinned
// runtimes and a temporary directory. Tokens and CI variables stay out.
const PASSED_ENVIRONMENT = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'LANG']
const SHIPPED_WITH_FILES = [MANIFEST, 'README.md', 'LICENSE']
const COMMAND_TIMEOUT_MS = 15 * 60 * 1000
const POSIX = process.platform !== 'win32'

// Builds each folder in turn against the same Canvas; a failing build does
// not stop the others. Returns [{ folder, problems, archive? }] in the order given.
export async function buildEach(folders, canvas, log) {
  const results = []
  for (const folder of folders) {
    log(`Building ${folder.dir} in isolation against Canvas MCP ${canvas.version}.`)
    const result = await buildInIsolation(folder, canvas, log)
    if (result.problems.length === 0) log(`Built ${folder.dir} in isolation.`)
    results.push({ folder, ...result })
  }
  return results
}

// Returns { problems } or { problems: [], archive: { name, data, sha256 } }.
export async function buildInIsolation(folder, canvas, log) {
  const { manifest, manifestPath } = folder
  const workDir = await mkdtemp(join(tmpdir(), `plugin-${manifest.id}-`))
  try {
    const pluginDir = join(workDir, manifest.id)
    for (const { path, content, executable } of folder.files) {
      await writeFileIn(pluginDir, path.slice(folder.dir.length + 1), content, executable)
    }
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
    const missing = manifest.build.files.filter(entry => !built.some(({ path }) => covers(entry, path)))
    if (missing.length > 0) {
      const message = `the files entries ${missing.map(entry => `"${entry}"`).join(', ')} match nothing after the build`
      return { problems: [{ file: manifestPath, rule: 'package', message }] }
    }
    const shipped = built.filter(({ path }) => SHIPPED_WITH_FILES.includes(path) || manifest.build.files.some(entry => covers(entry, path)))
    const entries = []
    for (const { path, executable } of shipped.sort((a, b) => (a.path < b.path ? -1 : 1))) {
      entries.push({ name: `${manifest.id}/${path}`, data: await readFile(join(pluginDir, path)), executable })
    }
    const data = zip(entries)
    return { problems: [], archive: { name: archiveName(manifest.id, manifest.version), data, sha256: sha256(data) } }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

// A files entry names a file or a folder, with or without a trailing slash.
function covers(entry, path) {
  const prefix = entry.replace(/\/+$/, '')
  return path === prefix || path.startsWith(`${prefix}/`)
}

// Runs command in a shell of its own process group. When the shell exits or
// the time runs out, the whole group is killed, so nothing the command started
// outlives it.
function run(command, cwd, env, log) {
  log(`$ ${command}`)
  return new Promise(done => {
    const child = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: POSIX })
    const killGroup = () => {
      try {
        if (POSIX) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        // The group has already gone.
      }
    }
    const timer = setTimeout(killGroup, COMMAND_TIMEOUT_MS)
    let tail = ''
    const capture = chunk => {
      process.stdout.write(chunk)
      tail = (tail + chunk.toString('utf8')).slice(-2000)
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('exit', killGroup)
    child.on('error', error => {
      clearTimeout(timer)
      done({ code: error.code ?? 1, summary: error.message })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      // The last line that reads like an error, else the last line: Node ends a crash with its version.
      const lines = tail.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      const error = lines.findLast(line => /error|exception|fail/i.test(line) && !line.startsWith('at '))
      done({ code: code ?? signal, summary: error ?? lines.at(-1) })
    })
  })
}

async function writeFileIn(dir, path, data, executable = false) {
  const target = join(dir, ...path.split('/'))
  if (relative(dir, target).startsWith('..')) throw new Error(`refusing to write ${path} outside ${dir}`)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, data, { mode: executable ? 0o755 : 0o644 })
}

// Every file below dir as { path, executable }, with paths relative to it and forward slashes.
async function filesBelow(dir) {
  const files = []
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = join(entry.parentPath, entry.name)
    files.push({ path: relative(dir, full).split(sep).join('/'), executable: ((await stat(full)).mode & 0o111) !== 0 })
  }
  return files
}

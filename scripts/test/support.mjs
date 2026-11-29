// What the registry tests share: fixture copies, the command run as a process
// against a fake GitHub, and git commits in a fixture.
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const command = fileURLToPath(new URL('../registry.mjs', import.meta.url))
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))

export async function copyFixture(t, name) {
  const root = await mkdtemp(join(tmpdir(), `registry-${name}-`))
  t.after(() => rm(root, { recursive: true, force: true }))
  await cp(join(fixtures, name), root, { recursive: true })
  return root
}

// The fake GitHub lives next to the fixture: { releases: [{ tag, prerelease, assets: [{ name, sha256 }] }] },
// with the other keys that scripts/lib/github.mjs describes.
export const githubFake = root => join(root, 'github-fake.json')

export async function registry(root, args = [], env = {}) {
  if (!existsSync(githubFake(root))) await writeFile(githubFake(root), '{ "releases": [] }\n')
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [command, '--root', root, ...args],
      { env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '', REGISTRY_GITHUB_FAKE: githubFake(root), ...env } },
      (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stdout: unixLines(stdout), stderr: unixLines(stderr) }),
    )
  })
}

const unixLines = text => text.replaceAll('\r\n', '\n')
export const readIndex = async root => JSON.parse(await readFile(join(root, '_site/index.json'), 'utf8'))

// Commits the fixture's whole tree and returns the commit.
export function commit(root, message) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  if (!existsSync(join(root, '.git'))) {
    git('init', '-q')
    git('config', 'user.email', 'fixture@example.com')
    git('config', 'user.name', 'Fixture')
    git('config', 'core.autocrlf', 'false')
  }
  git('add', '-A')
  git('commit', '-q', '-m', message)
  return git('rev-parse', 'HEAD')
}

// Adds a hosted plugin with the given files ({ path: text }), by default as plugins/<id>/.
export async function addHostedPlugin(root, id, files, build, dir = join(root, 'plugins', id)) {
  const manifest = {
    id,
    name: `Fixture ${id}`,
    description: 'A hosted fixture plugin.',
    kind: 'tool',
    runsIn: 'Linux command line',
    worksWith: {},
    maintainers: ['octocat'],
    version: '0.1.0',
    build: { runtime: 'node', files: Object.keys(files), ...build },
  }
  const all = {
    'canvas-plugin.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'README.md': `# ${id}\n\n## Install\n\nUnzip it.\n\n## Use with Canvas\n\nRun it.\n`,
    LICENSE: 'MIT License\n',
    ...files,
  }
  for (const [path, text] of Object.entries(all)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
  return dir
}

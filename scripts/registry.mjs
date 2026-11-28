#!/usr/bin/env node
// The registry's one command; every workflow runs it. It checks every plugin
// folder against the rules, builds and packages each hosted plugin in
// isolation against the pinned Canvas, regenerates the README plugin table and
// builds _site/index.json, the index that each merge publishes on GitHub Pages.
//
//   node scripts/registry.mjs            rewrite the README table and the index
//   node scripts/registry.mjs --check    report a stale README table instead (CI)
//   --base <commit>    build only what changed since that commit, check that
//                      versions only increase, and plan releases in dist/
//   node scripts/registry.mjs --release  create the planned Releases and rebuild
//                                        the index from GitHub (CI, after a merge)
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { INDEX_PATH, README, runRegistry, runRelease } from './lib/registry.mjs'
import { DIST, writeDist } from './lib/release.mjs'

const USAGE = 'Usage: node scripts/registry.mjs [--check] [--base <commit>] [--root <dir>]\n       node scripts/registry.mjs --release [--root <dir>]'
let options
try {
  ;({ values: options } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      base: { type: 'string' },
      release: { type: 'boolean', default: false },
      root: { type: 'string' },
    },
  }))
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}
const root = resolve(options.root ?? fileURLToPath(new URL('..', import.meta.url)))

let result
try {
  result = options.release ? await runRelease(root) : await runRegistry(root, { check: options.check, base: options.base })
} catch (error) {
  // A base commit that is not there, GitHub unreachable, a release refused: not a problem in a plugin folder.
  console.error(`registry: ${error.message}`)
  process.exit(1)
}

if (result.problems.length > 0) {
  for (const { file, line, rule, message } of result.problems) {
    console.error(`${file}${line ? `:${line}` : ''}: ${rule}: ${message}`)
    // Inside GitHub Actions the same problem also annotates the file in the pull request.
    if (process.env.GITHUB_ACTIONS === 'true') {
      const where = [`file=${escapeProperty(file)}`, line && `line=${line}`, `title=${escapeProperty(rule)}`]
      console.log(`::error ${where.filter(Boolean).join(',')}::${escapeData(message)}`)
    }
  }
  const count = result.problems.length
  console.error(`${count} ${count === 1 ? 'problem' : 'problems'}; nothing was written.`)
  process.exitCode = 1
} else {
  await mkdir(dirname(join(root, INDEX_PATH)), { recursive: true })
  await writeFile(join(root, INDEX_PATH), `${JSON.stringify(result.index, null, 2)}\n`)
  if (options.release) {
    console.log(`Wrote ${INDEX_PATH} from this repository's releases.`)
  } else {
    if (result.readme !== undefined) await writeFile(join(root, README), result.readme)
    await writeDist(root, result.archives, result.plan)
    const table = result.readme !== undefined ? 'updated the README table' : 'the README table is current'
    const packaged = result.archives.length > 0 ? `; packaged ${result.archives.length} in ${DIST}/` : ''
    console.log(`Checked ${result.listed} listed and ${result.archived} archived plugin folders; ${table}; wrote ${INDEX_PATH}${packaged}.`)
  }
}

function escapeData(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

function escapeProperty(text) {
  return escapeData(text).replaceAll(':', '%3A').replaceAll(',', '%2C')
}

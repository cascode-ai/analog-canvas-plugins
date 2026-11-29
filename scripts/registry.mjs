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
//   node scripts/registry.mjs --weekly   build and test every hosted plugin against
//                                        the newest Canvas MCP release into
//                                        dist/weekly.json (weekly CI, no token)
//   node scripts/registry.mjs --report   from dist/weekly.json: health issues, the
//                                        upgrade pull request and the index with
//                                        each plugin's status (weekly CI, after --weekly)
//   node scripts/registry.mjs --snapshot <file>
//                                        save, with GITHUB_TOKEN, what --check and
//                                        --weekly read from GitHub; with
//                                        REGISTRY_GITHUB_SNAPSHOT=<file> they read
//                                        it instead (CI, before them)
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { openGitHub, saveSnapshot } from './lib/github.mjs'
import { INDEX_PATH, README, runRegistry, runRelease } from './lib/registry.mjs'
import { DIST, writeDist } from './lib/release.mjs'
import { runReport, runWeekly, WEEKLY, writeWeekly } from './lib/weekly.mjs'

const USAGE =
  'Usage: node scripts/registry.mjs [--check] [--base <commit>] [--root <dir>]\n' +
  '       node scripts/registry.mjs --release [--root <dir>]\n' +
  '       node scripts/registry.mjs --weekly | --report [--root <dir>]\n' +
  '       node scripts/registry.mjs --snapshot <file>'
let options
try {
  ;({ values: options } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      base: { type: 'string' },
      release: { type: 'boolean', default: false },
      weekly: { type: 'boolean', default: false },
      report: { type: 'boolean', default: false },
      snapshot: { type: 'string' },
      root: { type: 'string' },
    },
  }))
  const runs = [options.release, options.weekly, options.report, options.snapshot !== undefined].filter(Boolean).length
  if (runs > 1) throw new Error('--release, --weekly, --report and --snapshot are separate runs')
} catch (error) {
  console.error(`${error.message}\n${USAGE}`)
  process.exit(2)
}

if (options.snapshot !== undefined) {
  const path = resolve(options.snapshot)
  try {
    // From GitHub itself, never from an earlier snapshot.
    const { releases, issues, canvasReleases } = await saveSnapshot(openGitHub({ ...process.env, REGISTRY_GITHUB_SNAPSHOT: '' }), path)
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`
    console.log(
      `Saved ${count(releases.length, 'release', 'releases')}, ${count(issues.length, 'open issue', 'open issues')} and ` +
        `${count(canvasReleases.length, 'Canvas release', 'Canvas releases')} from GitHub in ${path}.`,
    )
  } catch (error) {
    console.error(`registry: could not save a GitHub snapshot: ${error.message}`)
    process.exitCode = 1
  }
  process.exit()
}
const root = resolve(options.root ?? fileURLToPath(new URL('..', import.meta.url)))

let result
try {
  if (options.release) result = await runRelease(root)
  else if (options.weekly) result = await runWeekly(root)
  else if (options.report) result = await runReport(root)
  else result = await runRegistry(root, { check: options.check, base: options.base })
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
} else if (options.weekly) {
  await writeWeekly(root, result.weekly)
  const failing = result.weekly.results.filter(({ passed }) => !passed).map(({ id }) => id)
  const tested = result.weekly.results.length
  const outcome = failing.length > 0 ? `${failing.join(', ')} ${failing.length === 1 ? 'fails' : 'fail'}` : 'none fails'
  console.log(`Tested ${tested} hosted ${tested === 1 ? 'plugin' : 'plugins'} against Canvas MCP ${result.weekly.canvas.version}: ${outcome}; wrote ${WEEKLY}.`)
} else {
  await mkdir(dirname(join(root, INDEX_PATH)), { recursive: true })
  await writeFile(join(root, INDEX_PATH), `${JSON.stringify(result.index, null, 2)}\n`)
  if (options.release) {
    console.log(`Wrote ${INDEX_PATH} from this repository's releases.`)
  } else if (options.report) {
    console.log(result.report)
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, result.report)
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const { title, message } of result.warnings) console.log(`::warning title=${escapeProperty(title)}::${escapeData(message)}`)
    }
    console.log(`Wrote ${INDEX_PATH} with each plugin's status.`)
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

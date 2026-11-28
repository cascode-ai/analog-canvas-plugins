#!/usr/bin/env node
// The registry's one command; every workflow runs it. It checks every plugin
// folder against the rules, regenerates the README plugin table and builds
// _site/index.json, the index that each merge publishes on GitHub Pages.
//
//   node scripts/registry.mjs            rewrite the README table and the index
//   node scripts/registry.mjs --check    report a stale README table instead (CI)
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { INDEX_PATH, README, runRegistry } from './lib/registry.mjs'

let options
try {
  ;({ values: options } = parseArgs({ options: { check: { type: 'boolean', default: false }, root: { type: 'string' } } }))
} catch (error) {
  console.error(`${error.message}\nUsage: node scripts/registry.mjs [--check] [--root <dir>]`)
  process.exit(2)
}
const root = resolve(options.root ?? fileURLToPath(new URL('..', import.meta.url)))
const result = await runRegistry(root, { check: options.check })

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
  if (result.readme !== undefined) await writeFile(join(root, README), result.readme)
  await mkdir(dirname(join(root, INDEX_PATH)), { recursive: true })
  await writeFile(join(root, INDEX_PATH), `${JSON.stringify(result.index, null, 2)}\n`)
  const table = result.readme !== undefined ? 'updated the README table' : 'the README table is current'
  console.log(`Checked ${result.listed} listed and ${result.archived} archived plugin folders; ${table}; wrote ${INDEX_PATH}.`)
}

function escapeData(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

function escapeProperty(text) {
  return escapeData(text).replaceAll(':', '%3A').replaceAll(',', '%2C')
}

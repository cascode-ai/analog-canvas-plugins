// The pipeline behind the one command: load every folder, check it against the
// rules, then derive the README plugin table and the index from the same
// manifests. Nothing is derived while any problem remains.
import { join } from 'node:path'
import { loadFolders, readText } from './folders.mjs'
import { buildIndex, TABLE_END, TABLE_START, withPluginTable } from './outputs.mjs'
import { checkFolders } from './rules.mjs'

export const README = 'README.md'
export const INDEX_PATH = '_site/index.json'

// Returns { problems } sorted by file and line. When there are none it also
// returns what to write: readme (only when it changes), index, and the listed
// and archived folder counts. With check, a README table that would change is
// a problem instead.
export async function runRegistry(root, { check = false } = {}) {
  const folders = await loadFolders(root)
  const problems = checkFolders(folders).sort(byFileAndLine)
  if (problems.length > 0) return { problems }

  const manifests = folders.plugins.map(folder => folder.manifest)
  const readme = (await readText(join(root, README)))?.replaceAll('\r\n', '\n')
  const updated = readme === undefined ? undefined : withPluginTable(readme, manifests)
  const readmeProblem = describeReadmeProblem(readme, updated, check)
  if (readmeProblem !== undefined) return { problems: [{ file: README, rule: 'readme-table', message: readmeProblem }] }
  return {
    problems,
    readme: updated === readme ? undefined : updated,
    index: buildIndex(manifests),
    listed: folders.plugins.length,
    archived: folders.archived.length,
  }
}

function describeReadmeProblem(readme, updated, check) {
  if (readme === undefined) return 'is missing'
  if (updated === undefined) return `needs the markers ${TABLE_START} and ${TABLE_END}`
  if (check && updated !== readme) return 'the plugin table is out of date; run `node --run build` and commit README.md'
  return undefined
}

function byFileAndLine(a, b) {
  return (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0)
}

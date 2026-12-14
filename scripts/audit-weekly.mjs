// Offline audit of the latest scheduled run. A manual recovery cannot fill a
// missing schedule, and a successful workflow can contain failed plugin rows.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPOSITORY } from './lib/github.mjs'
import { isRegistered, loadFolders } from './lib/folders.mjs'

export function auditWeekly(runs, hosted, now, readArtifact) {
  if (!Number.isFinite(now)) throw new Error('Provide a valid audit timestamp')
  // Match .github/workflows/weekly.yml (Monday 06:17 UTC).
  const due = new Date(now)
  due.setUTCDate(due.getUTCDate() - (due.getUTCDay() + 6) % 7)
  due.setUTCHours(6, 17, 0, 0)
  if (due.getTime() > now) due.setUTCDate(due.getUTCDate() - 7)
  const scheduled = runs.filter(r => r.event === 'schedule' && Date.parse(r.created_at) <= now)
  const run = scheduled.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]
  const fresh = !!run && Date.parse(run.created_at) >= due.getTime()
  const summary = { due: due.toISOString(), fresh, run: run?.id, created: run?.created_at, workflow: run?.conclusion }
  if (!run) return { ...summary, ok: false, evidence: 'no scheduled run in history' }
  if (!Number.isSafeInteger(run.id)) throw new Error('Invalid run id')
  const artifact = readArtifact(run.id)
  if (!artifact) return { ...summary, ok: false, evidence: 'missing weekly.json' }
  const { canvas, results } = artifact
  if (!Array.isArray(results) || results.some(row => typeof row?.id !== 'string'))
    return { ...summary, ok: false, evidence: 'invalid plugin results' }
  const validLock = typeof canvas?.version === 'string' && /^\d+\.\d+\.\d+$/.test(canvas.version) &&
    typeof canvas.sha256sums === 'string' && /^[0-9a-f]{64}$/.test(canvas.sha256sums)
  const missing = hosted.filter(id => !results.some(row => row.id === id))
  const complete = missing.length === 0 && results.length === hosted.length && hosted.length > 0
  const ok = validLock && fresh && run.conclusion === 'success' && complete && results.every(row => row.passed === true)
  return { ...summary, ok, complete, missing, canvas, results, ...(validLock ? {} : { evidence: 'invalid Canvas lock' }) }
}

// Save only audit fields. Use a new directory so an old artifact cannot
// stand in for one that expired or failed to download.
export function auditFromGitHub(directory, hosted, gh = args => execFileSync('gh', args, { encoding: 'utf8' })) {
  mkdirSync(directory)
  const history = gh([
    'api', `repos/${REPOSITORY}/actions/workflows/weekly.yml/runs?event=schedule&per_page=10`,
    '--jq', '{runs: [.workflow_runs[] | {id,event,created_at,conclusion,head_sha}]}',
  ])
  const { runs } = JSON.parse(history)
  writeFileSync(join(directory, 'history.json'), history)
  return auditWeekly(runs, hosted, Date.now(), id => {
    gh(['run', 'download', String(id), '-R', REPOSITORY, '-n', 'weekly', '-D', join(directory, String(id))])
    return readArtifact(directory, id)
  })
}

function readArtifact(directory, id) {
  try {
    return JSON.parse(readFileSync(join(directory, String(id), 'weekly.json'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

if (import.meta.main) {
  const [history, directory, asOf] = process.argv.slice(2)
  if (!directory || (history === '--github' && asOf))
    throw new Error('Usage: node scripts/audit-weekly.mjs HISTORY.json ARTIFACT_DIRECTORY [AS_OF_ISO] | --github NEW_DIRECTORY')
  const { plugins } = await loadFolders(process.cwd())
  const hosted = plugins.filter(p => !isRegistered(p.manifest)).map(p => p.name)
  const audit = history === '--github'
    ? auditFromGitHub(directory, hosted)
    : auditWeekly(JSON.parse(readFileSync(history, 'utf8')).runs, hosted,
        asOf ? Date.parse(asOf) : Date.now(), id => readArtifact(directory, id))
  console.log(JSON.stringify(audit, null, 2))
  if (!audit.ok) process.exitCode = 1
}

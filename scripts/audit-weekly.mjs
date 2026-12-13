// Offline audit of the latest scheduled run. A manual recovery cannot fill a
// missing schedule, and a successful workflow can contain failed plugin rows.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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
  const missing = hosted.filter(id => !results.some(row => row.id === id))
  const complete = missing.length === 0 && results.length === hosted.length && hosted.length > 0
  const ok = fresh && run.conclusion === 'success' && complete && results.every(row => row.passed === true)
  return { ...summary, ok, complete, missing, canvas, results }
}

if (import.meta.main) {
  const [history, directory, asOf] = process.argv.slice(2)
  if (!directory) throw new Error('Usage: node scripts/audit-weekly.mjs HISTORY.json ARTIFACT_DIRECTORY [AS_OF_ISO]')
  const { runs } = JSON.parse(readFileSync(history, 'utf8'))
  const { plugins } = await loadFolders(process.cwd())
  const hosted = plugins.filter(p => !isRegistered(p.manifest)).map(p => p.name)
  const audit = auditWeekly(runs, hosted, asOf ? Date.parse(asOf) : Date.now(), id => {
    try {
      return JSON.parse(readFileSync(join(directory, String(id), 'weekly.json'), 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  })
  console.log(JSON.stringify(audit, null, 2))
  if (!audit.ok) process.exitCode = 1
}

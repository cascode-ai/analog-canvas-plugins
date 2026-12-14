import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { auditFromGitHub, auditWeekly } from '../audit-weekly.mjs'

const scheduled = { id: 1, event: 'schedule', conclusion: 'success', created_at: '2026-12-07T06:18:00Z' }
const hosted = ['one', 'two']
const artifact = { canvas: { version: '0.0.2', sha256sums: 'a'.repeat(64) }, results: hosted.map(id => ({ id, passed: true })) }
const now = Date.parse('2026-12-13T12:00:00Z')

test('the scheduled artifact is current until the next Monday at 06:17 UTC', () => {
  const runs = [scheduled]
  const audit = at => auditWeekly(runs, hosted, Date.parse(at), () => artifact)
  assert.equal(audit('2026-12-14T06:16:59Z').ok, true)
  assert.equal(audit('2026-12-14T06:17:00Z').fresh, false)
  assert.equal(audit('2026-12-14T06:17:00Z').ok, false)
})

test('manual recovery does not fill an overdue schedule or replace its artifact', () => {
  const manual = { ...scheduled, id: 2, event: 'workflow_dispatch' }
  const old = { ...scheduled, created_at: '2026-11-30T19:10:00Z' }
  const audit = auditWeekly([manual, old], hosted, now, id => {
    assert.equal(id, old.id)
    return artifact
  })
  assert.equal(audit.fresh, false)
  assert.equal(audit.ok, false)
  assert.equal(auditWeekly([manual], hosted, now, () => artifact).ok, false)
})

test('a successful shell with a failed plugin stays unhealthy until the next passing schedule', () => {
  const failed = { ...artifact, results: [artifact.results[0], { id: 'two', passed: false, message: 'fixture failure' }] }
  const read = id => id === 1 ? failed : artifact
  const audit = auditWeekly([scheduled], hosted, now, read)
  assert.equal(audit.fresh, true)
  assert.equal(audit.ok, false)
  assert.deepEqual(audit.results, failed.results)
  const recovered = { ...scheduled, id: 2, created_at: '2026-12-14T06:18:00Z' }
  assert.equal(auditWeekly([scheduled, recovered], hosted, Date.parse('2026-12-15T00:00:00Z'), read).ok, true)
})

test('missing evidence, incomplete rows and workflow failures never pass', () => {
  const audit = (data, conclusion = 'success') => auditWeekly([{ ...scheduled, conclusion }], hosted, now, () => data)
  assert.equal(audit(undefined).ok, false)
  assert.deepEqual(audit({ results: [artifact.results[0]] }).missing, ['two'])
  assert.equal(audit({ results: [artifact.results[0], artifact.results[0]] }).ok, false)
  assert.equal(audit(artifact, 'failure').ok, false)
})

test('the GitHub audit saves the selected schedule for offline replay and never reuses a directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'weekly-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'evidence')
  const run = { ...scheduled, created_at: new Date().toISOString() }
  const runs = [{ ...run, id: 3, event: 'workflow_dispatch' }, run]
  const calls = []
  const gh = args => {
    calls.push(args)
    if (args[0] === 'api') return JSON.stringify({ runs })
    const target = join(directory, '1')
    assert.deepEqual(args, ['run', 'download', '1', '-R', 'cascode-ai/analog-canvas-plugins', '-n', 'weekly', '-D', target])
    mkdirSync(target)
    writeFileSync(join(target, 'weekly.json'), JSON.stringify(artifact))
  }
  const audit = auditFromGitHub(directory, hosted, gh)
  assert.deepEqual(audit.results, artifact.results)
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'history.json'), 'utf8')), { runs })
  assert.match(calls[0][1], /weekly[.]yml[/]runs[?]event=schedule/)
  assert.throws(() => auditFromGitHub(directory, hosted, gh), { code: 'EEXIST' })
  assert.equal(calls.length, 2)
})

test('require a replayable Canvas lock and well-formed weekly rows', () => {
  const audit = data => auditWeekly([scheduled], hosted, now, () => data)
  for (const canvas of [undefined, {}, { version: '0.0.2' }, { ...artifact.canvas, version: 'latest' },
    { ...artifact.canvas, sha256sums: 'abc' }]) {
    const result = audit({ ...artifact, canvas })
    assert.equal(result.ok, false)
    assert.equal(result.evidence, 'invalid Canvas lock')
    assert.deepEqual(result.results, artifact.results)
  }
  for (const results of [undefined, {}, [null]]) assert.equal(audit({ ...artifact, results }).ok, false)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditWeekly } from '../audit-weekly.mjs'

const scheduled = { id: 1, event: 'schedule', conclusion: 'success', created_at: '2026-12-07T06:18:00Z' }
const hosted = ['one', 'two']
const artifact = { canvas: { version: '0.0.2' }, results: hosted.map(id => ({ id, passed: true })) }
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

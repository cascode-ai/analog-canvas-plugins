import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sha256, zip } from '../lib/archive.mjs'

const command = fileURLToPath(new URL('../preflight.mjs', import.meta.url))
const template = JSON.parse(readFileSync(new URL('../../template/canvas-plugin.json', import.meta.url)))

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'preflight trial-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = {
    'canvas-plugin.json': JSON.stringify({ ...template, id: 'reader', version: '1.0.0' }),
    'README.md': '# Reader',
    'canvas_netlist.py': 'raise Exception("Do not run plugin code")',
    LICENSE: 'Sample notice',
    'data/NOTICE': 'Synthetic data notice',
  }
  const entries = Object.entries(files).map(([path, data]) => ({ name: 'reader/' + path, data: Buffer.from(data) }))
  const members = Object.fromEntries(Object.entries(files).map(([path, data]) => [path, sha256(data)]))
  const licenses = { LICENSE: members.LICENSE, 'data/NOTICE': members['data/NOTICE'] }
  const candidate = {
    plugin: 'reader', version: '1.0.0', zip: 'reader-1.0.0.zip', sourceRevision: 'a'.repeat(40),
    members, memberCount: entries.length, licenses,
  }
  const review = { schemaVersion: 1, policySha256: sha256('current'), notices: licenses, holds: {} }
  function run({ policy = 'current', patch, pin, stale = false, archive = zip(entries) } = {}) {
    candidate.sha256 = sha256(archive)
    const receipt = JSON.stringify(candidate)
    if (!stale) review.candidateSha256 = sha256(receipt)
    const decision = JSON.stringify(review)
    writeFileSync(join(dir, candidate.zip), archive)
    writeFileSync(join(dir, 'candidate.json'), receipt)
    writeFileSync(join(dir, 'review.json'), decision)
    writeFileSync(join(dir, 'policy'), policy)
    const args = [command, candidate.zip, 'candidate.json', 'review.json', pin ?? sha256(decision), 'policy']
    if (patch) {
      writeFileSync(join(dir, 'source.patch'), patch)
      args.push('source.patch')
    }
    const result = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' })
    const output = JSON.parse(result.stdout)
    assert.equal(output.approved, false)
    assert.equal(result.status, { INVALID: 1, HOLD: 2, TECHNICAL_PASS: 0 }[output.status])
    return output
  }
  return { entries, candidate, review, run }
}

test('offline technical pass and hold are separate and neither grants approval', t => {
  const { candidate, review, run } = fixture(t)
  assert.equal(run().status, 'TECHNICAL_PASS')
  review.holds.LICENSE = candidate.members.LICENSE
  assert.deepEqual(run().holds, review.holds)
  assert.equal(run().status, 'HOLD')
  candidate.heldPaths = { LICENSE: { candidate: candidate.members.LICENSE } }
  review.holds = {}
  assert.match(run().error, /Unresolved candidate hold/)
})

test('reject a stale review, policy, source patch or approval claim', t => {
  const { candidate, review, run } = fixture(t)
  assert.match(run({ pin: '0'.repeat(64) }).error, /review.json/)
  assert.match(run({ policy: 'retired' }).error, /policy/)
  candidate.sourceRevision = 'b'.repeat(40)
  assert.match(run({ stale: true }).error, /candidate.json/)
  candidate.sourcePatch = { path: 'source.patch', sha256: sha256('v1') }
  assert.match(run().error, /source patch/)
  assert.match(run({ patch: 'v2' }).error, /source.patch/)
  assert.equal(run({ patch: 'v1' }).status, 'TECHNICAL_PASS')
  review.approved = true
  assert.match(run({ patch: 'v1' }).error, /review format/)
})

test('missing notice fails even if removed from the candidate inventory', t => {
  const { candidate, entries, run } = fixture(t)
  entries.pop()
  delete candidate.members['data/NOTICE']
  candidate.memberCount--
  assert.match(run().error, /notice: data\/NOTICE/)
})

test('reject changed, extra, duplicate and unsafe members even with an updated archive digest', t => {
  const { entries, run } = fixture(t)
  const extra = { name: 'reader/extra', data: Buffer.from('extra') }
  entries.push(extra)
  assert.match(run().error, /Unexpected ZIP members/)
  extra.name = 'reader/../extra'
  assert.match(run().error, /Invalid ZIP path/)
  extra.name = 'reader/license'
  assert.match(run().error, /Duplicate ZIP member/)
  entries.pop()
  entries[1].data = Buffer.from('changed')
  assert.match(run().error, /changed member: README.md/)
})

test('reject version drift between the receipt and the shipped manifest', t => {
  const { candidate, run } = fixture(t)
  candidate.version = '1.0.1'
  candidate.zip = 'reader-1.0.1.zip'
  assert.match(run().error, /manifest or identity/)
})

test('reject a corrupt ZIP and a self-approved candidate', t => {
  const { candidate, run } = fixture(t)
  assert.match(run({ archive: Buffer.from('invalid') }).error, /Cannot read ZIP/)
  candidate.approved = true
  assert.match(run().error, /candidate approval/)
})

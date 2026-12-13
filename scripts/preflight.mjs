// Offline only. Trust starts with the review digest supplied independently
// by the operator. No candidate code, build command or release API runs here.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sha256 } from './lib/archive.mjs'
import { createValidator } from './lib/schema.mjs'
import { archiveName } from './lib/versions.mjs'

const validate = createValidator(JSON.parse(readFileSync(new URL('../schema/canvas-plugin.schema.json', import.meta.url))))
const usage = 'Usage: node scripts/preflight.mjs ZIP CANDIDATE.json REVIEW.json REVIEW_SHA256 POLICY [PATCH]'

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function verified(path, digest) {
  const bytes = readFileSync(path)
  check(sha256(bytes) === digest, 'Digest mismatch for ' + basename(path))
  return bytes
}

// Use the standard library to read the same bytes just hashed. Never extract
// entries to disk. Return a list so duplicate paths survive until validation.
function inspectZip(bytes, prefix) {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const reader = `
import hashlib, io, json, stat, sys, zipfile
rows = []
metadata = {}
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    for entry in archive.infolist():
        name = entry.filename
        if entry.orig_filename != name or entry.is_dir() or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG):
            raise ValueError("Expected a regular file: " + name)
        with archive.open(entry) as stream:
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(65536), b""):
                digest.update(chunk)
        rows.append([name, digest.hexdigest(), entry.file_size])
        if name in (sys.argv[1] + "canvas-plugin.json", sys.argv[1] + "package.json"):
            metadata[name] = json.loads(archive.read(entry))
print(json.dumps([rows, metadata]))
`
  try {
    return JSON.parse(execFileSync(python, ['-I', '-S', '-c', reader, prefix], {
      input: bytes, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    }))
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Missing Python runtime: ' + python)
    throw new Error('Cannot read ZIP or its metadata')
  }
}

function record(input, label) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Expected a map for ' + label)
  return Object.entries(input)
}

function preflight(args) {
  check(args.length === 5 || args.length === 6, usage)
  const [zip, candidate, review, digest, policy, patch] = args
  const r = JSON.parse(verified(review, digest))
  check(r.schemaVersion === 1 && Object.keys(r).every(k =>
    ['schemaVersion', 'candidateSha256', 'policySha256', 'notices', 'holds'].includes(k)), 'Unexpected review format')
  verified(policy, r.policySha256)
  const c = JSON.parse(verified(candidate, r.candidateSha256))
  check(!('approved' in c), 'Unexpected candidate approval')
  check(typeof c.sourceRevision === 'string' && /^[a-f0-9]{40}$/.test(c.sourceRevision), 'Invalid source revision')
  check(!('download' in c) && c.zip === basename(zip) && c.zip === archiveName(c.plugin, c.version), 'Expected local archive name')
  if (c.sourcePatch !== undefined) {
    check(patch && basename(patch) === c.sourcePatch.path, 'Missing or incorrect source patch')
    verified(patch, c.sourcePatch.sha256)
  } else check(!patch, 'Unrecorded patch')

  const prefix = c.plugin + '/'
  const [rows, metadata] = inspectZip(verified(zip, c.sha256), prefix)
  const files = new Map()
  const seen = new Set()
  for (const [name, hash, size] of rows) {
    const path = name.slice(prefix.length)
    check(name.startsWith(prefix) && !/[\\:]/.test(path) &&
      path.split('/').every(part => part && part !== '.' && part !== '..'), 'Invalid ZIP path: ' + name)
    check(!seen.has(path.toLowerCase()), 'Duplicate ZIP member: ' + path)
    seen.add(path.toLowerCase())
    files.set(path, { hash, size })
  }
  for (const [path, hash] of record(c.members, 'members')) {
    check(files.has(path) && files.get(path).hash === hash, 'Missing or changed member: ' + path)
  }
  check(files.size === c.memberCount && files.size === Object.keys(c.members).length, 'Unexpected ZIP members')
  const manifest = metadata[prefix + 'canvas-plugin.json']
  check(!validate(manifest).length && manifest.id === c.plugin && manifest.version === c.version, 'Invalid hosted manifest or identity')
  const pkg = metadata[prefix + 'package.json']
  if (pkg !== undefined) check(pkg?.version === c.version, 'Package version mismatch')

  for (const [path, hash] of record(r.notices, 'notices')) {
    check(files.get(path)?.size > 0 && files.get(path).hash === hash, 'Missing or changed notice: ' + path)
  }
  check(Object.hasOwn(r.notices, 'LICENSE') && isDeepStrictEqual(c.licenses, r.notices), 'Notice inventory mismatch')
  const holds = new Map(record(r.holds, 'holds'))
  for (const [path, hash] of holds) {
    check(files.has(path) && files.get(path).hash === hash, 'Stale hold: ' + path)
  }
  for (const [path, entry] of record(c.heldPaths ?? {}, 'heldPaths')) {
    check(holds.has(path) && holds.get(path) === entry.candidate, 'Unresolved candidate hold: ' + path)
  }
  return {
    status: holds.size ? 'HOLD' : 'TECHNICAL_PASS', plugin: c.plugin, version: c.version, sha256: c.sha256,
    sourceRevision: c.sourceRevision, members: files.size, reviewSha256: digest, holds: r.holds,
  }
}

try {
  const result = preflight(process.argv.slice(2))
  console.log(JSON.stringify({ ...result, approved: false }, null, 2))
  if (result.status === 'HOLD') process.exitCode = 2
} catch (error) {
  console.log(JSON.stringify({ status: 'INVALID', approved: false, error: error.message }))
  process.exitCode = 1
}

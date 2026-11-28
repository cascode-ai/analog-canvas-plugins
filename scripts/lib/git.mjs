// The base that a pull request or a push is compared with, as a git commit
// had it. Files are compared by git blob id, so untracked files count too.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

export const blobId = content => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex')

export function headCommit(root) {
  return git(root, 'rev-parse', 'HEAD').trim()
}

// undefined without a base, or for the all-zero commit of a branch's first push.
export function readBase(root, ref) {
  if (ref === undefined || /^0+$/.test(ref)) return undefined
  let tree
  try {
    tree = git(root, 'ls-tree', '-r', '-z', '--full-tree', ref)
  } catch (error) {
    throw new Error(`could not read the base commit ${ref}: ${error.stderr?.trim() || error.message}`)
  }
  const blobs = new Map(
    tree
      .split('\0')
      .filter(Boolean)
      .map(entry => {
        const [meta, path] = entry.split('\t')
        return [path, meta.split(' ')[2]]
      }),
  )
  return {
    blobOf: path => blobs.get(path),
    // Whether the folder's files differ from the base: added, removed or edited.
    changed(folder) {
      const before = [...blobs.keys()].filter(path => path.startsWith(`${folder.dir}/`))
      return before.length !== folder.files.length || folder.files.some(({ path, content }) => blobs.get(path) !== blobId(content))
    },
    // The manifest at that path in the base, or undefined when there was none.
    manifestAt(path) {
      const blob = blobs.get(path)
      if (blob === undefined) return undefined
      try {
        return JSON.parse(git(root, 'cat-file', 'blob', blob))
      } catch {
        return undefined
      }
    },
  }
}

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
}

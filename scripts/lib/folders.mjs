// Reads plugins/ and archive/ as they are on disk. Judging what was read is the
// job of rules.mjs.
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const MANIFEST = 'canvas-plugin.json'
export const MAX_FILE_BYTES = 1024 * 1024

// The schema makes the same choice: a manifest with "source" is a registered entry.
export const isRegistered = manifest => Object.hasOwn(manifest, 'source')

// Returns { plugins, archived, template, strays }. A folder is
//   { name, dir, manifestPath, files: [{ path, size, content?, executable }], specialFiles: [{ path, symbolicLink }] }
// where content is a Buffer for files within MAX_FILE_BYTES; the folders of
// plugins/ and template/ (the hosted plugin to copy, or undefined) also carry
// manifest, or manifestError: { message, line? }. Strays are the entries of
// plugins/ and archive/ that are not folders, or any of the three when it is a
// file. Paths are relative to root, with forward slashes.
export async function loadFolders(root) {
  const strays = []
  const plugins = await loadArea(root, 'plugins', strays)
  const archived = await loadArea(root, 'archive', strays)
  const template = await loadTemplate(root, strays)
  for (const folder of template ? [...plugins, template] : plugins) {
    Object.assign(folder, await readManifest(root, folder.manifestPath))
  }
  return { plugins, archived, template, strays }
}

export async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function loadArea(root, area, strays) {
  let entries
  try {
    entries = await readEntries(join(root, area))
  } catch (error) {
    if (error.code !== 'ENOTDIR') throw error
    strays.push(area)
    return []
  }
  const folders = []
  for (const entry of entries) {
    const dir = `${area}/${entry.name}`
    if (entry.isDirectory()) folders.push(await loadFolder(root, dir, entry.name))
    else strays.push(dir)
  }
  return folders
}

async function loadTemplate(root, strays) {
  const found = await stat(join(root, 'template')).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (found === undefined) return undefined
  if (!found.isDirectory()) {
    strays.push('template')
    return undefined
  }
  return loadFolder(root, 'template', 'template')
}

async function loadFolder(root, dir, name) {
  const folder = { name, dir, manifestPath: `${dir}/${MANIFEST}`, files: [], specialFiles: [] }
  await listFiles(root, dir, folder)
  return folder
}

// Adds every file below dir to folder.files, and links and other special files
// to folder.specialFiles without following them.
async function listFiles(root, dir, folder) {
  for (const entry of await readEntries(join(root, dir))) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      await listFiles(root, path, folder)
    } else if (entry.isFile()) {
      const { size, mode } = await stat(join(root, path))
      const content = size <= MAX_FILE_BYTES ? await readFile(join(root, path)) : undefined
      folder.files.push({ path, size, content, executable: (mode & 0o111) !== 0 })
    } else {
      folder.specialFiles.push({ path, symbolicLink: entry.isSymbolicLink() })
    }
  }
}

async function readManifest(root, path) {
  const text = await readText(join(root, path))
  if (text === undefined) return { manifestError: { message: 'is missing' } }
  try {
    return { manifest: JSON.parse(text) }
  } catch (error) {
    const line = Number(/\(line (\d+) column \d+\)/.exec(error.message)?.[1]) || undefined
    return { manifestError: { message: `is not valid JSON: ${error.message}`, line } }
  }
}

// Entries sorted by name, so output is the same on every system; none for a missing dir.
async function readEntries(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

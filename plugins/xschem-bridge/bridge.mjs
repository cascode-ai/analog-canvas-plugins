import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {stage, readback, save, json} from './canvas.mjs'
import {parse, structural, compare} from './spice.mjs'
import {drawing, place, route} from './drawing.mjs'
import {emit} from './export.mjs'

// Only carry an explicitly requested, trusted source Testbench. Never execute it.
function rebind(folders, from, to) {
  const copy = structuredClone(folders)
  assert.equal(copy.length, 1, 'Expected one source Testbench')
  const [{input}] = copy
  assert(input.kind === 'source' && input.circuitBindings.length === 1)
  const [binding] = input.circuitBindings
  assert(binding.documentId === from && binding.emission === 'subcircuit', 'Expected one top binding')
  binding.documentId = to
  return copy
}

async function convert(args, work) {
  const [mode, file, ...rest] = args
  const usage = 'Use import TOP.sch NATIVE.spice [BENCH.json] NEW_DIR | export PROJECT [--bench] NEW_DIR | compare A B'
  assert(file && rest.length, usage)
  const input = resolve(file)
  const output = resolve(rest.at(-1))
  const read = path => readFileSync(path,'utf8')
  if (mode === 'compare') {
    assert.equal(rest.length,1)
    compare(read(input),read(output))
    return
  }
  let project, geometry, native
  const importing = mode === 'import'
  if (importing) {
    assert(rest.length === 2 || rest.length === 3)
    native = read(rest[0])
    const cells = parse(native)
    const top = basename(input,'.sch')
    assert(input.endsWith('.sch') && cells.has(top), 'Missing top .sch or .subckt')
    const drawings = new Map([...cells].map(([id,cell]) => [id,drawing(dirname(input),cell)]))
    project = await stage(join(work,'stage'),top,structural(cells))
    if (rest.length === 3) project.simulationFolders = rebind(json(rest[1]),top,project.topDocumentId)
    for (const d of project.documents) place(d,drawings.get(d.netlist.name))
    const placed = await readback(join(work,'placed'),project,false)
    compare(native,placed.spice)
    geometry = project.documents.map((d,i) => route(d,placed.circuits[i],drawings.get(d.netlist.name)))
  } else {
    assert(mode === 'export' && (rest.length === 1 || (rest.length === 2 && rest[0] === '--bench')),
      usage)
    project = json(input)
    for (const doc of project.documents) {
      assert(!doc.connections?.unrouted?.length, 'Route all connections before export')
      assert(!doc.netlist.formalParameters?.length, 'Cell parameters unsupported')
    }
    assert(!project.simulationFolders?.length || rest[0] === '--bench', 'Review Testbench privacy and pass --bench')
  }
  const result = await readback(join(work,'final'),project)
  if (native) compare(native,result.spice)
  mkdirSync(output)
  if (importing) save(join(output,'project.icproj.json'),project)
  else {
    geometry = emit(output,result)
    if (rest[0] === '--bench') {
      const top = project.documents.find(d => d.id === project.topDocumentId).netlist.name
      save(join(output,'bench.json'),rebind(project.simulationFolders,project.topDocumentId,top))
    }
  }
  writeFileSync(join(output,'canvas.spi'),result.spice)
  save(join(output,'eda.json'),{schema:'analog-canvas-eda-source-v2',circuits:result.circuits})
  save(join(output,'report.json'),{
    mcp:json(join(dirname(process.env.CANVAS_MCP),'..','package.json')).version,
    projectVersion:project.schemaVersion, checks:result.checks, geometry
  })
}

const work = mkdtempSync(join(tmpdir(),'xschem-bridge-'))
try {
  await convert(process.argv.slice(2),work)
} finally {
  rmSync(work,{recursive:true,force:true})
}

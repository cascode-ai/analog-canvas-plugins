import {pathToFileURL} from 'node:url'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'

export const json = file => JSON.parse(readFileSync(file, 'utf8'))
export const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')

// Candidates live for one batch process. Keep stdin open until import-cell completes.
async function local(dir, create, work) {
  const bin = process.env.CANVAS_MCP
  assert(bin && process.env.ANALOG_CANVAS_HEADLESS, 'Set CANVAS_MCP and ANALOG_CANVAS_HEADLESS')
  const args = [bin, '--local', dir, ...(create ? ['--new'] : []), '--http', 'batch']
  const child = spawn(process.execPath, args, {stdio: ['pipe', 'pipe', 'inherit'], timeout: 120000})
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]()
  async function call(tool, args = {}) {
    child.stdin.write(JSON.stringify({tool, args}) + '\n')
    const line = await lines.next()
    assert(!line.done, 'MCP stopped during ' + tool)
    const result = JSON.parse(line.value)
    const text = result.content.find(block => block.type === 'text')?.text
    if (result.isError) throw Error(tool + ': ' + text)
    const value = JSON.parse(text)
    assert(value.ok !== false, tool + ': ' + text)
    return value
  }
  try {
    return await work(call)
  } finally {
    child.stdin.end()
    await new Promise(resolve => child.exitCode !== null || child.signalCode ? resolve() : child.once('close', resolve))
  }
}

export async function stage(dir, top, spice) {
  mkdirSync(dir)
  writeFileSync(join(dir, 'input.spi'), '* xschem structural import\n' + spice)
  return local(dir, true, async call => {
    const {candidate} = await call('import_file', {
      action: 'stage-spice', rootPath: dir, entryPath: 'input.spi'
    })
    const root = candidate.documents.find(d => d.name === top)
    assert(root, 'Missing staged Cell ' + top)
    await call('import_file', {
      action: 'import-cell', candidateId: candidate.candidateId, sourceDocumentId: root.id,
      targetDocumentId: 'main', mode: 'replace-body', expectedStructureRevision: 0, expectedRevision: 0
    })
    const project = JSON.parse((await call('project_code', {action: 'read'})).projectCode)
    project.name = top
    const doc = project.documents.find(d => d.id === project.topDocumentId)
    doc.name = doc.netlist.name = top
    return project
  })
}

function scalar(cell) {
  const names = new Map(cell.nets.map(n => [n.id,n.netlistName]))
  const g = cell.sourceGeometry
  assert(!cell.instanceGroups.length && cell.ports.every(p => p.members.length === 1),
    'xschem requires scalar ports and individual instances')
  for (const item of cell.instances) {
    item.sourcePinPositions = Object.fromEntries(item.nodes.map(n => [n.pinName,n.sourcePoint]))
    assert.equal(Object.keys(item.sourcePinPositions).length,item.nodes.length,'Vector terminal')
    for (const n of item.nodes) n.netName = names.get(n.netId)
  }
  for (const p of g.portOccurrences) {
    const port = cell.ports.find(port => port.id === p.portId)
    Object.assign(p,{name:port.name,netName:names.get(port.members[0].netId),sourcePosition:p.sourcePoint})
  }
  for (const route of g.routes) {
    assert(names.has(route.netId),'Unsupported bus route')
    route.netName = names.get(route.netId)
  }
  return cell
}

export async function readback(dir, project, check = true) {
  mkdirSync(dir)
  save(join(dir, 'project.icproj.json'), project)
  return local(dir, false, async call => {
    const engine = await import(pathToFileURL(process.env.ANALOG_CANVAS_HEADLESS))
    const parsed = engine.projectCellForPlugin && engine.parseProject(JSON.stringify(project))
    const circuits = []
    const checks = []
    for (const [i, doc] of project.documents.entries()) {
      const documentId = doc.id
      const outputPath = join(dir, i + '.json')
      let eda
      if (parsed) {
        const result = engine.projectCellForPlugin(parsed,documentId)
        assert.equal(result.status,'ready',JSON.stringify(result.diagnostics))
        eda = result.source
      } else {
        // Pinned 0.17.167 provides the same projection through its local workspace.
        await call('export_file', {artifact: 'eda-source-v3', documentId, outputPath})
        eda = json(outputPath)
      }
      assert.equal(eda.schema, 'analog-canvas-eda-source-v3')
      assert.equal(eda.circuits.length,1)
      assert.equal(eda.circuits[0].sourceDocumentId,documentId)
      circuits.push(scalar(eda.circuits[0]))
      if (check) {
        const verify = await call('verify', {documentId})
        assert.equal(verify.errors, 0, JSON.stringify(verify))
        const diagnostics = await call('inspect', {documentId, target: {kind: 'diagnostics'}})
        const render = await call('render', {documentId})
        checks.push({documentId, verify, diagnostics: diagnostics.items, render})
      }
    }
    const {netlist} = await call('netlist_code', {action: 'read', documentId: project.topDocumentId})
    assert.equal(netlist.status, 'ready', JSON.stringify(netlist.diagnostics))
    if (project.simulationFolders?.length) {
      const reopened = JSON.parse((await call('project_code', {action:'read'})).projectCode)
      assert.deepEqual(reopened.simulationFolders, project.simulationFolders, 'Testbench changed on reopen')
    }
    return {circuits, checks, spice: netlist.text}
  })
}

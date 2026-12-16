import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {json} from '../canvas.mjs'
import {compare, parse} from '../spice.mjs'
import {drawing} from '../drawing.mjs'

function cli(...args) {
  const r = spawnSync(process.execPath, ['bridge.mjs',...args], {encoding:'utf8',timeout:120000})
  assert.equal(r.status,0,r.stderr)
}
const text = file => readFileSync(file,'utf8')
const amp = text('examples/amp.spice').replaceAll('\r','')
for (const [label, before, after] of [
  ['model','nfet','pfet'], ['pin order','vout vin','vin vout'], ['extra default','w=10','w=10 nf=1'],
  ['port order','vdd vin','vin vdd'], ['literal','20k','20'], ['unknown part','nfet','something'],
  ['commands','.end\n','.control\nshell invalid\n.endc\n.end\n']
]) test('reject ' + label, () => {
  assert.throws(() => compare(amp,amp.replace(before,after)))
})
test('equivalent numeric spelling', () => compare(amp,amp.replace('20k','2e4')))
test('unsupported schematic record is data', t => {
  const dir = mkdtempSync(join(tmpdir(),'reject-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,'amp.sch'),'C {code.sym} 0 0 0 0 {name=cmd value="exec false"}')
  assert.throws(() => drawing(dir,parse(amp).get('amp')), /Unsupported property/)
})

for (const top of ['wrapper','five','lowpass']) test('pinned MCP ' + top, t => {
  const root = mkdtempSync(join(tmpdir(),'bridge space '))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const source = 'examples/'+top
  const bench = top === 'lowpass'
  const imported = join(root,'import')
  const exported = join(root,'export')
  cli('import',source+'.sch',source+'.spice',...(bench ? ['examples/bench.json'] : []),imported)
  const file = join(imported,'project.icproj.json')
  assert.throws(() => readFileSync(join(imported,'eda.json')), {code:'ENOENT'})
  const project = json(file)
  assert.equal(project.documents.length,top === 'wrapper' ? 2 : 1)
  for (const d of project.documents) {
    assert(d.routes.length)
    assert.deepEqual(d.connections.unrouted,[])
  }
  const report = json(join(imported,'report.json'))
  for (const c of report.checks) assert(c.render.byteLength > 0 && c.verify.errors === 0)
  for (const d of report.geometry) assert.deepEqual(d.adjustments,[])
  cli('export',file,...(bench ? ['--bench'] : []),exported)
  compare(text(source+'.spice'),text(join(exported,'canvas.spi')))
  if (bench) assert.deepEqual(json(join(exported,'bench.json')),json('examples/bench.json'))
  for (const cell of parse(text(source+'.spice')).values()) {
    const a = drawing('examples',cell), b = drawing(exported,cell)
    assert.deepEqual(a.parts,b.parts)
    const segments = wires => wires.map(w => w.map(String).sort().join(':')).sort()
    assert.deepEqual(segments(a.wires),segments(b.wires))
  }
})

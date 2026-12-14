import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {name, number, fet, parse} from './spice.mjs'

const header = 'v {xschem version=3.4.4 file_version=1.2}\nG {}\n'
const point = ({x,y}) => {
  assert(Number.isSafeInteger(x) && Number.isSafeInteger(y), 'Integer coordinates required')
  return x + ' ' + y
}
function transform({rotation,mirror}, reverse = false) {
  assert([0,90,180,270].includes(rotation) && ['none','horizontal'].includes(mirror), 'Unsupported orientation')
  return [(rotation/90 + (reverse ? 2 : 0))%4, Number(mirror === 'horizontal')]
}

function symbol(inst, cell, child) {
  const {deviceClass:kind, sourceTarget:model, sourcePosition:center, sourceParameters:params} = inst
  const [r,m] = transform(inst.sourceTransform)
  const type = {mos:inst.kind,resistor:'resistor',capacitor:'capacitor',subcircuit:'subcircuit'}[kind]
  assert(type && ['nmos','pmos','resistor','capacitor','subcircuit'].includes(type), 'Unsupported class ' + kind)
  let format = '@name @pinlist'
  if (kind === 'mos') {
    assert(fet.test(model) && inst.sourceLengthUnit === 'um' && inst.sourceInvocationKind === 'subcircuit')
    assert.deepEqual(inst.nodes.map(n => n.pinName), ['D','G','S','B'])
    assert(params.l && params.w && Object.keys(params).every(k => ['l','w','nf','m'].includes(k)))
    format += ' ' + model + Object.keys(params).map(k => ' '+ k + '=@' + k).join('')
  } else if (kind === 'subcircuit') {
    assert(cell && inst.sourceSubcircuit?.kind === 'cell')
    assert.deepEqual(inst.nodes.map(n => n.pinName), cell.ports)
    assert.deepEqual(params,{})
    format += ' @symname'
  } else {
    assert(model === null && inst.sourceInvocationKind === 'primitive')
    assert.deepEqual(Object.keys(params), ['value'])
    format += ' @value'
  }
  const body = [header + 'K {type=' + type + '\nformat="' + format + '"\ntemplate="name=' +
    (kind === 'resistor' ? 'R' : kind === 'capacitor' ? 'C' : 'X') + '1"}', 'V {}','S {}','E {}']
  for (const {pinName} of inst.nodes) {
    const p = inst.sourcePinPositions[pinName]
    let x = p.x-center.x, y = p.y-center.y
    for (let i=0;i<r;i++) [x,y] = [y,-x]
    if (m) x = -x
    point({x,y})
    const port = child?.ports.find(p => p.name === pinName)
    const direction = port ? {input:'in',output:'out',inout:'inout'}[port.direction] : 'inout'
    body.push('B 5 ' + [x-1,y-1,x+1,y+1].join(' ') + ' {name=' + name(pinName) + ' dir=' + direction + '}')
    if (kind === 'subcircuit') body.push('T {' + pinName + '} '+ (x+3) +' '+(y-7)+' 0 0 0.16 0.16 {}')
  }
  if (kind === 'mos') {
    body.push('L 4 10 -20 10 -12 {}','L 4 10 -12 1 -12 {}','L 4 1 -12 1 12 {}',
      'L 4 1 12 10 12 {}','L 4 10 12 10 20 {}','L 4 -5 -12 -5 12 {}','L 4 -20 0 -5 0 {}',
      'T {' + type + '} 14 3 0 0 0.18 0.18 {}','T {@w / @l} 14 10 0 0 0.16 0.16 {}')
  } else if (kind === 'subcircuit') {
    body.push('B 4 -50 -32 50 12 {}','T {@symname} -15 -13 0 0 0.2 0.2 {}')
  } else {
    body.push('L 4 0 -20 0 -10 {}','L 4 0 10 0 20 {}','T {@value} 12 2 0 0 0.2 0.2 {}')
    if (kind === 'resistor') body.push('B 4 -4 -10 4 10 {}')
    else body.push('L 4 0 -10 0 -3 {}','L 4 0 3 0 10 {}','L 4 -9 -3 9 -3 {}','L 4 -9 3 9 3 {}')
  }
  return [...body,'T {@name} 14 -12 0 0 0.2 0.2 {}',''].join('\n')
}

export function emit(dir, {circuits,spice}) {
  const cells = parse(spice)
  assert.deepEqual(circuits.map(c => c.cellName).sort(), [...cells.keys()].sort(), 'Expected the top Cell and its dependencies')
  const symbols = new Map()
  let serial = 0
  const geometry = []
  for (const {cellName,instances,ports,sourceGeometry:g,omittedResidualNets} of circuits) {
    const cell = cells.get(name(cellName))
    assert.deepEqual(ports.map(p => p.name), cell.ports)
    assert.deepEqual(instances.map(i => i.reference).sort(), [...cell.devices.keys()].sort())
    assert(!['ipin','opin','iopin','lab_pin'].includes(cellName) && !cellName.startsWith('ac_part_'),
      'Reserved symbol name ' + cellName)
    assert(!omittedResidualNets.length && !g.contacts.length && !g.logicalOnlyGroups &&
      !g.omittedResidualMarkers.length && !g.localBulkLabels.length && !g.annotationStubs.length &&
      !g.omittedDrawing.length && !g.logicalOnlyPorts.length && !g.localBulkShorts.length &&
      g.routes.length === g.sourceRouteCount, 'Unsupported or incomplete EDA geometry')
    const lines = [header + 'K {}','V {}','S {}','E {}']
    const named = new Set()
    function component(sym, item, args, reverse = false) {
      lines.push(['C {' + sym + '.sym}', point(item.sourcePosition), ...transform(item.sourceTransform,reverse),
        '{' + args + '}'].join(' '))
    }
    for (const {name:id, direction} of ports) {
      const matches = g.portOccurrences.filter(p => p.name === id)
      assert(matches.length === 1 && matches[0].netName === id && !matches[0].synthesized, 'Unsupported port ' + id)
      const sym = {input:'ipin',output:'opin',inout:'iopin'}[direction]
      assert(sym)
      component(sym,matches[0],'name=p'+ ++serial +' lab='+ name(id),sym !== 'ipin')
      named.add(id)
    }
    for (const inst of instances) {
      const d = cell.devices.get(name(inst.reference))
      assert.deepEqual(inst.nodes.map(n => n.netName), d.nodes)
      assert.equal(inst.sourceTarget,d.model)
      const params = Object.entries(inst.sourceParameters)
      assert.deepEqual(Object.fromEntries(params.map(([k,v]) => [k,number(v)])), d.params)
      const sym = inst.deviceClass === 'subcircuit' ? name(d.model) : 'ac_part_' + ++serial
      const body = symbol(inst,cells.get(d.model),circuits.find(c => c.cellName === d.model))
      if (symbols.has(sym)) assert.equal(symbols.get(sym), body, 'Conflicting symbols for ' + sym)
      symbols.set(sym,body)
      component(sym,inst,['name='+inst.reference,...params.map(([k,v]) => k+'='+v)].join(' '))
    }
    let segments = 0
    for (const route of g.routes) {
      assert.equal(route.presentation,'wire')
      let p = route.start.sourcePoint
      if (!named.has(route.netName)) {
        lines.push('C {lab_pin.sym} ' + point(p) + ' 0 0 {name=l' + ++serial + ' lab=' + name(route.netName) + '}')
        named.add(route.netName)
      }
      for (const step of route.steps) {
        const q = step.sourcePoint ?? step.position
        assert((p.x === q.x) !== (p.y === q.y), 'Non-orthogonal segment in ' + route.id)
        lines.push('N ' + point(p) + ' ' + point(q) + ' {}')
        p = q
        segments++
      }
    }
    geometry.push({cell:cellName,segments,instances:instances.length,ports:ports.length})
    writeFileSync(join(dir,cellName+'.sch'),lines.join('\n')+'\n',{flag:'wx'})
  }
  for (const [id,body] of symbols) writeFileSync(join(dir,id+'.sym'),body,{flag:'wx'})
  return geometry
}

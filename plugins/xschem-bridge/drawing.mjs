import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {name, number, fet} from './spice.mjs'

const xy = ({x,y}) => [x,y]
const point = pair => {
  assert(pair.every(Number.isSafeInteger), 'Integer drawing coordinates required')
  return pair
}

function pins(dir, symbol, count) {
  if (['res','capa'].includes(symbol)) return [[0,-30],[0,30]]
  const text = readFileSync(join(dir, symbol + '.sym'), 'utf8')
  assert(!/tcleval|tclcommand|spice_ignore|spice_pin|pinnumber|pinseq/i.test(text), 'Unsupported symbol directives')
  const boxes = Array.from(text.matchAll(/^B 5 (\S+) (\S+) (\S+) (\S+) /gm), m => {
    const [x,y,X,Y] = m.slice(1).map(Number)
    return point([(x+X)/2,(y+Y)/2])
  })
  assert.equal(boxes.length, count, 'Pin count for ' + symbol)
  return boxes
}

function properties(text) {
  const props = new Map()
  for (const token of text.trim().split(/\s+/)) {
    const match = /^([a-zA-Z_]\w*)=([a-zA-Z0-9_.+-]+)$/.exec(token)
    assert(match && !props.has(match[1]), 'Unsupported property ' + token)
    props.set(match[1], match[2])
  }
  return props
}

export function drawing(dir, cell) {
  const parts = new Map(), wires = [], labels = []
  const text = readFileSync(join(dir, cell.id + '.sch'), 'utf8')
  for (const line of text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
    if (/^(?:v \{xschem version=[\d.]+ file_version=1\.2\}|[GKVSE] \{\})$/.test(line)) continue
    const wire = /^N (-?\d+) (-?\d+) (-?\d+) (-?\d+) \{(?:lab=(\w+))?\}$/.exec(line)
    if (wire) {
      const [x,y,X,Y] = wire.slice(1,5).map(Number)
      assert((x === X) !== (y === Y), 'Expected rectilinear wire')
      wires.push([point([x,y]),point([X,Y])])
      if (wire[5]) labels.push({coordinate:[x,y],net:name(wire[5])})
      continue
    }
    const item = /^C \{(?:devices\/)?(\w+)\.sym\} (-?\d+) (-?\d+) ([0-3]) ([01]) \{([^{}]+)\}$/.exec(line)
    assert(item, 'Unsupported schematic record ' + line.slice(0,80))
    const [,symbol,x,y,r,m,attrs] = item
    name(symbol)
    const props = properties(attrs)
    const coordinate = point([+x,+y])
    const isPort = ['ipin','opin','iopin'].includes(symbol)
    if (symbol === 'lab_pin') {
      assert.deepEqual([...props.keys()].sort(), ['lab','name'])
      labels.push({coordinate, net: name(props.get('lab'))})
      continue
    }
    const key = name(props.get(isPort ? 'lab' : 'name'))
    assert(!parts.has(key), 'Duplicate component or port ' + key)
    const part = {coordinate, rotation: +r*90, mirror: +m ? 'horizontal' : 'none'}
    if (isPort) {
      assert(cell.ports.includes(key) && props.size === 2 && props.has('name'), line)
      if (symbol !== 'ipin') part.rotation = (part.rotation + 180) % 360
      part.direction = {ipin:'input',opin:'output',iopin:'passive'}[symbol]
    } else {
      const d = cell.devices.get(key)
      assert(d && (d.model === null || fet.test(d.model) || d.model === symbol), 'Missing or mismatched call ' + key)
      if (fet.test(d.model) && ['nfet','pfet'].includes(symbol)) {
        assert.equal(d.model,'sky130_fd_pr__' + symbol + '_01v8', 'Stale MOS model ' + key)
      }
      for (const [k,v] of props) {
        if (k === 'name') continue
        if (k === 'model') assert.equal(v, d.model)
        else assert.equal(number(v), d.params[k.toLowerCase()], 'Stale parameter ' + key + '.' + k)
      }
      part.pins = pins(dir, symbol, d.nodes.length).map(([a,b]) => {
        if (+m) a = -a
        for (let i=0; i<+r; i++) [a,b] = [-b,a]
        return [+x+a,+y+b]
      })
    }
    parts.set(key, part)
  }
  assert.equal(parts.size, cell.devices.size + cell.ports.length, 'Drawing and netlist disagree')
  return {parts,wires,labels}
}

export function place(doc, {parts}) {
  const portById = new Map(doc.netlist.terminals.map(t => [t.interfaceInstanceIds[0],t]))
  for (const instance of doc.instances) {
    const port = portById.get(instance.id)
    const part = parts.get(port?.name ?? instance.name)
    assert(part, 'Missing placement for ' + instance.id)
    const {coordinate,rotation,mirror} = part
    Object.assign(instance, {coordinate,rotation,mirror})
    if (port) port.direction = part.direction
    for (const label of instance.labels ?? []) {
      const {anchor} = label
      if (port) {
        anchor.offset = [[-24,5],[0,-24],[24,5],[0,28]][rotation/90]
        label.alignment = ['end','middle','start','middle'][rotation/90]
      } else if (['nmos','pmos'].includes(instance.type)) {
        anchor.offset = [mirror === 'horizontal' ? 25 : -25,-14]
        label.alignment = mirror === 'horizontal' ? 'start' : 'end'
      }
      if (anchor?.offset) anchor.fallback = coordinate.map((v,i) => v + anchor.offset[i])
    }
  }
}

// A crossing is a junction only if a wire endpoint or terminal lands on it.
// Collapse degree-two corners into route legs and retain branch points.
export function route(doc, circuit, {parts,wires,labels}) {
  const graph = new Map()
  function vertex(p) {
    if (!graph.has(String(p))) graph.set(String(p), {p,edges:new Set()})
    return graph.get(String(p))
  }
  const adjustments = []
  function attach(p, actual, id, pin, net) {
    const v = vertex(p)
    assert(!v.anchor, 'Coincident pins unsupported at ' + p)
    v.anchor = {terminal:[id,pin]}
    v.net = net
    if (String(p) !== String(actual)) adjustments.push({id,pin,from:p,to:actual})
  }
  for (const inst of circuit.instances) {
    inst.nodes.forEach(({sourcePinName,pinName,netName},i) =>
      attach(parts.get(inst.reference).pins[i], xy(inst.sourcePinPositions[pinName]), inst.id, sourcePinName, netName))
  }
  for (const p of circuit.sourceGeometry.portOccurrences) {
    attach(parts.get(p.name).coordinate, xy(p.sourcePosition), p.occurrenceId, 'P', p.netName)
  }
  for (const wire of wires) wire.forEach(vertex)
  for (const [[x,y],[X,Y]] of wires) {
    const axis = x === X ? 1 : 0
    const on = [...graph.values()].filter(({p:[a,b]}) =>
      (a-x)*(a-X) <= 0 && (b-y)*(b-Y) <= 0).sort((a,b) => a.p[axis]-b.p[axis])
    for (let i=1; i<on.length; i++) {
      const a = on[i-1], b = on[i]
      assert(!a.edges.has(b), 'Overlapping wires')
      a.edges.add(b)
      b.edges.add(a)
    }
  }
  const seen = new Set()
  const components = new Map()
  for (const start of graph.values()) {
    if (seen.has(start)) continue
    const vertices = new Set([start]), nets = new Set()
    for (const v of vertices) {
      seen.add(v)
      if (v.net) nets.add(v.net)
      for (const next of v.edges) vertices.add(next)
    }
    assert.equal(nets.size, 1, 'Wire contradicts native connectivity at ' + start.p)
    const [net] = nets
    for (const v of vertices) v.net = net
    assert(!components.has(net), 'Disconnected label islands unsupported on ' + net)
    components.set(net,vertices)
  }
  for (const {coordinate,net} of labels) assert.equal(graph.get(String(coordinate))?.net, net)
  doc.connections.unrouted = []
  let serial = 0
  for (const v of graph.values()) {
    if (v.anchor || v.edges.size === 2) continue
    assert(v.edges.size > 2, 'Dangling wire at ' + v.p)
    const id = 'j' + ++serial
    doc.junctions.push({id,coordinate:v.p,role:'branch'})
    v.anchor = {junction:id}
  }
  for (const start of graph.values()) {
    if (!start.anchor) continue
    for (let v of start.edges) {
      let prev = start
      const legs = []
      for (;;) {
        prev.edges.delete(v)
        v.edges.delete(prev)
        if (v.anchor) break
        legs.push({coordinate:v.p,bend:'b'+ ++serial,id:'leg'+ ++serial})
        ;[prev,v] = [v,[...v.edges][0]]
      }
      const id = 'r'+ ++serial
      if (legs.length) {
        legs.push({...v.anchor,id:'leg'+ ++serial})
        doc.routes.push({id,start:start.anchor,legs})
      } else {
        doc.routes.push({id,start:start.anchor,end:v.anchor,legId:'leg'+ ++serial})
      }
    }
  }
  return {cell:circuit.cellName, inputSegments:wires.length, routes:doc.routes.length, adjustments}
}

import assert from 'node:assert/strict'

export function name(value) {
  assert(typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value), 'Unsupported identifier ' + value)
  return value
}
export function number(value) {
  assert(typeof value === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+|meg|[fpnumkgt])?$/i.test(value),
    'Unsupported literal ' + value)
  const scale = {f: -15, p: -12, n: -9, u: -6, m: -3, k: 3, meg: 6, g: 9, t: 12}
  const n = Number(value.toLowerCase().replace(/meg$|[fpnumkgt]$/, s => 'e' + scale[s]))
  assert(Number.isFinite(n) && n > 0, 'Expected a positive value')
  return n
}
export const fet = /^sky130_fd_pr__[np]fet_01v8$/

// Accept the commented outer wrapper written by xschem -n. Reject executable decks.
export function parse(text) {
  const cells = new Map()
  let current
  for (let line of text.replace(/\r?\n\+\s*/g, ' ').split(/\r?\n/)) {
    line = line.trim().replace(/^\*\*(?=\.(?:subckt|ends)\b)/i, '')
    if (!line || line.startsWith('*') || /^\.end$/i.test(line)) continue
    const [first, ...fields] = line.split(/\s+/)
    if (/^\.subckt$/i.test(first)) {
      const [id, ...ports] = fields.map(name)
      assert(id && !current && !cells.has(id) && ports.length && new Set(ports).size === ports.length, line)
      current = {id, ports, devices: new Map()}
      cells.set(id, current)
    } else if (/^\.ends$/i.test(first)) {
      assert(current && (!fields.length || fields.join(' ') === current.id), line)
      current = undefined
    } else {
      assert(current && /^[XRC]/i.test(name(first)) && !current.devices.has(first), 'Unsupported card ' + line)
      const args = fields.findIndex(v => v.includes('='))
      const params = {}
      for (const pair of args < 0 ? [] : fields.splice(args)) {
        const [key, val, ...extra] = pair.split('=')
        const k = key.toLowerCase()
        assert(['l','w','nf','m'].includes(k) && !(k in params) && !extra.length, pair)
        params[k] = number(val)
      }
      const target = fields.pop()
      const nodes = fields.map(name)
      if (/^x/i.test(first)) {
        name(target)
        if (fet.test(target)) assert(nodes.length === 4 && params.l && params.w, line)
        else assert(args < 0, 'Cell parameters unsupported')
      } else {
        assert(nodes.length === 2 && args < 0, line)
        params.value = number(target)
      }
      current.devices.set(first, {nodes, model: /^x/i.test(first) ? target : null, params, line})
    }
  }
  assert(cells.size && !current, 'Expected complete .subckt definitions')
  for (const cell of cells.values()) {
    for (const {model, nodes} of cell.devices.values()) {
      if (model && !fet.test(model)) assert(cells.get(model)?.ports.length === nodes.length, 'Unsupported model ' + model)
    }
  }
  return cells
}

export function canonical(text) {
  const map = parse(text)
  for (const {devices} of map.values()) for (const d of devices.values()) delete d.line
  return map
}

export function compare(expected, actual) {
  assert.deepEqual(canonical(actual), canonical(expected), 'Native and Canvas netlists differ')
}

export function structural(cells) {
  return [...cells.values()].reverse().map(({id, ports, devices}) =>
    ['.subckt ' + [id, ...ports].join(' '), ...[...devices.values()].map(d => d.line), '.ends ' + id, ''].join('\n')
  ).join('\n')
}

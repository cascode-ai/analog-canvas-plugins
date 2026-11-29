// Geometry of the schema 48 Project JSON this converter writes.
// Symbol data comes from canvas-symbols.json, which the build generates from
// the pinned Canvas MCP; generic boxes come from the converter's own symbols.
import fs from 'node:fs';

export const PROJECT_SCHEMA_VERSION = 48;
const DIRECTIONS = {north: {x: 0, y: -1}, south: {x: 0, y: 1}, east: {x: 1, y: 0}, west: {x: -1, y: 0}};

export function loadCanvasSymbols(file = new URL('./canvas-symbols.json', import.meta.url)) {
  const table = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (table.format !== 'virtuoso-to-canvas.canvas-symbols.v1')
    throw Error('Unsupported Canvas symbol table: ' + file);
  return table;
}

// Schema 48 orientation: mirror "x" negates x, then rotate clockwise (y down).
export function transformPoint(local, origin, placement) {
  let {x, y} = local;
  if (placement.mirror === 'x') x = -x;
  else if (placement.mirror !== 'none' && placement.mirror !== undefined)
    throw Error('Unsupported schema 48 mirror: ' + placement.mirror);
  for (let turn = 0; turn < (placement.rotation ?? 0) / 90; turn++) [x, y] = [-y, x];
  return {x: origin.x + x + 0, y: origin.y + y + 0};
}

export function routeEnd(route) {
  return route.legs.at(-1).to.endpoint;
}

export function createRoutePath({id, netId, start, end, bends, modes}) {
  if (modes.length !== bends.length + 1) throw Error('Route needs one mode per leg: ' + id);
  const legs = bends.map((position, n) => ({id: `${id}-leg-${n}`, mode: modes[n],
    to: {kind: 'bend', bendId: `${id}-bend-${n}`, position: {x: position.x, y: position.y}}}));
  legs.push({id: `${id}-leg-end`, mode: modes.at(-1), to: {kind: 'endpoint', endpoint: end}});
  return {id, netId, start, legs};
}

function variantOf(symbol, variantId) {
  const id = variantId ?? symbol.defaultVariantId;
  return id ? symbol.variants?.find(v => v.id === id) ?? null : null;
}

export function createSymbolResolver(table, customSymbols = {}) {
  const builtIn = new Map(table.symbols.map(symbol => [symbol.symbolId, symbol]));
  return {
    resolve(symbolId, variantId) {
      const custom = customSymbols[symbolId];
      if (custom) return {definition: custom, variant: null, inkBounds: custom.bounds};
      const symbol = builtIn.get(symbolId);
      if (!symbol) return null;
      const variant = variantOf(symbol, variantId);
      return {definition: {id: symbolId, pins: symbol.pins}, variant,
        inkBounds: variant?.bounds ?? symbol.bounds};
    },
  };
}

export function visibleSymbolInkBounds(resolved) {
  return resolved.inkBounds;
}

function symbolPin(resolved, pinName) {
  const auxiliary = resolved.variant?.auxiliaryPins?.find(pin => pin.name === pinName);
  if (auxiliary) return {at: auxiliary.at, landing: auxiliary.landing ?? auxiliary.at, direction: auxiliary.direction};
  if (resolved.variant?.hiddenPinNames?.includes(pinName)) return null;
  const pin = resolved.definition.pins.find(p => p.name === pinName);
  return pin ? {at: pin.at, landing: pin.at, direction: pin.direction} : null;
}

// Where a terminal or junction meets a wire, as Agent snapshots report it.
export function resolveEndpointConnection(doc, resolver, endpoint) {
  if (endpoint.kind === 'junction') {
    const junction = doc.junctions.find(j => j.id === endpoint.junctionId);
    return junction ? {contactPoint: {...junction.position}, gridLanding: {...junction.position}, outward: null} : null;
  }
  if (endpoint.kind !== 'terminal') return null;
  const instance = doc.instances.find(i => i.id === endpoint.instanceId);
  const resolved = instance && resolver.resolve(instance.symbolId, instance.symbolVariantId);
  const pin = resolved && symbolPin(resolved, endpoint.pinName);
  if (!pin) return null;
  const {placement} = instance, zero = {x: 0, y: 0};
  const direction = DIRECTIONS[pin.direction];
  return {
    contactPoint: transformPoint(pin.at, placement.position, placement),
    gridLanding: transformPoint(pin.landing, placement.position, placement),
    outward: direction ? transformPoint(direction, zero, placement) : null,
  };
}

export function resolveEndpointPoint(doc, resolver, endpoint) {
  return resolveEndpointConnection(doc, resolver, endpoint)?.gridLanding ?? null;
}

// Every leg this converter writes is manual: straight segments between points.
export function resolveRouteGeometry(doc, resolver, route) {
  if (route.legs.some(leg => leg.mode !== 'manual')) return null;
  // The rendered manual leg reaches the symbol ink. An auxiliary pin's grid
  // landing can differ from its displayed contact by a few drawing units.
  const start = resolveEndpointConnection(doc, resolver, route.start)?.contactPoint;
  const end = resolveEndpointConnection(doc, resolver, routeEnd(route))?.contactPoint;
  if (!start || !end) return null;
  const centerline = [start, ...route.legs.slice(0, -1).map(leg => ({...leg.to.position})), end];
  const segments = centerline.slice(1).map((to, n) => ({from: centerline[n], to}));
  return {centerline, segments};
}

export function instanceInkBounds(instance, resolver) {
  const resolved = resolver.resolve(instance.symbolId, instance.symbolVariantId);
  const ink = resolved && visibleSymbolInkBounds(resolved);
  if (!ink) return null;
  const corners = [[ink.x, ink.y], [ink.x + ink.width, ink.y], [ink.x, ink.y + ink.height],
    [ink.x + ink.width, ink.y + ink.height]].map(([x, y]) =>
    transformPoint({x, y}, instance.placement.position, instance.placement));
  const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return {x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y};
}

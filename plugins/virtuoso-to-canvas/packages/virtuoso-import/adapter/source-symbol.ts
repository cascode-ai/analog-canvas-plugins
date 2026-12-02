import { z } from 'zod';
import { digest, type Snapshot } from '../core/index.js';
import type { BlockSymbol, ExternalSubcircuitDefinition } from './generic-box.js';

type Master = Snapshot['symbols'][number];
type Point = { x: number; y: number };
type Primitive =
  | { kind: 'line'; from: Point; to: Point }
  | { kind: 'polygon'; points: Point[]; stroke: 'foreground'; fill: 'none' };
const point = z.tuple([z.number().finite(), z.number().finite()]);
const exportedTransform = z.tuple([point, z.string(), z.number().finite().positive()]);
const orientations: Record<string, [number, number, number, number]> = {
  R0: [1, 0, 0, 1],
  R90: [0, -1, 1, 0],
  R180: [-1, 0, 0, -1],
  R270: [0, 1, -1, 0],
  MX: [1, 0, 0, -1],
  MY: [-1, 0, 0, 1],
  MXR90: [0, 1, 1, 0],
  MYR90: [0, -1, -1, 0],
};
const shape = z.object({
  layer: z.string(),
  type: z.string(),
  points: z.array(point).nullish(),
  bbox: z.tuple([point, point]).nullish(),
  width: z.number().nullish(),
});

interface ShapeResult {
  sourceId: string;
  type: string | null;
  layer: string | null;
  status: 'preserved' | 'omitted';
  reason: string;
}
export function describeShapes(master: Master, reason: string): ShapeResult[] {
  if (!Array.isArray(master.shapes)) return [];
  return master.shapes.map((s, index) => ({
    sourceId: typeof s?.id === 'string' ? s.id : `shapes[${index}]`,
    type: typeof s?.type === 'string' ? s.type : null,
    layer: typeof s?.layer === 'string' ? s.layer : null,
    status: 'omitted',
    reason,
  }));
}

function polygon(points: Point[]): Primitive {
  return { kind: 'polygon', points, stroke: 'foreground', fill: 'none' };
}
function rectangle(a: Point, b: Point) {
  return polygon([a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }]);
}

function captured(definition: ExternalSubcircuitDefinition, layout: BlockSymbol, primitives: Primitive[]) {
  const symbol = {
    schemaVersion: 1,
    id: layout.id,
    name: definition.name,
    viewBox: layout.viewBox,
    pins: layout.pins.map((pin) => ({
      ...pin,
      role: 'hierarchical-port',
      presentation: { visibility: 'visible' } as { visibility: string; showName?: boolean; leadLength?: number },
    })),
    primitives,
    variants: [],
  };
  return {
    symbol,
    circuitBinding: {
      definitionId: definition.id,
      terminals: definition.terminals.map((t) => ({ terminalId: t.id, pinName: t.name })),
    },
  };
}

function occurrenceTransform(inst: Snapshot['instances'][number]) {
  const candidate = inst.transform ?? [inst.position, inst.orientation, 1];
  const parsed = exportedTransform.safeParse(candidate);
  if (!parsed.success) return;
  const [origin, orientation, magnification] = parsed.data;
  if (origin[0] !== inst.position[0] || origin[1] !== inst.position[1]) return;
  if (inst.orientation != null && inst.orientation !== orientation) return;
  if (!Object.hasOwn(orientations, orientation)) return;
  return { magnification, matrix: orientations[orientation]! };
}

function readContours(rawShapes: unknown[], shapes: ShapeResult[], xy: (p: [number, number]) => Point) {
  const primitives: Primitive[] = [],
    positions: Point[] = [];
  let unsupported = false;
  for (const [index, raw] of rawShapes.entries()) {
    const result = shapes[index]!;
    if (result.layer && result.layer !== 'device') {
      result.reason = 'non-device-layer';
      continue;
    }
    if (result.type === 'label' || result.type === 'textDisplay') {
      result.reason = 'source-text-not-rendered';
      continue;
    }
    const parsed = shape.safeParse(raw);
    if (!parsed.success) {
      result.reason = 'invalid-shape-geometry';
      unsupported = true;
      continue;
    }
    const { type, points, bbox, width } = parsed.data;
    const vertices = (points ?? []).map(xy);
    if ((type === 'path' || type === 'line') && width) {
      result.reason = 'unsupported-stroke-width';
      unsupported = true;
      continue;
    }
    if (type === 'rect' && bbox && bbox[0][0] !== bbox[1][0] && bbox[0][1] !== bbox[1][1]) {
      const a = xy(bbox[0]),
        b = xy(bbox[1]);
      primitives.push(rectangle(a, b));
      positions.push(a, b);
    } else if (type === 'polygon' && vertices.length >= 3) {
      primitives.push(polygon(vertices));
      for (const p of vertices) positions.push(p);
    } else if ((type === 'line' || type === 'path') && vertices.length >= 2) {
      for (let i = 1; i < vertices.length; i++)
        primitives.push({ kind: 'line', from: vertices[i - 1]!, to: vertices[i]! });
      for (const p of vertices) positions.push(p);
    } else {
      result.reason = 'unsupported-shape';
      unsupported = true;
      continue;
    }
    result.status = 'preserved';
    result.reason = 'source-outline';
  }
  return { primitives, positions, unsupported };
}

export function sourceArtwork(
  master: Master,
  inst: Snapshot['instances'][number],
  scale: number,
  definition: ExternalSubcircuitDefinition,
  box: BlockSymbol,
) {
  const shapes = describeShapes(master, 'replaced-by-box');
  function fallback(reason: string) {
    for (const s of shapes) {
      if (s.status === 'preserved') s.reason = 'replaced-by-box';
      s.status = 'omitted';
    }
    return { reason, shapes, layout: undefined, component: undefined };
  }
  if (master.containsNestedGraphics === true) return fallback('nested-source-graphics-unavailable');
  if (!Array.isArray(master.shapes) || !master.shapes.length) return fallback('source-artwork-unavailable');
  const occurrence = occurrenceTransform(inst);
  if (!occurrence) return fallback('unsupported-instance-transform');
  const { magnification, matrix } = occurrence;
  const factor = scale * magnification;
  const xy = ([x, y]: [number, number]) => ({ x: x * factor + 0, y: -y * factor + 0 });
  const { primitives, positions, unsupported } = readContours(master.shapes, shapes, xy);
  if (unsupported) return fallback('unsupported-shape');
  if (!primitives.length) return fallback('source-artwork-unavailable');
  const pins: BlockSymbol['pins'] = [];
  for (const pin of box.pins) {
    const terminal = master.terminals.find((t) => t.name === pin.name);
    if (!terminal?.pins.length) return fallback('master-pin-location-unavailable');
    // The artwork cannot choose one contact; the box keeps the pin and its net.
    if (terminal.pins.length > 1) return fallback('ambiguous-master-pin');
    // The exporter records master pin positions in its identity transform.
    const figure = terminal.pins[0]!;
    const local = figure.localCenter ?? figure.worldCenter;
    const instancePin = inst.terminals.find((t) => t.name === pin.name);
    if (instancePin?.pins.length === 1) {
      const [a, b, c, d] = matrix;
      const [wx, wy] = instancePin.pins[0]!.worldCenter;
      const deltaX = inst.position[0] + magnification * (a * local[0] + b * local[1]) - wx;
      const deltaY = inst.position[1] + magnification * (c * local[0] + d * local[1]) - wy;
      if (Math.hypot(deltaX, deltaY) > 1e-6) return fallback('pin-transform-mismatch');
    }
    // Canvas authoring requires a two-unit connection grid, including source art at fractional scales.
    const sourceAt = xy(local);
    const at = {x: 2 * Math.round(sourceAt.x / 2), y: 2 * Math.round(sourceAt.y / 2)};
    positions.push(at);
    pins.push({ ...pin, at });
  }
  let x = Infinity,
    y = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const p of positions) {
    x = Math.min(p.x, x);
    y = Math.min(p.y, y);
    right = Math.max(right, p.x);
    bottom = Math.max(bottom, p.y);
  }
  const bounds = { x, y, width: right - x, height: bottom - y };
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || !bounds.width || !bounds.height)
    return fallback('invalid-source-bounds');
  // Virtuoso shows a pin's name where the master labels it on the pin layer, so a
  // block reads which outside Net meets which pin inside. Canvas draws it past the lead.
  const labelled = new Set(master.shapes.flatMap((raw) => {
    const label = z.object({ layer: z.literal('pin'), type: z.literal('label'), text: z.string(),
      visible: z.boolean().nullish() }).safeParse(raw);
    return label.success && label.data.visible !== false ? [label.data.text] : [];
  }));
  const visiblePinNames = pins.filter(pin => labelled.has(pin.name)).map(pin => pin.name);
  // The lead length follows from the existing geometry. Include the visible names in
  // the identity, keeping the same key for artwork that has no visible pin names.
  const key: unknown[] = [definition.id, primitives, pins];
  if (visiblePinNames.length) key.push(visiblePinNames);
  const id = 'virtuoso-source-' + digest(key).slice(0, 24);
  const layout = { ...box, id, viewBox: bounds, bounds, pins };
  const component = captured(definition, layout, primitives);
  for (const pin of component.symbol.pins) {
    if (!labelled.has(pin.name)) continue;
    const lead = primitives.flatMap((primitive) => {
      if (primitive.kind !== 'line') return [];
      const ends = [primitive.from, primitive.to];
      const at = ends.findIndex((e) => Math.hypot(e.x - pin.at.x, e.y - pin.at.y) <= 1);
      if (at < 0) return [];
      const other = ends[1 - at]!;
      return [Math.round(Math.hypot(other.x - pin.at.x, other.y - pin.at.y))];
    });
    Object.assign(pin.presentation, { showName: true, leadLength: Math.max(0, ...lead) });
  }
  master.shapes.forEach((raw, index) => {
    const label = z.object({ layer: z.literal('pin'), type: z.literal('label'), text: z.string() }).safeParse(raw);
    if (label.success && component.symbol.pins.some((pin) => pin.name === label.data.text && pin.presentation.showName))
      Object.assign(shapes[index]!, { status: 'preserved', reason: 'source-pin-name' });
  });
  return { layout, component, shapes, reason: 'source-artwork' };
}

function boxPrimitives(layout: ExternalSubcircuitDefinition, box: BlockSymbol) {
  const { width, height } = layout.presentation.minimumBodySize;
  const primitives: Primitive[] = [rectangle({ x: -width / 2, y: -height / 2 }, { x: width / 2, y: height / 2 })];
  for (const { direction, at } of box.pins) {
    const to = { ...at };
    if (direction === 'west') to.x = -width / 2;
    if (direction === 'east') to.x = width / 2;
    if (direction === 'north') to.y = -height / 2;
    if (direction === 'south') to.y = height / 2;
    primitives.push({ kind: 'line', from: at, to });
  }
  return primitives;
}

// A box drawn from another evaluated layout binds to the shared declaration, as source artwork does.
export function boundBoxArtwork(definition: ExternalSubcircuitDefinition, layout: ExternalSubcircuitDefinition, box: BlockSymbol) {
  const { symbol, circuitBinding } = captured(definition, box, boxPrimitives(layout, box));
  return {
    symbol: { ...symbol, pins: symbol.pins.map(pin => ({ ...pin, presentation: { ...pin.presentation, showName: true } })) },
    circuitBinding,
  };
}

// A mixed Project must capture its fallback boxes as well as its native and source artwork.
export function boxArtwork(definition: ExternalSubcircuitDefinition, box: BlockSymbol) {
  const { symbol } = captured(definition, box, boxPrimitives(definition, box));
  const { name, presentation, terminals } = definition;
  return {
    generatedFrom: { name, presentation, terminals },
    symbol: {
      ...symbol,
      hierarchicalBlock: true,
      pins: symbol.pins.map(pin => ({
        ...pin, presentation: {...pin.presentation, showName: true, leadLength: 10},
      })),
    },
  };
}

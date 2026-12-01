import {
  BackendError,
  digest,
  Point,
  stable,
  z,
  type Snapshot,
} from "../core/index.js";
import {
  nextLabelOrder,
  type NativeCell,
  type ReadNet,
} from "./native-connectivity.js";
export function unsupported(message: string): never {
  throw new BackendError("NATIVE_SOURCE_UNSUPPORTED", message);
}
export const generated = (kind: string, ...source: unknown[]) =>
  kind + "-" + digest(source).slice(0, 20);
export type Position = [number, number];
// Same nearest-even grid and origin as the placement engine.
export function projectPoint(p: Position, scale: number): Position {
  function snap(x: number) {
    const n = x / 10,
      f = Math.floor(n);
    return (n - f === 0.5 ? f + (Math.abs(f) % 2) : Math.round(n)) * 10;
  }
  return [snap(300 + scale * p[0]), snap(400 - scale * p[1])];
}

export type SourcePin = {
  instance: string;
  pin: string;
  target: [string, string];
  oa: Position[];
};
export type SourceWire = {
  route: string;
  shape: string;
  leg: number;
  oa: [Position, Position];
  from: string;
  to: string;
  names: string[];
};
export type GeometryReport = {
  pins: unknown[];
  ports: unknown[];
  wires: unknown[];
  labels: unknown[];
  omitted: unknown[];
};
interface SourceGeometry {
  source: Snapshot;
  scale: number;
  physicalPorts: Set<string>;
  /** Routes ending on a Cell Pin that stands in for their OA name label. */
  cellPinStubs?: Set<string>;
  pinSources: SourcePin[];
  wireGeometry: SourceWire[];
  netByName: Map<string, ReadNet>;
  geometry: GeometryReport;
}
function projectedFraction(p:Position, a:Position, b:Position) {
  const dx=b[0]-a[0], dy=b[1]-a[1], squared=dx*dx+dy*dy;
  return squared ? Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/squared)) : 0;
}

/** An OA path may produce multiple editable routes. Keep each attached label on its source segment. */
function labelsByRoute(shapes:Snapshot["shapes"], wires:SourceWire[]) {
  const segments = new Map<string,SourceWire[]>(), labels = new Map<string,Snapshot["shapes"]>();
  for (const wire of wires) {
    if (!segments.has(wire.shape)) segments.set(wire.shape,[]);
    segments.get(wire.shape)!.push(wire);
  }
  for (const label of shapes) {
    if (label.type !== "label" || !label.attachedWireId) continue;
    const path = segments.get(label.attachedWireId);
    if (!path?.length) continue;
    const position = Point.safeParse(label.position);
    let owner = path[0]!, best = Infinity;
    if (position.success) {
      const p = position.data;
      for (const segment of path) {
        const [a,b] = segment.oa, t = projectedFraction(p,a,b);
        const distance = Math.hypot(p[0]-a[0]-t*(b[0]-a[0]),p[1]-a[1]-t*(b[1]-a[1]));
        if (distance < best) {
          owner = segment;
          best = distance;
        }
      }
    }
    if (!labels.has(owner.route)) labels.set(owner.route,[]);
    labels.get(owner.route)!.push(label);
  }
  return labels;
}
export function drawNativeGeometry(
  {
    source,
    scale,
    physicalPorts,
    cellPinStubs,
    pinSources,
    wireGeometry,
    netByName,
    geometry,
  }: SourceGeometry,
  cell: NativeCell,
  points: Map<string, Position>,
  pins: Map<string, Position>,
) {
  for (const p of pinSources) {
    const actual = pins.get(stable(p.target));
    if (!actual)
      unsupported("Cannot find Canvas landing for " + p.instance + "." + p.pin);
    geometry.pins.push({
      sourceInstance: p.instance,
      sourcePin: p.pin,
      oa: p.oa,
      expected: p.oa.map((x) => projectPoint(x, scale)),
      actual,
    });
  }
  const used = new Set<string>(),
    degree = new Map<string, number>();
  for (const w of wireGeometry)
    for (const end of [w.from, w.to])
      degree.set(end, (degree.get(end) ?? 0) + 1);
  const junctions = new Map(cell.junctions.map((j) => [j.id, j]));
  // An existing horizontal run shares y; an existing vertical run shares x.
  // Translate a run only if all its fixed Canvas contacts permit the coordinate.
  const adjacent = [
    new Map<string, Set<string>>(),
    new Map<string, Set<string>>(),
  ] as const;
  for (const w of wireGeometry)
    for (const axis of [0, 1] as const) {
      if (w.oa[0][axis] !== w.oa[1][axis]) continue;
      const map = adjacent[axis];
      for (const [u, v] of [
        [w.from, w.to],
        [w.to, w.from],
      ] as const) {
        if (!map.has(u)) map.set(u, new Set());
        map.get(u)!.add(v);
      }
    }
  function runAt(id: string, axis: 0 | 1) {
    const seen = new Set([id]);
    for (const u of seen)
      for (const v of adjacent[axis].get(u) ?? []) seen.add(v);
    return [...seen];
  }
  function move(run: string[], axis: 0 | 1, value: number) {
    if (run.some((p) => physicalPorts.has(p) && points.get(p)![axis] !== value))
      return false;
    for (const id of run) {
      if (physicalPorts.has(id)) continue;
      const next: Position = [...points.get(id)!];
      next[axis] = value;
      points.set(id, next);
      junctions.get(id)!.coordinate = next;
    }
    return true;
  }
  for (const axis of [0, 1] as const) {
    const seen = new Set<string>();
    for (const id of adjacent[axis].keys()) {
      if (seen.has(id)) continue;
      const run = runAt(id, axis);
      for (const u of run) seen.add(u);
      const fixed = [
        ...new Set(
          run
            .filter((p) => physicalPorts.has(p))
            .map((p) => points.get(p)![axis]),
        ),
      ];
      if (fixed.length === 1) move(run, axis, fixed[0]!);
    }
  }
  for (const w of wireGeometry) {
    const fixedStart = physicalPorts.has(w.from),
      fixedEnd = physicalPorts.has(w.to);
    if (
      fixedStart === fixedEnd ||
      stable(points.get(w.from)) !== stable(points.get(w.to))
    )
      continue;
    const movable = fixedStart ? w.to : w.from,
      fixed = points.get(fixedStart ? w.from : w.to)!;
    const axis =
      w.oa[0][1] === w.oa[1][1] ? 0 : w.oa[0][0] === w.oa[1][0] ? 1 : null;
    if (axis === null) continue;
    const sign =
      Math.sign(w.oa[1][axis] - w.oa[0][axis]) *
      (fixedStart ? 1 : -1) *
      (axis === 1 ? -1 : 1);
    move(runAt(movable, axis), axis, fixed[axis] + sign * 10);
  }
  const freeJunctions = new Map(
    cell.junctions
      .filter((j) => !physicalPorts.has(j.id) && degree.get(j.id) === 1)
      .map((j) => [j.id, j]),
  );
  for (const w of wireGeometry) {
    const atStart = freeJunctions.has(w.from) && physicalPorts.has(w.to);
    const atEnd = freeJunctions.has(w.to) && physicalPorts.has(w.from);
    if (!atStart && !atEnd) continue;
    const fixed = points.get(atStart ? w.to : w.from)!,
      id = atStart ? w.from : w.to,
      free = points.get(id)!;
    const [sx, sy] = atStart
      ? [w.oa[0][0] - w.oa[1][0], w.oa[1][1] - w.oa[0][1]]
      : [w.oa[1][0] - w.oa[0][0], w.oa[0][1] - w.oa[1][1]];
    if (sx !== 0 && sy !== 0) continue;
    const axis = sx !== 0 ? 0 : 1,
      transverse = axis === 0 ? 1 : 0,
      sign = Math.sign(sx || sy);
    const moved: Position = [...free];
    moved[transverse] = fixed[transverse];
    if ((free[axis] - fixed[axis]) * sign <= 0)
      moved[axis] = fixed[axis] + sign * 10;
    freeJunctions.get(id)!.coordinate = moved;
    points.set(id, moved);
  }
  const routes = new Map(cell.routes.map((r) => [r.id, r]));
  const attachedLabels = labelsByRoute(source.shapes,wireGeometry);
  let order = nextLabelOrder(cell);
  for (const w of wireGeometry) {
    const a = points.get(w.from)!,
      b = points.get(w.to)!;
    if (!a || !b)
      unsupported("Cannot locate wire " + w.shape + " endpoints in Canvas");
    const edited = routes.get(w.route)!;
    const initial = z
      .array(z.looseObject({ id: z.string() }))
      .parse(edited.legs);
    const bends: Position[] = [];
    const horizontal = w.oa[0][1] === w.oa[1][1],
      vertical = w.oa[0][0] === w.oa[1][0];
    if ((horizontal || vertical) && a[0] !== b[0] && a[1] !== b[1]) {
      const axis = horizontal ? 0 : 1,
        mid = 2 * Math.round((a[axis] + b[axis]) / 4);
      const head: Position = [...a],
        tail: Position = [...b];
      head[axis] = mid;
      tail[axis] = mid;
      if (stable(head) !== stable(a)) bends.push(head);
      if (stable(tail) !== stable(b)) bends.push(tail);
      edited.legs = [
        ...bends.map((coordinate, i) => ({
          id: generated("leg", w.route, "escape", i),
          bend: generated("bend", w.route, i),
          coordinate,
        })),
        ...initial,
      ];
    }
    if (stable(a) === stable(b))
      unsupported(
        "Wire " +
          w.shape +
          " collapses between fixed or shared contacts; adjust the mapping or scale",
      );
    const vertices = [a, ...bends, b];
    geometry.wires.push({
      sourceShape: w.shape,
      leg: w.leg,
      routeId: w.route,
      oa: w.oa,
      expected: w.oa.map((x) => projectPoint(x, scale)),
      actual: vertices,
    });
    // A Cell Pin on this wire's end names it; the OA label it replaces is used.
    if (cellPinStubs?.has(w.route)) {
      for (const label of attachedLabels.get(w.route) ?? []) used.add(label.id);
      continue;
    }
    const attached = attachedLabels.get(w.route) ?? [];
    const free = [w.from, w.to].some(
      (e) => !physicalPorts.has(e) && degree.get(e) === 1,
    );
    if (!attached.length && !free) continue;
    const route = z
      .object({
        start: z.record(z.string(), z.unknown()),
        legs: z.array(z.object({ id: z.string() })),
        members: z.array(z.object({ startMemberId: z.string() })).optional(),
      })
      .parse(routes.get(w.route));
    const netId = netByName.get(w.names[0]!)!.id;
    const endpoint = route.start.junction
      ? { kind: "junction", junctionId: route.start.junction }
      : {
          kind: "terminal",
          instanceId: (route.start.terminal as string[])[0],
          pinName: (route.start.terminal as string[])[1],
        };
    const bind = {
      kind: "net-name",
      netId,
      ...(route.members
        ? {
            memberEndpoints: route.members.map((m) => ({
              ...endpoint,
              memberId: m.startMemberId,
            })),
          }
        : {}),
    };
    for (const label of attached.length ? attached : [undefined]) {
      const loc = label ? Point.safeParse(label.position) : null;
      const req = loc?.success ? projectPoint(loc.data, scale) : undefined;
      const legs = vertices
        .slice(1)
        .map((end, i) => {
          const start = vertices[i]!,
            dx = end[0] - start[0],
            dy = end[1] - start[1],
            len = Math.hypot(dx, dy);
          const t = req ? projectedFraction(req,start,end) : 0.5;
          const distance = req
            ? Math.hypot(req[0] - start[0] - t * dx, req[1] - start[1] - t * dy)
            : -len;
          return { start, dx, dy, len, t, distance, id: route.legs[i]!.id };
        })
        .sort((a, b) => a.distance - b.distance);
      const { start, dx, dy, len, t, id: legId } = legs[0]!;
      if (len === 0)
        unsupported(
          "Wire " + w.shape + " collapses at this scale; increase --scale",
        );
      const offset = req
        ? ((req[0] - start[0]) * -dy + (req[1] - start[1]) * dx) / len
        : -10;
      const fallback = {
        x: Math.round(start[0] + t * dx - (offset * dy) / len),
        y: Math.round(start[1] + t * dy + (offset * dx) / len),
      };
      // A name reads along its wire where OA turns it a quarter or, unnamed,
      // on a vertical wire: names on neighbouring vertical stubs then sit side by side.
      const along = label
        ? typeof label.orientation === "string" &&
          /^(?:R90|R270|MXR90|MYR90)$/.test(label.orientation)
        : dx === 0 && dy !== 0;
      const id = generated("wire-label", w.route, label?.id ?? null);
      cell.annotations.push({
        id,
        kind: "net-label",
        netId,
        bind,
        order: order++,
        alignment: "middle",
        // Bottom to top, as OA draws R90 text.
        ...(along ? { rotation: 270 } : {}),
        visible: true,
        anchor: {
          kind: "route",
          routeId: w.route,
          legId,
          t,
          normalOffset: offset,
          direction: "forward",
          orientation: "horizontal",
          fallbackPosition: fallback,
        },
      });
      if (label) used.add(label.id);
      geometry.labels.push({
        sourceShape: label?.id ?? null,
        sourceText: label?.text ?? null,
        sourceWire: w.shape,
        annotationId: id,
        orderedSignals: w.names,
        expected: req ?? null,
        actual: [fallback.x, fallback.y],
      });
    }
  }
  const drafting = z
    .looseObject({ objects: z.array(z.unknown()) })
    .parse(cell.drafting);
  for (const shape of source.shapes) {
    if (
      shape.type !== "label" ||
      shape.layer !== "text" ||
      typeof shape.text !== "string" ||
      !shape.text
    )
      continue;
    const sourcePoint = Point.safeParse(shape.position);
    if (!sourcePoint.success) continue;
    const [x, y] = projectPoint(sourcePoint.data, scale),
      id = generated("note", shape.id);
    drafting.objects.push({
      id,
      kind: "text",
      locked: false,
      zIndex: drafting.objects.length,
      anchor: { kind: "free", position: { x, y } },
      alignment: "start",
      rotation: 0,
      content: { runs: [shape.text] },
    });
    geometry.labels.push({
      sourceShape: shape.id,
      sourceText: shape.text,
      draftingObjectId: id,
      expected: [x, y],
      actual: [x, y],
    });
    used.add(shape.id);
  }
  cell.drafting = drafting;
  const imported = new Set([...wireGeometry.map((w) => w.shape), ...used]);
  geometry.omitted = source.shapes
    .filter((s) => !imported.has(s.id))
    .map((s) => ({
      id: s.id,
      type: s.type,
      layer: s.layer,
      text: s.text ?? null,
      reason: "No native drawing mapping",
    }));
}

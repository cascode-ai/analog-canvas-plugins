import { stable, type ResolvedUserConfig } from "../core/index.js";
import {
  generated,
  unsupported,
  type Position,
  type SourceWire,
} from "./native-geometry.js";
import {
  nextLabelOrder,
  type NativePlan,
  type NativeCell,
} from "./native-connectivity.js";
export type MosContact = {
  instance: string;
  pin: string;
  point: string;
  nets: string[];
  names: string[];
  at: Position;
};
/** Only the unbranched arm belonging to the MOS body may be dashed or suppressed. */
export function planMosBodies(
  plan: NativePlan,
  wires: SourceWire[],
  physical: Set<string>,
  contacts: MosContact[],
  style: ResolvedUserConfig["presentation"],
) {
  const normalize = (s: string) => (style.caseSensitive ? s : s.toLowerCase());
  const supplies = new Set(
    [...style.powerNets, ...style.groundNets].map(normalize),
  );
  const peers = new Map<string, SourceWire[]>();
  for (const w of wires)
    for (const p of [w.from, w.to]) {
      const list = peers.get(p) ?? [];
      list.push(w);
      peers.set(p, list);
    }
  const dashed = new Set<string>(),
    hidden = new Set<string>();
  const fallback: Array<{
    body: MosContact;
    peer?: MosContact;
    end: string;
    wire: string;
  }> = [];
  const instancePins = new Map(
    contacts.map((c) => [stable([c.instance, c.pin]), c]),
  );
  for (const b of contacts.filter((c) => c.pin === "B")) {
    const hide =
      style.bulkVisibility === "hide-power-ground" &&
      b.names.every((n) => supplies.has(normalize(n)));
    const branch = peers.get(b.point) ?? [];
    if (branch.length === 1) {
      let point = b.point,
        w: SourceWire | undefined = branch[0];
      const seen = new Set<string>();
      while (w && !seen.has(w.route)) {
        seen.add(w.route);
        (hide ? hidden : dashed).add(w.route);
        point = point === w.from ? w.to : w.from;
        const edges = peers.get(point) ?? [];
        if (physical.has(point) || edges.length !== 2) break;
        const prev = w.route;
        w = edges.find((e) => e.route !== prev);
      }
    } else if (!hide) {
      // A tied or implicit body has no separate source-wire arm. Prefer its
      // own S/D on the identical ordered signals, otherwise use a named stub.
      const peer = ["S", "D"]
        .map((pin) => instancePins.get(stable([b.instance, pin])))
        .find((pin) => pin && stable(pin.nets) === stable(b.nets));
      const end = peer?.point ?? generated("body-end", b.point);
      if (!peer)
        plan.points.push({ id: end, kind: "junction", at: b.at, nets: b.nets });
      const wire = generated("body-wire", b.point);
      plan.wires.push({
        id: wire,
        from: b.point,
        to: end,
        nets: b.nets,
        bends: [],
      });
      dashed.add(wire);
      fallback.push({ body: b, peer, end, wire });
    }
  }
  if (hidden.size) {
    plan.wires = plan.wires.filter((w) => !hidden.has(w.id));
    const active = new Set(plan.wires.flatMap((w) => [w.from, w.to]));
    plan.points = plan.points.filter(
      (p) => p.kind !== "junction" || active.has(p.id),
    );
  }
  return { dashed, hidden, fallback };
}

export function drawMosBodies(
  body: ReturnType<typeof planMosBodies>,
  doc: NativeCell,
  points: Map<string, Position>,
  directions: Map<string, Position>,
) {
  const routes = new Map(doc.routes.map((r) => [r.id, r])),
    junctions = new Map(doc.junctions.map((j) => [j.id, j]));
  for (const id of body.dashed) {
    const route = routes.get(id);
    if (!route) unsupported("Missing planned MOS body route " + id);
    route.presentation = "bulk-dashed";
  }
  let order = nextLabelOrder(doc);
  for (const { body: b, peer, end, wire } of body.fallback) {
    const r = routes.get(wire)!,
      start = points.get(b.point)!,
      out = directions.get(stable([b.instance, "B"]));
    if (!out) unsupported("Cannot locate body direction of " + b.instance);
    const lead: Position = [start[0] + 30 * out[0], start[1] + 30 * out[1]];
    if (!peer) {
      junctions.get(end)!.coordinate = lead;
      const endpoint = r.start as { terminal?: string[]; junction?: string };
      const target = endpoint.junction
        ? { kind: "junction", junctionId: endpoint.junction }
        : {
            kind: "terminal",
            instanceId: endpoint.terminal![0],
            pinName: endpoint.terminal![1],
          };
      const lanes = r.members as Array<{ startMemberId: string }> | undefined;
      const leg = (r.legs as Array<{ id: string }>)[0]!.id,
        netId = b.nets[0]!;
      doc.annotations.push({
        id: generated("body-label", wire),
        kind: "net-label",
        netId,
        bind: {
          kind: "net-name",
          netId,
          ...(lanes
            ? {
                memberEndpoints: lanes.map((m) => ({
                  ...target,
                  memberId: m.startMemberId,
                })),
              }
            : {}),
        },
        order: order++,
        visible: true,
        alignment: "start",
        anchor: {
          kind: "route",
          routeId: wire,
          legId: leg,
          t: 1,
          normalOffset: -10,
          direction: "forward",
          orientation: "horizontal",
          fallbackPosition: {
            x: lead[0] + 10 * out[1],
            y: lead[1] - 10 * out[0],
          },
        },
      });
      continue;
    }
    const at = points.get(peer.point)!,
      axis = directions.get(stable([b.instance, peer.pin]));
    if (!axis) unsupported("Cannot locate body-tie peer " + peer.pin);
    const approach: Position = [at[0] + 10 * axis[0], at[1] + 10 * axis[1]],
      corner = out[0] ? [lead[0], approach[1]] : [approach[0], lead[1]];
    const path = [start, lead, corner, approach, at].filter(
      (p, i, ps) => !i || !same(p, ps[i - 1]!),
    );
    const bends = path.slice(1, -1).filter((p, i) => {
      const a = path[i]!,
        z = path[i + 2]!;
      return !(
        (a[0] === p[0] && p[0] === z[0]) ||
        (a[1] === p[1] && p[1] === z[1])
      );
    });
    r.legs = [
      ...bends.map((coordinate, i) => ({
        id: generated("body-leg", wire, i),
        bend: generated("body-bend", wire, i),
        coordinate,
      })),
      ...(r.legs as unknown[]),
    ];
  }
}
function same(a: number[], b: number[]) {
  return a[0] === b[0] && a[1] === b[1];
}

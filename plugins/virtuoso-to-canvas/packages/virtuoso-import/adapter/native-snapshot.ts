import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runLocal, type CanvasMcp } from "../../canvas-local/index.js";
import {recordCellSource,type SourceBindingRow} from "./source-evidence.js";
import {bindModelLibrary,verifyModelLibrary,externalModelBindings} from "./model-library.js";
import {
  Point,
  readNativeConnectivity,
  stable,
  validateSnapshot,
  z,
  type OperationOptions,
  resolveUserConfig,
  type ResolvedUserConfig,
  type Snapshot,
} from "../core/index.js";
import {
  drawNativeGeometry,
  generated,
  projectPoint,
  unsupported,
  type Position,
  type SourcePin,
  type SourceWire,
  type GeometryReport,
} from "./native-geometry.js";
import { planMosBodies, drawMosBodies, type MosContact } from "./native-bulk.js";
import { convertDesign, type Runtime } from "./index.js";
import {
  convertNativeConnectivity,
  NativeProjectVersionSchema,
  nextLabelOrder,
  type NativePlan,
  type ReadNet,
} from "./native-connectivity.js";

type QuarterTurn = 0 | 90 | 180 | 270;

// Compare the pin-layer polygon body with the master origin (the electrical contact).
// Cadence pin symbols can have text and instance boundaries on different sides.
function portBodyDirection(
  master: Snapshot["symbols"][number] | undefined,
): Position | undefined {
  if (!Array.isArray(master?.shapes)) return;
  const points: Position[] = [];
  for (const shape of master.shapes) {
    if (shape?.layer !== "pin" || shape.type !== "polygon") continue;
    const polygon = z.array(Point).min(3).safeParse(shape.points);
    if (polygon.success) points.push(...polygon.data);
  }
  if (!points.length) return;
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1]);
  const x = Math.min(...xs) + Math.max(...xs),
    y = Math.min(...ys) + Math.max(...ys);
  const epsilon = 1e-9 * Math.max(1, ...xs.map(Math.abs), ...ys.map(Math.abs));
  if (Math.abs(x) > epsilon && Math.abs(y) <= epsilon)
    return [-Math.sign(x), 0];
  if (Math.abs(y) > epsilon && Math.abs(x) <= epsilon)
    return [0, -Math.sign(y)];
}

/** Orient the east-facing native P in the same direction as the OA electrical contact. */
export function nativePortOrientation(
  marker: Snapshot["instances"][number] | undefined,
  master?: Snapshot["symbols"][number],
) {
  const unverified = (reason: string) => ({
    status: "unverified",
    reason,
    rotation: 0 as QuarterTurn,
    mirror: undefined,
    outward: null,
  });
  if (!marker) return unverified("missing-marker");
  let local = portBodyDirection(master),
    basis = "pin-polygon";
  if (!local && marker.library === "basic") {
    if (marker.view === "symbol" && marker.cell === "ipin") local = [1, 0];
    if (marker.view === "symbol" && marker.cell === "opin") local = [-1, 0];
    if (marker.view === "symbolr" && marker.cell === "iopin") local = [1, 0];
    basis = "standard-marker-view";
  }
  if (!local) return unverified("ambiguous-marker-body");
  const transform = marker.transform;
  if (
    transform != null &&
    (!Array.isArray(transform) ||
      stable(transform[0]) !== stable(marker.position) ||
      typeof transform[2] !== "number" ||
      transform[2] <= 0 ||
      (marker.orientation != null && transform[1] !== marker.orientation))
  )
    return unverified("inconsistent-marker-transform");
  const orientation =
    marker.orientation ?? (Array.isArray(transform) ? transform[1] : undefined);
  const match =
    typeof orientation === "string"
      ? /^(?:R(0|90|180|270)|M([XY])(R90)?)$/.exec(orientation)
      : null;
  if (!match) return unverified("unknown-marker-transform");
  const mirrored = Boolean(match[2]);
  let [x, y] = local;
  if (match[2] === "X") y = -y;
  if (match[2] === "Y") x = -x;
  const oaRotation = mirrored ? (match[3] ? 90 : 0) : Number(match[1]);
  for (let a = 0; a < oaRotation; a += 90) [x, y] = [-y, x];
  const outward: Position = [x || 0, -y || 0];
  const screenRotation =
    outward[0] > 0 ? 0 : outward[1] > 0 ? 90 : outward[0] < 0 ? 180 : 270;
  // Portable 'vertical' reflects local x before clockwise page rotation.
  const rotation = ((screenRotation + (mirrored ? 180 : 0)) %
    360) as QuarterTurn;
  return {
    status: "resolved",
    basis,
    sourceOrientation: orientation,
    localOutward: local,
    outward,
    rotation,
    mirror: mirrored ? ("vertical" as const) : undefined,
  };
}

const lanesOf = (members: string[], source: string) => {
  const unique = [...new Set(members)];
  if (unique.length !== 1 && unique.length !== members.length)
    unsupported(
      "Partially repeated lanes at " + source + " require an explicit bus tap",
    );
  return unique;
};

async function upgradeTemplate(project: unknown, canvas: CanvasMcp) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vc-placement-"));
  try {
    const output = path.join(dir, "placed.icproj.json");
    await writeFile(
      path.join(dir, "project.icproj.json"),
      JSON.stringify(project),
    );
    const [reply] = await runLocal(canvas, dir, [
      {
        tool: "export_file",
        args: { artifact: "project", outputPath: output },
      },
    ]);
    if (!reply?.ok)
      unsupported(
        "Canvas could not reopen the mapped source placements: " +
          JSON.stringify(reply?.value),
      );
    return JSON.parse(await readFile(output, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const placedPart = z.looseObject({
  id: z.string(),
  type: z.string(),
  coordinate: Point.nullable(),
  name: z.string().optional(),
});
const placedCell = z.looseObject({
  id: z.string(),
  instances: z.array(placedPart),
  netlist: z.looseObject({ terminals: z.array(z.unknown()) }),
  nets: z.array(z.unknown()),
  annotations: z.array(z.unknown()),
  connectivityEvidence: z.array(z.unknown()),
  connections: z.looseObject({ unrouted: z.array(z.unknown()) }),
  junctions: z.array(z.unknown()),
});

// A vector master pin keeps one pin on its block: the external terminal becomes a
// bus whose members follow the OA member order, shared by every instance of the
// master, and the block's source artwork draws it as one bus pin.
function declareBusTerminals(
  project: any,
  vectorPins: Array<{ instanceId: string; pin: string; members: string[] }>,
  partOf: (sourceId: string) => { id: string; type: string } | undefined,
  mappingBySource: Map<string, Record<string, string>>,
) {
  const memberPins = new Map<string, { pinName: string; memberId: string }>();
  const busMembers = new Map<string, string[]>();
  for (const p of vectorPins) {
    const where = p.instanceId + "." + p.pin;
    const part: any = partOf(p.instanceId);
    const target =
      part?.target ?? project.defaults?.instancesByType?.[part?.type]?.target;
    if (target?.kind !== "external-subcircuit")
      unsupported(
        "Vector master pin " + where + " needs a box or source artwork, which call an external subcircuit",
      );
    const pinName = mappingBySource.get(p.instanceId)?.[p.pin];
    const definition = (project.externalSubcircuitDefinitions ?? []).find(
      (d: { id: string }) => d.id === target.definitionId,
    );
    const terminal = definition?.terminals.find(
      (t: { name: string }) => t.name === pinName,
    );
    if (!pinName || !terminal)
      unsupported("Missing external terminal for vector master pin " + where);
    const members = p.members.map((name, n) => ({
      id: generated("member", definition.id, terminal.id, String(n)),
      name,
    }));
    if (terminal.signal && stable(terminal.signal.members) !== stable(members))
      unsupported(
        "Instances of " + definition.name + " disagree on the members of " + pinName,
      );
    terminal.signal = { members };
    for (const component of project.componentDefinitions ?? []) {
      if (component.circuitBinding?.definitionId !== definition.id) continue;
      for (const row of component.circuitBinding.terminals)
        if (row.terminalId === terminal.id && row.pinName) {
          const drawn = component.symbol.pins.find(
            (x: { name: string }) => x.name === row.pinName,
          );
          if (drawn) drawn.signalMembers = members;
        }
    }
    busMembers.set(stable([p.instanceId, p.pin]), members.map((m) => m.id));
    p.members.forEach((name, n) =>
      memberPins.set(stable([p.instanceId, name]), {
        pinName,
        memberId: members[n]!.id,
      }),
    );
  }
  return { memberPins, busMembers };
}

/** Map each source master once and reconstruct native member nets directly from OA evidence. */
export async function convertNativeSnapshot(
  input: unknown,
  mapping: unknown,
  options: OperationOptions & {
    runtime: Runtime;
    canvas: CanvasMcp;
    scale?: number | "auto";
    presentation?: ResolvedUserConfig["presentation"];
    modelLibrary?:unknown;
  },
) {
  const source = validateSnapshot(input),
    evidence = readNativeConnectivity(source);
  for (const p of source.nativeConnectivity!.pins)
    if (p.members.length === 1 && p.members[0] !== p.pin)
      unsupported(
        "Map aliased master pin " +
          p.instanceId +
          "." +
          p.pin +
          " to an explicit scalar interface before importing",
      );
  const vectorPins = source.nativeConnectivity!.pins.filter(
    (p) => p.members.length > 1,
  );
  const portMarkers = new Set(
    source.terminals.flatMap((t) =>
      t.pins.flatMap((p) => (p.instanceId ? [p.instanceId] : [])),
    ),
  );
  for (const p of evidence.endpoints.filter((p) =>
    portMarkers.has(p.sourceInstance),
  )) {
    if (
      !evidence.ports.some(
        (t) =>
          p.net === t.net &&
          source.terminals.some(
            (s) =>
              s.id === t.sourcePort &&
              s.pins.some((pin) => pin.instanceId === p.sourceInstance),
          ),
      )
    )
      unsupported(
        "Port marker " +
          p.sourceInstance +
          " has an independent terminal; provide a separate interface mapping",
      );
  }
  const layout = structuredClone(source);
  delete layout.nativeConnectivity;
  layout.terminals = [];
  layout.shapes = [];
  layout.nets = [];
  layout.instances = layout.instances.filter((i) => !portMarkers.has(i.id));
  for (const i of layout.instances) {
    i.arrayCount = 1;
    for (const p of i.terminals) p.netId = null;
  }
  const template = await convertDesign(layout, mapping, {
    runtime: options.runtime,
    scale: options.scale,
    signal: options.signal,
    onProgress: options.onProgress,
    allowSymbolOverlap: true,
    allowLabelOverlap: true,
    isolatedPorts: "keep",
  });
  const { scale } = z
    .object({ scale: z.number().finite().positive() })
    .parse(template.report.mapping);
  // A portable schema 87 file carries only the symbols referenced at export.
  // Include the release's standard Cell Pin when upgrading the placement template.
  const portTemplate = generated("port-template", source.source);
  if (source.terminals.length) {
    template.project.documents[0]!.instances.push({
      id: portTemplate,
      symbolId: "port",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    } as (typeof template.project.documents)[number]["instances"][number]);
    const c = template.project.documents[0]!,
      net = generated("port-net", source.source);
    c.nets.push({
      id: net,
      terminals: [{ instanceId: portTemplate, pinName: "P" }],
    });
    c.netlist!.terminals.push({
      id: generated("port-formal", source.source),
      name: "PLACEHOLDER",
      direction: "passive",
      netId: net,
      interfaceInstanceIds: [portTemplate],
    } as NonNullable<typeof c.netlist>["terminals"][number]);
    const defs = template.project.componentDefinitions;
    if (defs && !defs.some((d) => d.symbol.id === "port")) {
      const catalog: Array<{ symbol: { id: string } }> = JSON.parse(
        await readFile(
          path.join(
            options.runtime.root,
            "packages/virtuoso-import/engine/canvas-components.json",
          ),
          "utf8",
        ),
      );
      const port = catalog.find((d) => d.symbol.id === "port");
      if (!port)
        unsupported(
          "Missing standard Cell Pin in the pinned Canvas component catalog",
        );
      defs.push(port);
    }
  }
  const project = await upgradeTemplate(template.project, options.canvas);
  if (!NativeProjectVersionSchema.safeParse(project.schemaVersion).success)
    unsupported(
      `native-convert cannot edit Project schema ${project.schemaVersion} written by Canvas MCP ${options.canvas.version}. ` +
        "Retry the original snapshot with Canvas MCP 0.17.135 and its matching headless bundle.",
    );
  const doc = placedCell.parse(
    project.documents.find(
      (d: { id: string }) => d.id === project.topDocumentId,
    ),
  );
  project.documents = [doc];
  doc.instances = doc.instances.filter((i) => i.id !== portTemplate);
  if (source.terminals.length) {
    doc.netlist.terminals = [];
    doc.nets = [];
    doc.connectivityEvidence = [];
    doc.connections.unrouted = [];
  }
  const byId = new Map(doc.instances.map((i) => [i.id, i]));
  const placements = z
    .array(z.object({ sourceId: z.string(), targetId: z.string() }))
    .parse(template.report.placements);
  const rules = z
    .object({
      rules: z.array(
        z.object({
          instanceId: z.string(),
          pins: z.record(z.string(), z.string()),
        }),
      ),
    })
    .parse(template.report.mapping).rules;
  const bySource = new Map(placements.map((p) => [p.sourceId, p.targetId]));
  const mappingBySource = new Map(rules.map((p) => [p.instanceId, p.pins]));
  const { memberPins, busMembers } = declareBusTerminals(
    project,
    vectorPins,
    (sourceId) => byId.get(bySource.get(sourceId) ?? ""),
    mappingBySource,
  );
  const sourceGroups = new Map(
    evidence.instances.map((g) => [g.id, g.members]),
  );
  const memberIds = new Map<string, string>();
  const bindings:SourceBindingRow[]=[];
  const plan: NativePlan = {
    version: 1,
    documentId: doc.id,
    arrays: [],
    points: [],
    wires: [],
  };
  const names = [...new Set(evidence.nets.flatMap((n) => n.members))];
  const netByName = new Map(
    names.map((name) => [
      name,
      { id: generated("net", name), name, terminals: [] } as ReadNet,
    ]),
  );
  const contacts = new Map<string, string>();
  const pinSources: SourcePin[] = [];
  const mosContacts: MosContact[] = [];
  const bodyContacts = new Set<string>();
  const sourceNets = new Map(evidence.nets.map((n) => [n.id, n.members]));
  const signalIds = (members: string[]) =>
    members.map((n) => netByName.get(n)!.id);
  const key = (p: Position, ns: string[]) => stable([p, ns]);
  for (const i of source.instances.filter((i) => !portMarkers.has(i.id))) {
    const id = bySource.get(i.id),
      part = id && byId.get(id);
    if (!part)
      unsupported(
        "Mapping omits source device " + i.id + "; use a retained symbol",
      );
    const members = sourceGroups.get(i.id)!;
    let groupId: string | undefined;
    if (members.length > 1) {
      groupId = generated("array", i.id);
      const indices = members.map((name) =>
        /^([A-Za-z][A-Za-z0-9_]*)<([0-9]+)>$/.exec(name),
      );
      const prefix = indices[0]?.[1];
      if (!prefix || indices.some((m) => !m || m[1] !== prefix))
        unsupported(
          "Array " +
            i.id +
            " needs one common reference prefix and unsigned member indices",
        );
      const expanded = members.map((member, n) => {
        const memberId = n === 0 ? part.id : generated("part", i.id, member);
        const index = Number(indices[n]![2]);
        if (n === 0) part.name = prefix + index;
        else {
          const copy = structuredClone(part);
          copy.id = memberId;
          copy.coordinate = null;
          copy.name = prefix + index;
          delete copy.labels;
          doc.instances.push(copy);
        }
        memberIds.set(member, memberId);
        return { instanceId: memberId, index };
      });
      plan.arrays.push({ id: groupId, prefix, members: expanded });
    } else memberIds.set(members[0]!, part.id);
    for(const memberName of members) bindings.push({instanceId:memberIds.get(memberName)!,
      sourceInstanceId:i.id,memberName,pinMap:mappingBySource.get(i.id)!});
    for (const t of i.terminals) {
      const target = mappingBySource.get(i.id)?.[t.name];
      if (!target)
        unsupported(
          "Mapping omits " +
            i.id +
            "." +
            t.name +
            "; provide an explicit retained pin",
        );
      pinSources.push({
        instance: i.id,
        pin: t.name,
        target: [part.id, target],
        oa: t.pins.map((p) => p.worldCenter),
      });
      if (!t.netId) continue;
      const ns = lanesOf(sourceNets.get(t.netId)!, i.id + "." + t.name);
      const point = generated("contact", i.id, t.name);
      const bus = busMembers.get(stable([i.id, t.name]));
      if (bus && bus.length !== ns.length)
        unsupported(
          "Bus pin " + i.id + "." + t.name + " needs one distinct Net per member",
        );
      plan.points.push(
        groupId
          ? { id: point, kind: "array-pin", arrayId: groupId, pin: target }
          : bus
            ? { id: point, kind: "bus-pin", instanceId: part.id, pin: target, members: bus }
            : { id: point, kind: "scalar-pin", instanceId: part.id, pin: target },
      );
      const nativeMos = part.type === "nmos" || part.type === "pmos";
      if (nativeMos && target === "B")
        for (const pin of t.pins) bodyContacts.add(stable(pin.worldCenter));
      if (nativeMos && t.pins[0]) {
        mosContacts.push({
          instance: part.id, pin: target, point, nets: signalIds(ns), names: ns,
          at: projectPoint(t.pins[0].worldCenter, scale),
        });
      }
      for (const pin of t.pins) {
        const contact = key(pin.worldCenter, ns);
        // If S/D and B share an OA coordinate, attach the conductor to S/D.
        if (!nativeMos || target !== "B" || !contacts.has(contact))
          contacts.set(contact, point);
      }
    }
  }
  for (const p of evidence.endpoints) {
    if (p.net === null || portMarkers.has(p.sourceInstance)) continue;
    const instanceId = memberIds.get(p.instance)!,
      member = memberPins.get(stable([p.sourceInstance, p.pin]));
    netByName.get(p.net)!.terminals.push(
      member
        ? { instanceId, pinName: member.pinName, memberId: member.memberId }
        : { instanceId, pinName: mappingBySource.get(p.sourceInstance)![p.pin]! },
    );
  }
  let order = nextLabelOrder(doc);
  const portSignals = new Set(evidence.ports.map((p) => p.net));
  for (const n of netByName.values()) {
    // A Cell Pin that no device uses keeps its own Net, anchored on its marker.
    if (!n.terminals.length && !portSignals.has(n.name))
      unsupported(
        "Net " +
          n.name +
          " has no mapped device terminal for its electrical anchor",
      );
    const endpoints = n.terminals.map((t) => ({
      terminal: [t.instanceId, t.pinName],
      ...(t.memberId ? { memberId: t.memberId } : {}),
    }));
    // The Cell Pin, placed later, names and anchors a Net only it uses.
    if (!endpoints.length) continue;
    doc.nets.push({ id: n.id, at: endpoints[0] });
    if (endpoints.length > 1) doc.connections.unrouted.push(endpoints);
    const annotationId = generated("label", n.name);
    doc.annotations.push({
      id: annotationId,
      kind: "net-label",
      netId: n.id,
      bind: { kind: "net-name", netId: n.id },
      order: order++,
      visible: false,
      anchor: { kind: "free", position: { x: 0, y: 0 } },
    });
    doc.connectivityEvidence.push({
      id: generated("claim", n.name),
      kind: "name-claim",
      netId: n.id,
      name: n.name,
      scope: "local",
      owner: { kind: "net-label", annotationId },
    });
  }
  // Virtuoso joins a Cell Pin to its Net by name alone. Its free wire ends, by
  // lane set: each Cell Pin moves onto the nearest one that carries its Net,
  // so the drawing shows where it connects.
  const wireEnds = new Map<string, { at: Position; toward: Position; count: number; ns: string[] }>();
  for (const shape of source.shapes) {
    if (shape.layer !== "wire" || !["line", "path"].includes(shape.type)) continue;
    const points = z.array(Point).min(2).safeParse(shape.points);
    if (!points.success || !shape.netId || !sourceNets.has(shape.netId)) continue;
    const ns = lanesOf(sourceNets.get(shape.netId)!, shape.id);
    // A MOS body tie is not where a Cell Pin belongs.
    const bodyTie = points.data.some((at) => bodyContacts.has(stable(at)));
    points.data.forEach((at, n) => {
      const last = n === points.data.length - 1;
      const k = key(at, ns), row = wireEnds.get(k);
      const toward = points.data[n === 0 ? 1 : n - 1]!;
      const count = n === 0 || last ? (bodyTie ? 2 : 1) : 2;
      wireEnds.set(k, row ? { ...row, count: row.count + count } : { at, toward, ns, count });
    });
  }
  const freeEnds = [...wireEnds].filter(([k, e]) => e.count === 1 && !contacts.has(k));
  const cellPinStubs = new Set<string>(),
    movedPins = new Set<string>();
  const pinStubs: Array<{ point: string; at: Position; toward: Position; ns: string[] }> = [];
  const portGeometry: unknown[] = [];
  for (const t of source.terminals) {
    const rows = evidence.ports.filter((p) => p.sourcePort === t.id);
    if (rows.some((p) => p.port !== p.net))
      unsupported(
        "Port " +
          t.name +
          " uses different internal and formal member names; supply an explicit alias interface",
      );
    const marker = t.pins[0]?.instanceId;
    const occurrence = marker
      ? source.instances.find((i) => i.id === marker)
      : undefined;
    const orientation = nativePortOrientation(
      occurrence,
      source.symbols.find((s) => s.id === occurrence?.symbolId),
    );
    const world = marker ? occurrence?.position : t.pins[0]?.worldCenter;
    if (!world || t.pins.length !== 1)
      unsupported("Port " + t.name + " needs one OA pin location");
    const ns = rows.map((p) => p.net),
      point = generated("port", t.id);
    // A pin a source wire already reaches stays as drawn.
    const near = wireEnds.has(key(world, ns)) ? undefined : freeEnds
      .filter(([k, e]) => stable(e.ns) === stable(ns) && !contacts.has(k))
      .sort(([, a], [, b]) =>
        Math.hypot(a.at[0] - world[0], a.at[1] - world[1]) -
        Math.hypot(b.at[0] - world[0], b.at[1] - world[1]))[0]?.[1];
    // The lead points along the stub, towards the circuit.
    const placed = near ? projectPoint(near.at, scale) : projectPoint(world, scale);
    const lead = near ? projectPoint(near.toward, scale) : null;
    const rotation = lead
      ? lead[0] > placed[0] ? 0 : lead[1] > placed[1] ? 90 : lead[0] < placed[0] ? 180 : 270
      : orientation.rotation;
    const direction =
      t.direction === "inputOutput"
        ? "inout"
        : t.direction === "input" || t.direction === "output"
          ? t.direction
          : "passive";
    plan.points.push({
      id: point,
      kind: "port",
      name: t.name,
      nets: signalIds(ns),
      at: placed,
      direction,
      rotation,
      mirror: near ? undefined : orientation.mirror,
    });
    contacts.set(key(near ? near.at : world, ns), point);
    if (near) {
      movedPins.add(point);
      pinStubs.push({ point, at: near.at, toward: near.toward, ns });
    }
    if(occurrence) bindings.push({instanceId:point,sourceInstanceId:occurrence.id,memberName:occurrence.name,
      pinMap:Object.fromEntries(occurrence.terminals.map(pin=>[pin.name,"P"]))});
    portGeometry.push({
      sourcePort: t.id,
      orientation,
      marker: marker ?? null,
      source: world,
      figureCenter: t.pins[0]!.worldCenter,
      projected: placed,
      placement: near ? "stub" : "source",
      instanceId: point,
    });
  }
  function wireEnd(world: Position, ns: string[]) {
    const k = key(world, ns),
      existing = contacts.get(k);
    if (existing) return existing;
    const id = generated("junction", k);
    plan.points.push({
      id,
      kind: "junction",
      at: projectPoint(world, scale),
      nets: signalIds(ns),
    });
    contacts.set(k, id);
    return id;
  }
  // OA often names one Net on two collinear stubs across a short gap. Join the
  // far stub to the Cell Pin so the Net reads as one line; the pin names both.
  const joinedEnds = new Set<string>();
  for (const pin of pinStubs) {
    const [ux, uy] = [pin.toward[0] - pin.at[0], pin.toward[1] - pin.at[1]];
    const length = Math.hypot(ux, uy);
    const across = freeEnds
      .filter(([k, e]) => stable(e.ns) === stable(pin.ns) && !contacts.has(k))
      .map(([k, e]) => {
        const [vx, vy] = [e.at[0] - pin.at[0], e.at[1] - pin.at[1]];
        return { k, e, gap: Math.hypot(vx, vy), cross: Math.abs(ux * vy - uy * vx) / length, dot: ux * vx + uy * vy };
      })
      .filter((c) => c.cross < 1e-9 && c.dot < 0 && c.gap <= 0.5)
      .sort((a, b) => a.gap - b.gap)[0];
    if (!across) continue;
    const end = wireEnd(across.e.at, pin.ns);
    joinedEnds.add(end);
    plan.wires.push({
      id: generated("pin-join", pin.point),
      from: pin.point,
      to: end,
      nets: signalIds(pin.ns),
      bends: [],
    });
  }
  const physicalPorts = new Set(contacts.values());
  const wireGeometry: SourceWire[] = [];
  for (const shape of source.shapes) {
    if (shape.layer !== "wire" || !["line", "path"].includes(shape.type))
      continue;
    const points = z.array(Point).min(2).safeParse(shape.points);
    if (!points.success || !shape.netId || !sourceNets.has(shape.netId))
      unsupported("Wire " + shape.id + " needs points and a recorded OA Net");
    const ns = lanesOf(sourceNets.get(shape.netId)!, shape.id);
    for (let j = 1; j < points.data.length; j++) {
      const from = wireEnd(points.data[j - 1]!, ns),
        to = wireEnd(points.data[j]!, ns);
      if (from === to)
        unsupported("Wire " + shape.id + " has a zero-length leg");
      const route = generated("wire", shape.id, j);
      if ([from, to].some((e) => movedPins.has(e) || joinedEnds.has(e)))
        cellPinStubs.add(route);
      plan.wires.push({ id: route, from, to, nets: signalIds(ns), bends: [] });
      wireGeometry.push({
        route,
        shape: shape.id,
        leg: j,
        oa: [points.data[j - 1]!, points.data[j]!],
        from,
        to,
        names: ns,
      });
    }
  }
  const mosBodies = planMosBodies(plan, wireGeometry, physicalPorts, mosContacts,
    options.presentation ?? resolveUserConfig().presentation);
  const geometry: GeometryReport = {
    pins: [],
    ports: portGeometry,
    wires: [],
    labels: [],
    omitted: [],
  };
  recordCellSource(project,doc.id,source,bindings,[
    ...doc.instances,...plan.points.filter(p=>p.kind==="port").map(p=>({id:p.id,type:"port"}))
  ]);
  if(options.modelLibrary!==undefined)bindModelLibrary(project,options.modelLibrary);
  const result = await convertNativeConnectivity(
    project,
    plan,
    options.canvas,
    [...netByName.values()],
    {
      inspectInstanceIds: placements.map((p) => p.targetId),
      modelLibrary:options.modelLibrary,
      decorate(cell, points, pins, outward) {
        drawNativeGeometry(
          {
            source,
            scale,
            physicalPorts,
            cellPinStubs,
            pinSources,
            wireGeometry: wireGeometry.filter(w => !mosBodies.hidden.has(w.route)),
            netByName,
            geometry,
          },
          cell,
          points,
          pins,
        );
        drawMosBodies(mosBodies, cell, points, outward);
      },
    },
  );
  if(options.modelLibrary!==undefined)verifyModelLibrary(result.project,options.modelLibrary);
  const reopened = result.project.documents.find(
    (d: { id: string }) => d.id === doc.id,
  );
  for (const port of plan.points.filter((p) => p.kind === "port")) {
    const f = reopened.netlist.terminals.find(
      (t: { interfaceInstanceIds: string[] }) =>
        t.interfaceInstanceIds.includes(port.id),
    );
    const instance = reopened.instances.find(
      (i: { id: string }) => i.id === port.id,
    );
    if (
      !instance ||
      (instance.rotation ?? 0) !== (port.rotation ?? 0) ||
      instance.mirror !== port.mirror
    )
      unsupported(
        "Reopened native port orientation differs from its source: " +
          port.name,
      );
    const actual = f?.signal?.members?.map(
      (m: { netId: string }) => m.netId,
    ) ?? [f?.netId];
    if (
      f?.name !== port.name ||
      f?.direction !== port.direction ||
      stable(actual) !== stable(port.nets)
    )
      unsupported(
        "Reopened native Cell Pin differs from its recorded source: " +
          port.name,
      );
  }
  for (const group of plan.arrays) {
    const reopenedGroup = reopened.instanceGroups?.find(
      (g: { id: string }) => g.id === group.id,
    );
    if (
      !reopenedGroup?.collapsed ||
      stable(reopenedGroup.memberIds) !==
        stable(group.members.map((m) => m.instanceId))
    )
      unsupported(
        "Reopened array differs from its recorded member order: " +
          group.prefix,
      );
  }
  return {
    project: result.project,
    report: {
      ...result.report,
      modelBindings:externalModelBindings(result.project),
      verifiedDeviceEndpoints: [...netByName.values()].reduce(
        (n, row) => n + row.terminals.length,
        0,
      ),
      verifiedPortMembers: evidence.ports.length,
      mosBodies: {
        dashedRoutes: [...mosBodies.dashed],
        hiddenSourceRoutes: [...mosBodies.hidden],
        generatedLocalTies: mosBodies.fallback.filter(f => f.peer).map(f => f.wire),
        generatedNamedStubs: mosBodies.fallback.filter(f => !f.peer).map(f => f.wire),
      },
      sourcePortMarkerPins: evidence.endpoints.filter((p) =>
        portMarkers.has(p.sourceInstance),
      ).length,
      sourceMembers: Object.fromEntries(memberIds),
      representations: template.report.representations,
      scale,
      ...(template.report.scaleFit
        ? { scaleFit: template.report.scaleFit }
        : {}),
      parameterSources: template.report.parameterSources,
      geometry,
      sourceDrawingShapesOmitted: geometry.omitted,
      simulationVerified: false,
    },
  };
}

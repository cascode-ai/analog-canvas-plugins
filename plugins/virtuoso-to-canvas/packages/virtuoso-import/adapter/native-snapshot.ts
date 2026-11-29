import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runLocal, type CanvasMcp } from "../../canvas-local/index.js";
import {
  Point,
  readNativeConnectivity,
  stable,
  validateSnapshot,
  z,
  type OperationOptions,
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
import { convertDesign, type Runtime } from "./index.js";
import {
  convertNativeConnectivity,
  nextLabelOrder,
  type NativePlan,
  type ReadNet,
} from "./native-connectivity.js";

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

/** Map each source master once and reconstruct native member nets directly from OA evidence. */
export async function convertNativeSnapshot(
  input: unknown,
  mapping: unknown,
  options: OperationOptions & {
    runtime: Runtime;
    canvas: CanvasMcp;
    scale?: number;
  },
) {
  const source = validateSnapshot(input),
    evidence = readNativeConnectivity(source),
    scale = options.scale ?? 160;
  if (!Number.isFinite(scale) || scale <= 0)
    unsupported("Scale must be positive and finite");
  for (const p of source.nativeConnectivity!.pins)
    if (p.members.length !== 1 || p.members[0] !== p.pin)
      unsupported(
        "Map vector master pin " +
          p.instanceId +
          "." +
          p.pin +
          " to an explicit scalar interface before importing",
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
    scale,
    signal: options.signal,
    onProgress: options.onProgress,
    allowSymbolOverlap: true,
    allowLabelOverlap: true,
    isolatedPorts: "keep",
  });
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
  if (project.schemaVersion !== 87)
    unsupported("Expected Canvas Project schema 87 for native connectivity");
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
  const sourceGroups = new Map(
    evidence.instances.map((g) => [g.id, g.members]),
  );
  const memberIds = new Map<string, string>();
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
      plan.points.push(
        groupId
          ? { id: point, kind: "array-pin", arrayId: groupId, pin: target }
          : { id: point, kind: "scalar-pin", instanceId: part.id, pin: target },
      );
      for (const pin of t.pins) contacts.set(key(pin.worldCenter, ns), point);
    }
  }
  for (const p of evidence.endpoints) {
    if (p.net === null || portMarkers.has(p.sourceInstance)) continue;
    const instanceId = memberIds.get(p.instance)!,
      pinName = mappingBySource.get(p.sourceInstance)![p.pin]!;
    netByName.get(p.net)!.terminals.push({ instanceId, pinName });
  }
  let order = nextLabelOrder(doc);
  for (const n of netByName.values()) {
    if (!n.terminals.length)
      unsupported(
        "Net " +
          n.name +
          " has no mapped device terminal for its electrical anchor",
      );
    const endpoints = n.terminals.map((t) => ({
      terminal: [t.instanceId, t.pinName],
    }));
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
    const world = marker
      ? source.instances.find((i) => i.id === marker)?.position
      : t.pins[0]?.worldCenter;
    if (!world || t.pins.length !== 1)
      unsupported("Port " + t.name + " needs one OA pin location");
    const ns = rows.map((p) => p.net),
      point = generated("port", t.id);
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
      at: projectPoint(world, scale),
      direction,
    });
    contacts.set(key(world, ns), point);
    portGeometry.push({
      sourcePort: t.id,
      marker: marker ?? null,
      source: world,
      figureCenter: t.pins[0]!.worldCenter,
      projected: projectPoint(world, scale),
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
  const geometry: GeometryReport = {
    pins: [],
    ports: portGeometry,
    wires: [],
    labels: [],
    omitted: [],
  };
  const result = await convertNativeConnectivity(
    project,
    plan,
    options.canvas,
    [...netByName.values()],
    {
      inspectInstanceIds: placements.map((p) => p.targetId),
      decorate(cell, points, pins) {
        drawNativeGeometry(
          {
            source,
            scale,
            physicalPorts,
            pinSources,
            wireGeometry,
            netByName,
            geometry,
          },
          cell,
          points,
          pins,
        );
      },
    },
  );
  const reopened = result.project.documents.find(
    (d: { id: string }) => d.id === doc.id,
  );
  for (const port of plan.points.filter((p) => p.kind === "port")) {
    const f = reopened.netlist.terminals.find(
      (t: { interfaceInstanceIds: string[] }) =>
        t.interfaceInstanceIds.includes(port.id),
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
      verifiedDeviceEndpoints: [...netByName.values()].reduce(
        (n, row) => n + row.terminals.length,
        0,
      ),
      verifiedPortMembers: evidence.ports.length,
      sourcePortMarkerPins: evidence.endpoints.filter((p) =>
        portMarkers.has(p.sourceInstance),
      ).length,
      sourceMembers: Object.fromEntries(memberIds),
      representations: template.report.representations,
      parameterSources: template.report.parameterSources,
      geometry,
      sourceDrawingShapesOmitted: geometry.omitted,
      simulationVerified: false,
    },
  };
}

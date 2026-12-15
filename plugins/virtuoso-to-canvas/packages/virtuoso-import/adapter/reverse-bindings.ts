import { createHash } from "node:crypto";
import { BackendError, stable, validateSnapshot, z } from "../core/index.js";
import { evidenceIdentity, evidencePath } from "./source-evidence.js";

const id = z.string().min(1);
const target = z.looseObject({
  kind: id,
  deviceClass: id.optional(),
  name: id.optional(),
  childDocumentId: id.optional(),
  definitionId: id.optional(),
});
const named = z.looseObject({ name: id });
const parameters = z.record(z.string(), z.unknown());
const display = z.looseObject({
  parameters: parameters.optional(),
  target: target.nullable().optional(),
  rotation: z.number().optional(),
  mirror: z.string().optional(),
});
const occurrence = display.extend({
  id,
  type: id.optional(),
  symbolId: id.optional(),
  name: z.string().nullable().optional(),
  reference: z.string().nullable().optional(),
  coordinate: z.tuple([z.number(), z.number()]).nullable().optional(),
  placement: z
    .looseObject({
      position: z.object({ x: z.number(), y: z.number() }),
      rotation: z.number().optional(),
      mirror: z.string().optional(),
    })
    .optional(),
  netlist: z.looseObject({ binding: target.optional(), parameters: parameters.optional() }).optional(),
});
const port = named.extend({ id, direction: id.optional(), interfaceInstanceIds: z.array(id) });
const document = z.looseObject({
  id,
  name: id,
  instances: z.array(occurrence),
  netlist: z.looseObject({ terminals: z.array(port) }),
  instanceGroups: z.array(z.looseObject({ id, memberIds: z.array(id) })).default([]),
});
const component = z.looseObject({
  symbol: z.looseObject({ id, pins: z.array(named) }),
  electrical: z.object({ deviceClass: id, mosBulkClass: id.optional(), targetPolicy: id.optional() }).optional(),
});
const project = z.looseObject({
  schemaVersion: z.number().int(),
  documents: z.array(document),
  source: z.looseObject({ files: z.array(z.looseObject({ path: id })) }).optional(),
  defaults: z
    .looseObject({ instance: display.optional(), instancesByType: z.record(id, display).optional() })
    .optional(),
  componentDefinitions: z.array(component).default([]),
  externalSubcircuitDefinitions: z
    .array(z.looseObject({ id, name: id, terminals: z.array(named), implementation: z.unknown().optional() }))
    .default([]),
});
const row = z.object({
  instanceId: id,
  sourceInstanceId: id,
  memberName: id,
  pinMap: z.record(id, id),
  canvasIdentity: z.object({ symbolId: id, target: target.nullable(), externalName: id.optional() }).optional(),
});
const envelope = z.object({
  format: z.literal("virtuoso-cell-source-v1"),
  documentId: id,
  snapshot: z.unknown(),
  instances: z.array(row),
});
const content = z.looseObject({
  path: id,
  hash: id,
  content: z.object({ encoding: z.literal("utf-8"), text: z.string() }),
});
function invalid(detail: string): never {
  throw new BackendError("INVALID_SOURCE_EVIDENCE", detail);
}
function index<T>(items: T[], key: (item: T) => string, what: string) {
  const m = new Map<string, T>();
  for (const item of items) {
    const k = key(item);
    if (m.has(k)) invalid("Duplicate " + what + ": " + k);
    m.set(k, item);
  }
  return m;
}

function sourceFiles(p: z.infer<typeof project>) {
  const entries = (p.source?.files ?? [])
    .filter((f) => f.path.startsWith("virtuoso-source/"))
    .map((f) => {
      const file = content.parse(f),
        text = file.content.text;
      if (createHash("sha256").update(text, "utf8").digest("hex") !== file.hash)
        invalid("Source evidence hash mismatch: " + file.path);
      const data = envelope.parse(JSON.parse(text));
      if (file.path !== evidencePath(data.documentId))
        invalid("Source evidence path does not belong to " + data.documentId);
      const snapshot = validateSnapshot(data.snapshot);
      index(data.instances, (r) => stable([r.sourceInstanceId, r.memberName]), "source member");
      return { ...data, snapshot, byId: index(data.instances, (r) => r.instanceId, "source binding") };
    });
  return index(entries, (c) => c.documentId, "Cell source");
}
type FileSource = ReturnType<typeof sourceFiles> extends Map<string, infer S> ? S : never;
type Project = z.infer<typeof project>;
type Document = z.infer<typeof document>;
type Reason =
  | "no-source-binding"
  | "missing-canvas-identity"
  | "external-name-unverified"
  | "canvas-identity-changed"
  | "unknown-source-occurrence"
  | "unknown-source-member"
  | "source-pin-mismatch"
  | "current-interface-unavailable"
  | "current-pin-mismatch"
  | "port-direction-changed";
type Issue = { instanceId: string; reason: Reason };
type CatalogPins = ReadonlyArray<{ id: string; pins: string[] }>;
function resolveDocument(p: Project, d: Document, source: FileSource | undefined, catalog: CatalogPins) {
  const present = index(d.instances, (i) => i.id, "current instance");
  const byType = p.defaults?.instancesByType ?? {};
  const terminals = new Map(
    d.netlist.terminals.flatMap((port) => port.interfaceInstanceIds.map((i) => [i, port] as const)),
  );
  const groups = new Map(d.instanceGroups.flatMap((g) => g.memberIds.map((i) => [i, g.id] as const)));
  const originals = new Map(source?.snapshot.instances.map((i) => [i.id, i]));
  const masters = new Map(source?.snapshot.symbols.map((i) => [i.id, i]));
  const members = new Map(source?.snapshot.nativeConnectivity?.instances.map((i) => [i.id, i.members]));
  const unresolved: Issue[] = [];
  const resolved = d.instances.flatMap((i) => {
    const row = source?.byId.get(i.id);
    function problem(reason: Reason): never[] {
      unresolved.push({ instanceId: i.id, reason });
      return [];
    }
    if (!row) return problem("no-source-binding");
    if (!row.canvasIdentity) return problem("missing-canvas-identity");
    if (row.canvasIdentity.target?.kind === "external-subcircuit" && !row.canvasIdentity.externalName)
      return problem("external-name-unverified");
    const currentIdentity = evidenceIdentity(i, byType, p.externalSubcircuitDefinitions);
    if (stable(currentIdentity) !== stable(row.canvasIdentity)) return problem("canvas-identity-changed");
    const src = originals.get(row.sourceInstanceId);
    if (!src) return problem("unknown-source-occurrence");
    const scalarMembers = members.get(src.id) ?? [src.name];
    if (!scalarMembers.includes(row.memberName)) return problem("unknown-source-member");
    const formal = terminals.get(i.id);
    const originalFormal = source?.snapshot.terminals.find((t) => t.pins.some((pin) => pin.instanceId === src.id));
    const originalDirection = originalFormal?.direction === "inputOutput" ? "inout" : originalFormal?.direction;
    if (formal?.direction && originalDirection && originalDirection !== formal.direction)
      return problem("port-direction-changed");
    const markerWithoutInstTerms = formal && !src.terminals.length && originalFormal;
    const expectedSourcePins = markerWithoutInstTerms
      ? []
      : [...new Set([...(masters.get(src.symbolId)?.terminals ?? []), ...src.terminals].map((t) => t.name))];
    const from = Object.keys(row.pinMap),
      to = Object.values(row.pinMap);
    if (stable([...from].sort()) !== stable(expectedSourcePins.sort()) || new Set(to).size !== to.length)
      return problem("source-pin-mismatch");
    const { symbolId } = currentIdentity,
      binding = row.canvasIdentity.target;
    const definition = p.componentDefinitions.find((c) => c.symbol.id === symbolId);
    const kind = formal
      ? "port"
      : binding?.kind === "subcircuit"
        ? "child-cell"
        : binding?.kind === "external-subcircuit"
          ? "external-subcircuit"
          : "device";
    const external =
      kind === "external-subcircuit"
        ? p.externalSubcircuitDefinitions.find((c) => c.id === binding?.definitionId)
        : undefined;
    const child = kind === "child-cell" ? p.documents.find((c) => c.id === binding?.childDocumentId) : undefined;
    const pins =
      kind === "child-cell"
        ? child?.netlist.terminals
        : kind === "external-subcircuit"
          ? external?.terminals
          : (definition?.symbol.pins ??
            (!p.componentDefinitions.length
              ? catalog.find((c) => c.id === symbolId)?.pins.map((name) => ({ name }))
              : undefined));
    if (!pins) return problem("current-interface-unavailable");
    // An OA formal marker may have no instTerms. Its P contact belongs to the Cell interface.
    if (!(formal && from.length === 0) && stable(pins.map((v) => v.name).sort()) !== stable([...to].sort()))
      return problem("current-pin-mismatch");
    const defaults = byType[symbolId] ?? {};
    const point = i.placement?.position;
    const current = {
      reference: i.name ?? i.reference ?? null,
      symbolId,
      target: binding,
      electrical: definition?.electrical ?? null,
      kind,
      coordinate: i.coordinate !== undefined ? i.coordinate : point ? [point.x, point.y] : null,
      rotation: i.rotation ?? i.placement?.rotation ?? defaults.rotation ?? p.defaults?.instance?.rotation ?? 0,
      mirror: i.mirror ?? i.placement?.mirror ?? defaults.mirror ?? p.defaults?.instance?.mirror ?? "none",
      parameters: i.parameters ?? i.netlist?.parameters ?? defaults.parameters ?? {},
      groupId: groups.get(i.id) ?? null,
      formal: formal ? { id: formal.id, name: formal.name, direction: formal.direction ?? null } : null,
      targetName: child?.name ?? external?.name ?? binding?.name ?? null,
      implementation: external?.implementation ?? null,
    };
    return [
      {
        instanceId: i.id,
        sourceInstanceId: src.id,
        memberName: row.memberName,
        master: { library: src.library, cell: src.cell, view: src.view },
        sourceToCanvasPins: row.pinMap,
        canvasToSourcePins: Object.fromEntries(Object.entries(row.pinMap).map(([a, b]) => [b, a])),
        current,
      },
    ];
  });
  const deleted = (source?.instances ?? [])
    .filter((r) => !present.has(r.instanceId))
    .map(({ instanceId, sourceInstanceId, memberName }) => ({ instanceId, sourceInstanceId, memberName }));
  return { documentId: d.id, cellName: d.name, hasSourceEvidence: !!source, resolved, unresolved, deleted };
}

/** Read checksum-verified OA provenance next to the current Canvas instance. */
export function readReverseBindings(input: unknown, catalog: CatalogPins = []) {
  const p = project.parse(input),
    files = sourceFiles(p);
  const docs = index(p.documents, (d) => d.id, "Project document");
  const documents = p.documents.map((d) => resolveDocument(p, d, files.get(d.id), catalog));
  const orphanedDocuments = [...files.keys()].filter((id) => !docs.has(id));
  return {
    format: "virtuoso-reverse-bindings-v1",
    projectSchemaVersion: p.schemaVersion,
    documents,
    orphanedDocuments,
  };
}

const eda = z.looseObject({
  schema: z.literal("analog-canvas-eda-source-v3"),
  circuits: z
    .array(
      z.looseObject({
        sourceDocumentId: id,
        cellName: id,
        instances: z.array(
          z.looseObject({
            id,
            deviceClass: id,
            kind: id.nullish(),
            sourceTarget: id.nullish(),
            sourceInvocationKind: id.optional(),
            sourceSubcircuit: z
              .looseObject({ kind: id, name: id, definitionId: id.optional(), documentId: id.optional() })
              .optional(),
            nodes: z.array(z.looseObject({ sourcePinName: id, pinName: id })),
            sourceExpandedFrom: z.unknown().optional(),
          }),
        ),
      }),
    )
    .min(1),
});
type BindingReport = ReturnType<typeof readReverseBindings>;
type Resolved = BindingReport["documents"][number]["resolved"][number];

// The device classes the v3 projection writes with their class terminals; a
// subcircuit call is checked against what it calls instead.
const edaClasses = new Set(["mos", "resistor", "capacitor", "inductor", "voltage-source", "current-source"]);
type ProjectedDevice = z.infer<typeof eda>["circuits"][number]["instances"][number];
/** The process-map device canvas-to-virtuoso looks an instance up by. */
function bridgeDeviceKey(projected: ProjectedDevice) {
  if (projected.deviceClass === "mos") return projected.kind;
  if (projected.deviceClass === "subcircuit")
    return projected.sourceSubcircuit && "subcircuit:" + projected.sourceSubcircuit.name;
  return projected.deviceClass;
}
/** A subcircuit call must still call what the Project's instance calls. */
function checkProjectedCall(current: Resolved["current"], projected: ProjectedDevice) {
  const { target, targetName } = current;
  const called = projected.sourceSubcircuit;
  if (projected.kind != null || !called) return "projected-device-class-mismatch";
  const stillCalls =
    called.kind === "external"
      ? target?.kind === "external-subcircuit" &&
        called.definitionId === target.definitionId &&
        called.name === targetName
      : called.kind === "cell" && target?.kind === "subcircuit" && called.documentId === target.childDocumentId;
  if (!stillCalls || projected.sourceTarget !== called.name || projected.sourceInvocationKind !== "subcircuit")
    return "projected-target-mismatch";
}
function checkProjectedDevice(current: Resolved["current"], projected: ProjectedDevice) {
  if (projected.deviceClass === "subcircuit") return checkProjectedCall(current, projected);
  const { symbolId, target, electrical } = current;
  const symbolPolarity = symbolId === "nmos" || symbolId === "pmos" ? symbolId : undefined;
  const symbolClass = symbolPolarity
    ? "mos"
    : symbolId === "pulse-voltage-source"
      ? "voltage-source"
      : edaClasses.has(symbolId)
        ? symbolId
        : undefined;
  const classes = new Set([symbolClass, target?.deviceClass, electrical?.deviceClass].filter((c): c is string => !!c));
  const [expectedClass] = classes;
  if (classes.size !== 1 || !expectedClass || !edaClasses.has(expectedClass)) return "current-device-class-unverified";
  if (projected.deviceClass !== expectedClass) return "projected-device-class-mismatch";
  if (expectedClass === "mos") {
    const polarities = new Set([symbolPolarity, electrical?.mosBulkClass].filter((v): v is string => !!v));
    const [polarity] = polarities;
    if (polarities.size !== 1 || (polarity !== "nmos" && polarity !== "pmos")) return "current-mos-polarity-unverified";
    if (projected.kind !== polarity) return "projected-mos-polarity-mismatch";
  } else if (projected.kind != null) return "projected-device-class-mismatch";
  const subcircuit = target?.kind === "external-subcircuit" || target?.kind === "subcircuit";
  if (expectedClass === "mos" && !subcircuit && target?.kind !== "model") return "current-target-unverified";
  const implicitPrimitive =
    !target &&
    expectedClass !== "mos" &&
    (electrical?.targetPolicy === "builtin" || (!electrical?.targetPolicy && symbolClass));
  if (!subcircuit && target?.kind !== "model" && target?.kind !== "primitive" && !implicitPrimitive)
    return "current-target-unverified";
  const name = subcircuit || target?.kind === "model" ? current.targetName : null;
  if ((subcircuit || target?.kind === "model") && !name) return "current-target-unverified";
  if (projected.sourceTarget !== name || projected.sourceInvocationKind !== (subcircuit ? "subcircuit" : "primitive"))
    return "projected-target-mismatch";
}

/** #2711 selects one master and one pin map per process device key, shared by all Cells. */
export function checkBridgeDeviceKeys(report: BindingReport, input: unknown) {
  const p = eda.parse(input);
  const cells = index(p.circuits, (c) => c.sourceDocumentId, "projected Cell");
  const instances: Array<{
    documentId: string;
    instanceId: string;
    deviceKey: string;
    master: Resolved["master"];
    bridgePins: Record<string, string>;
  }> = [];
  const unresolved: Array<{ documentId: string; instanceId?: string; reason: string }> = [];
  for (const [documentId, cell] of cells) {
    const doc = report.documents.find((d) => d.documentId === documentId);
    // The exporter may choose a gallery or target cell name. The Project
    // document ID and instance IDs carry identity across that rename.
    if (!doc) {
      unresolved.push({ documentId, reason: "projected-cell-mismatch" });
      continue;
    }
    const projected = index(cell.instances, (i) => i.id, "projected instance");
    const bound = new Map(doc.resolved.map((i) => [i.instanceId, i]));
    for (const [instanceId, i] of projected) {
      const b = bound.get(instanceId);
      const deviceKey = bridgeDeviceKey(i);
      if (!b || !deviceKey || i.sourceExpandedFrom) {
        unresolved.push({
          documentId,
          instanceId,
          reason: i.sourceExpandedFrom
            ? "expanded-instance"
            : !b
              ? "no-matching-project-instance"
              : "missing-process-key",
        });
        continue;
      }
      const mismatch = checkProjectedDevice(b.current, i);
      if (mismatch) {
        unresolved.push({ documentId, instanceId, reason: mismatch });
        continue;
      }
      const pins = i.nodes.map((n) => [n.pinName, b.canvasToSourcePins[n.sourcePinName]] as const);
      if (
        pins.some(([, v]) => !v) ||
        new Set(pins.map(([k]) => k)).size !== pins.length ||
        stable(pins.map(([, v]) => v).sort()) !== stable(Object.keys(b.sourceToCanvasPins).sort())
      ) {
        unresolved.push({ documentId, instanceId, reason: "projected-pin-mismatch" });
        continue;
      }
      instances.push({
        documentId,
        instanceId,
        deviceKey,
        master: b.master,
        bridgePins: Object.fromEntries(pins) as Record<string, string>,
      });
    }
    for (const b of doc.resolved)
      if (b.current.kind !== "port" && !projected.has(b.instanceId))
        unresolved.push({ documentId, instanceId: b.instanceId, reason: "not-in-projection" });
    for (const b of doc.unresolved)
      if (!projected.has(b.instanceId))
        unresolved.push({ documentId, instanceId: b.instanceId, reason: "unresolved-project-instance" });
  }
  const byKey = new Map<string, typeof instances>();
  for (const i of instances) {
    const rows = byKey.get(i.deviceKey) ?? [];
    rows.push(i);
    byKey.set(i.deviceKey, rows);
  }
  const conflicts = [...byKey]
    .filter(([, rows]) => new Set(rows.map((r) => stable([r.master, r.bridgePins]))).size > 1)
    .map(([deviceKey, rows]) => ({
      deviceKey,
      instances: rows.map(({ documentId, instanceId }) => ({ documentId, instanceId })),
    }));
  return {
    deviceKeysCompatible: !unresolved.length && !conflicts.length,
    documentIds: [...cells.keys()],
    instances,
    conflicts,
    unresolved,
  };
}

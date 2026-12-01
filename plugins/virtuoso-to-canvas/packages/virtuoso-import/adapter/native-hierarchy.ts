import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {mergeCellSources,rebindSourceIdentity} from "./source-evidence.js";
import path from "node:path";
import os from "node:os";
import {
  runLocal,
  type CanvasMcp,
  type LocalCall,
} from "../../canvas-local/index.js";
import { BackendError, digest, stable, z } from "../core/index.js";
import { NativeProjectVersionSchema } from "./native-connectivity.js";

import {
  ModelSource,
  modelSources,
  checkExperimentReferences,
  addedNetlistErrors,
} from "./hierarchy-guards.js";
const id = z.string().min(1);
export const HierarchyBindingSchema = z.strictObject({
  version: z.literal(1),
  instanceIds: z.array(id).default([]),
  externalDefinitionIds: z.array(id).default([]),
  parentDocumentId: id.optional(),
  requireReadyNetlist: z.boolean().default(false),
});
const terminal = z.looseObject({ id, name: id, direction: id });
const box = z.looseObject({
  minimumBodySize: z
    .object({ width: z.number(), height: z.number() })
    .optional(),
  pinPlacements: z
    .array(z.looseObject({ terminalId: id, side: id, offset: z.number() }))
    .optional(),
});
const component = z.looseObject({
  symbol: z.looseObject({ id }),
  circuitBinding: z
    .looseObject({
      definitionId: id,
      terminals: z.array(
        z.union([
          z.strictObject({ terminalId: id, pinName: id }),
          z.strictObject({ terminalId: id, supply: z.enum(["VDD", "VSS"]) }),
        ]),
      ),
    })
    .optional(),
});
type PinTarget = { pinName: string } | { supply: "VDD" | "VSS" };
interface Artwork {
  symbol: unknown;
  pinMap: Record<string, PinTarget>;
}
const part = z.looseObject({
  id,
  type: id,
  target: z
    .looseObject({
      kind: id,
      definitionId: id.optional(),
      childDocumentId: id.optional(),
    })
    .optional(),
});
const doc = z.looseObject({
  id,
  name: id,
  netlist: z.looseObject({
    name: id,
    terminals: z.array(terminal),
    formalParameters: z.array(z.looseObject({ name: id })).default([]),
  }),
  presentation: z.looseObject({ cellSymbol: box.optional() }),
  instances: z.array(part),
  nets: z.array(z.looseObject({ id })),
});
const project = z.looseObject({
  schemaVersion: NativeProjectVersionSchema,
  id,
  topDocumentId: id,
  documents: z.array(doc),
  symbolLibrary: z.unknown(),
  componentDefinitions: z.array(component),
  modelSources: z.array(ModelSource).optional(),
  externalSubcircuitDefinitions: z
    .array(
      z.looseObject({
        id,
        name: id,
        terminals: z.array(terminal),
        formalParameters: z.array(z.looseObject({ name: id })).default([]),
        presentation: box.optional(),
      }),
    )
    .default([]),
  defaults: z.looseObject({
    instancesByType: z.record(id, z.record(id, z.unknown())).optional(),
  }),
});
type Project = z.infer<typeof project>;
type Cell = z.infer<typeof doc>;
type Box = z.infer<typeof box>;
function invalid(message: string): never {
  throw new BackendError("INVALID_HIERARCHY_BINDING", message);
}
function same(a: unknown, b: unknown) {
  return stable(a) === stable(b);
}
function merge<T>(a: T[], b: T[], key: (a: T) => string, what: string) {
  const known = new Map(a.map((x) => [key(x), x]));
  for (const x of b) {
    const k = key(x),
      old = known.get(k);
    if (old && !same(old, x)) invalid("Conflicting " + what + ": " + k);
    if (!old) {
      known.set(k, x);
      a.push(x);
    }
  }
}
function expanded(input: unknown): Project {
  const p = project.parse(input);
  for (const c of p.documents)
    c.instances = c.instances.map((i) =>
      part.parse({ ...p.defaults.instancesByType?.[i.type], ...i }),
    );
  delete p.defaults.instancesByType;
  return p;
}
async function local(
  canvas: CanvasMcp,
  input: unknown,
  ops: LocalCall[],
  exportProject = false,
) {
  const work = await mkdtemp(path.join(os.tmpdir(), "vc-bind-"));
  try {
    await writeFile(
      path.join(work, "project.icproj.json"),
      JSON.stringify(input),
    );
    const output = path.join(work, "saved.icproj.json");
    const rs = await runLocal(canvas, work, [
      ...ops,
      ...(exportProject
        ? [
            {
              tool: "export_file",
              args: { artifact: "project", outputPath: output },
            },
          ]
        : []),
    ]);
    for (const r of rs)
      if (!r.ok)
        invalid(
          "Canvas " +
            r.tool +
            " refused the binding: " +
            JSON.stringify(r.value),
        );
    return {
      values: rs.slice(0, ops.length).map((r) => r.value),
      project: exportProject
        ? JSON.parse(await readFile(output, "utf8"))
        : undefined,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
function evidenceCalls(p: Project, uses: Map<string, Set<string>>) {
  return p.documents.flatMap((c) => [
    {
      tool: "inspect",
      args: { documentId: c.id, target: { kind: "document" }, detail: "parts" },
    },
    ...c.nets.map((n) => ({
      tool: "inspect",
      args: { documentId: c.id, target: { kind: "net", id: n.id } },
    })),
    ...[...(uses.get(c.id) ?? [])].map((id) => ({
      tool: "inspect",
      args: { documentId: c.id, target: { kind: "object", id } },
    })),
  ]);
}
function readEvidence(
  p: Project,
  uses: Map<string, Set<string>>,
  values: any[],
  members: Map<string, string> = new Map(),
) {
  let pos = 0;
  const nets = new Map<string, string>(),
    landings = new Map<string, unknown>();
  for (const c of p.documents) {
    const summary = values[pos++];
    if (
      !same(
        summary.nets.map((n: { id: string }) => n.id).sort(),
        c.nets.map((n) => n.id).sort(),
      )
    )
      invalid("Ambiguous or missing logical Net in " + c.name);
    for (const n of c.nets) {
      const read = values[pos++];
      if (read.id !== n.id) invalid("Unresolved Net " + c.name + "/" + n.id);
      nets.set(
        stable([c.id, n.id]),
        stable([
          read.name,
          read.terminals
            .map((t: { memberId?: string }) =>
              stable(
                t.memberId && members.has(t.memberId)
                  ? { ...t, memberId: members.get(t.memberId) }
                  : t,
              ),
            )
            .sort(),
        ]),
      );
    }
    for (const id of uses.get(c.id) ?? []) {
      const i = values[pos++];
      for (const pin of i.pins ?? [])
        landings.set(
          stable([c.id, id, pin.name]),
          pin.connection?.gridLanding ?? null,
        );
    }
  }
  return { nets, landings };
}
const netlistCalls = (documentId: string): LocalCall[] =>
  ["spice", "spectre"].map((format) => ({
    tool: "netlist_code",
    args: { documentId, action: "read", format },
  }));
const exportState = z.object({
  format: z.string(),
  status: z.string(),
  diagnostics: z.array(
    z.looseObject({
      code: z.string(),
      severity: z.string(),
      objectIds: z.array(z.string()).optional(),
    }),
  ),
});
function netlists(values: any[]) {
  return values.slice(-2).map((r) => exportState.parse(r.netlist));
}
function circuitName(name: string) {
  if (/^x/i.test(name)) return "X" + name.slice(1);
  return /^[a-z](?=\d|$)/i.test(name) ? "X" + name.slice(1) : "X_" + name;
}
function renameCallers(c: Cell, selected: Set<string>) {
  const claimed = new Map<string, string>();
  const changes: Array<{
    documentId: string;
    instanceId: string;
    from: string;
    to: string;
  }> = [];
  for (const i of c.instances) {
    if (typeof i.name !== "string" || !i.name) {
      if (selected.has(i.id))
        invalid("Selected instance needs a Reference: " + i.id);
      continue;
    }
    const before = i.name,
      after = selected.has(i.id) ? circuitName(before) : before;
    const other = claimed.get(after.toLowerCase());
    if (other)
      invalid(
        "Subcircuit Reference " +
          after +
          " would collide in " +
          c.name +
          ": " +
          other +
          " and " +
          i.id +
          "; give the callers distinct References",
      );
    claimed.set(after.toLowerCase(), i.id);
    if (before !== after) {
      changes.push({
        documentId: c.id,
        instanceId: i.id,
        from: before,
        to: after,
      });
      i.name = after;
    }
  }
  if (Array.isArray(c.instanceGroups))
    for (const group of c.instanceGroups) {
      const members = z.array(id).parse(group.memberIds);
      if (!members.some((id) => selected.has(id))) continue;
      if (!members.every((id) => selected.has(id)))
        invalid("Cannot rebind part of array group " + group.id);
      if (typeof group.referencePrefix === "string")
        group.referencePrefix = circuitName(group.referencePrefix);
    }
  return changes;
}
const cellPortTuples = (c: Cell) =>
  c.netlist.terminals
    .map((t) =>
      stable([
        t.id,
        t.name,
        t.direction,
        t.netId,
        t.signal ?? null,
        t.interfaceInstanceIds,
      ]),
    )
    .sort();
const memberNames = (t: z.infer<typeof terminal>) =>
  z
    .object({ members: z.array(z.looseObject({ id, name: id })) })
    .optional()
    .parse(t.signal)
    ?.members.map((m) => m.name) ?? null;
function interfaceOf(rows: Array<z.infer<typeof terminal>>, where: string) {
  const names = rows.map((t) => t.name);
  if (new Set(names).size !== names.length)
    invalid(where + " must have distinct Cell Pin names");
  return rows
    .map((t) => stable([t.name, t.direction, memberNames(t)]))
    .sort();
}

// Each bus member of a selected external terminal, by ID, to the Cell Pin
// member of the same name (#2728).
function memberMap(
  definitions: Array<{ terminals: Array<z.infer<typeof terminal>> }>,
  root: Cell,
) {
  const map = new Map<string, string>();
  for (const d of definitions)
    for (const t of d.terminals) {
      const from = z
        .object({ members: z.array(z.looseObject({ id, name: id })) })
        .optional()
        .parse(t.signal)?.members;
      if (!from) continue;
      const to = z
        .object({ members: z.array(z.looseObject({ id, name: id })) })
        .parse(root.netlist.terminals.find((c) => c.name === t.name)?.signal)
        .members;
      for (const m of from)
        map.set(
          m.id,
          to.find((c) => c.name === m.name)?.id ??
            invalid("Cell Pin " + t.name + " has no member " + m.name),
        );
    }
  return map;
}

// Callers keep their Nets, routes and No Connects: every member endpoint that
// named an external member names the Cell Pin member of the same name.
function remapMembers(value: unknown, map: Map<string, string>): void {
  if (Array.isArray(value)) return value.forEach((v) => remapMembers(v, map));
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [key, v] of Object.entries(record)) {
    if (
      ["memberId", "startMemberId", "endMemberId"].includes(key) &&
      typeof v === "string" &&
      map.has(v)
    )
      record[key] = map.get(v);
    else remapMembers(v, map);
  }
}

// A portable Project writes symbol points as [x, y]; the Symbol JSON that
// set-cell-symbol-artwork reads writes them as {x, y}.
const pointKeys = new Set(["at", "from", "to", "center", "preferredLanding"]);
function symbolJson(value: unknown, key = ""): unknown {
  const point = (p: unknown) =>
    Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number")
      ? { x: p[0], y: p[1] }
      : symbolJson(p);
  if (Array.isArray(value))
    return key === "points" ? value.map(point) : value.map((v) => symbolJson(v));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      pointKeys.has(k) ? point(v) : symbolJson(v, k),
    ]),
  );
}

// A caller drawn with the master's source artwork keeps it: the child Cell
// takes the same symbol, so every caller pin stays where the source put it.
function callerArtwork(
  parent: Project,
  uses: Map<string, Set<string>>,
  ids: Set<string>,
): Artwork | undefined {
  const found = new Map<string, Artwork>();
  let generated = false;
  for (const c of parent.documents)
    for (const instanceId of uses.get(c.id) ?? []) {
      const type = c.instances.find((i) => i.id === instanceId)!.type;
      const drawn = parent.componentDefinitions.find(
        (d) =>
          d.symbol.id === type &&
          ids.has(d.circuitBinding?.definitionId ?? ""),
      );
      if (!drawn) {
        generated = true;
        continue;
      }
      const binding = drawn.circuitBinding!;
      const terminals = parent.externalSubcircuitDefinitions.find(
        (d) => d.id === binding.definitionId,
      )!.terminals;
      const pinMap: Record<string, PinTarget> = {};
      for (const row of binding.terminals) {
        const { terminalId, ...target } = row;
        const name =
          terminals.find((t) => t.id === terminalId)?.name ??
          invalid("Unknown terminal in symbol " + drawn.symbol.id);
        if ("pinName" in target && target.pinName !== name)
          invalid(
            "Symbol " +
              drawn.symbol.id +
              " draws Cell Pin " +
              name +
              " as pin " +
              target.pinName +
              "; Canvas renames block pins to their Cell Pins",
          );
        pinMap[name] = target;
      }
      const { id: _id, name: _name, ...shape } = drawn.symbol;
      const symbol = structuredClone(drawn.symbol);
      for (const pin of z.array(z.looseObject({})).parse(symbol.pins ?? []))
        delete pin.signalMembers;
      found.set(stable([shape, pinMap]), {
        symbol: symbolJson(symbol),
        pinMap,
      });
    }
  if (found.size + (generated ? 1 : 0) > 1)
    invalid(
      "Callers of the selected masters are drawn with different symbols; bind them to separate child Cells",
    );
  return [...found.values()][0];
}

// Request the release's generated hierarchical block. The real child body is
// merged separately; only its formal interface, layout and artwork affect it.
async function nativeCellSample(
  input: unknown,
  canvas: CanvasMcp,
  symbolLibrary: unknown,
  artwork?: Artwork,
  project?: Project,
) {
  const child = doc.parse(input);
  interfaceOf(child.netlist.terminals, child.name);
  if (project) return sampleFromChildProject(child, project, canvas, artwork);

  function blank(id: string, name: string) {
    return {
      id,
      name,
      revision: 0,
      sourceStatus: "in-sync",
      netlist: { name, terminals: [] as unknown[], formalParameters: [] },
      instances: [] as unknown[],
      nets: [] as unknown[],
      connectivityEvidence: [],
      routes: [],
      junctions: [],
      annotations: [],
      presentation: {
        styleProfileId: "razavi-textbook-v1",
        grid: 10,
        compactness: "normal",
      },
      layoutGroups: [],
      constraints: [],
      noConnects: [],
      drafting: { objects: [] },
    };
  }
  const caller = blank("layout-reference", "layout_reference"),
    stub = blank("layout-child", child.netlist.name);
  stub.name = child.name;
  Object.assign(stub.presentation, {
    grid: child.presentation.grid ?? 10,
    cellSymbol: artwork ? undefined : child.presentation.cellSymbol,
  });
  for (const [n, t] of child.netlist.terminals.entries()) {
    const p = "marker-" + n,
      net = "signal-" + n;
    const marker = child.instances.find(
      (i) =>
        Array.isArray(t.interfaceInstanceIds) &&
        t.interfaceInstanceIds.includes(i.id),
    );
    const at = z.tuple([z.number(), z.number()]).safeParse(marker?.coordinate);
    stub.instances.push({
      id: p,
      symbolId: "port",
      placement: {
        position: {
          x: at.success ? at.data[0] : 120 * n,
          y: at.success ? at.data[1] : 0,
        },
        rotation: 0,
        mirror: "none",
      },
    });
    stub.netlist.terminals.push({
      id: t.id,
      name: t.name,
      direction: t.direction,
      interfaceInstanceIds: [p],
      netId: net,
    });
    stub.nets.push({ id: net, terminals: [{ instanceId: p, pinName: "P" }] });
  }
  const seed = {
    schemaVersion: 48,
    id: "interface-layout",
    name: "interface layout",
    topDocumentId: caller.id,
    structureRevision: 0,
    symbolLibrary,
    source: { entry: null, dialect: "none", sourcePolicy: "copy", files: [] },
    documents: [caller, stub],
    externalSubcircuitDefinitions: [],
    simulationSetups: [],
  };
  const built = await local(
    canvas,
    seed,
    [
      ...(artwork
        ? [
            {
              tool: "circuit_selection",
              args: {
                documentId: stub.id,
                actions: [
                  {
                    kind: "set-cell-symbol-artwork",
                    symbolMode: "custom",
                    artworkText: JSON.stringify(artwork.symbol),
                    pinMap: artwork.pinMap,
                  },
                ],
              },
            },
          ]
        : []),
      {
        tool: "circuit_place",
        args: {
          documentId: caller.id,
          actions: [
            {
              kind: "place-cell",
              childDocumentId: stub.id,
              instanceId: "caller",
              reference: "X1",
              placement: { position: { x: 0, y: 0 } },
            },
          ],
        },
      },
    ],
    true,
  );
  const sample = expanded(built.project),
    parent = sample.documents.find((c) => c.id === caller.id)!;
  const occurrence =
    parent.instances.find((i) => i.id === "caller") ??
    invalid("Canvas did not place the child Cell");
  const definition =
    sample.componentDefinitions.find((c) => c.symbol.id === occurrence.type) ??
    invalid("Canvas did not export its native hierarchical symbol");
  const cellSymbol = sample.documents.find((c) => c.id === stub.id)
    ?.presentation.cellSymbol;
  return { sample, parent, occurrence, definition, cellSymbol };
}

// Place the real Cell when the scalar stub cannot carry its member Nets or artwork.
async function sampleFromChildProject(
  child: Cell,
  project: Project,
  canvas: CanvasMcp,
  artwork?: Artwork,
) {
  const callerId = "layout-reference-" + digest(child.id).slice(0, 16);
  const built = await local(
    canvas,
    project,
    [
      ...(artwork
        ? [
            {
              tool: "circuit_selection",
              args: {
                documentId: child.id,
                actions: [
                  {
                    kind: "set-cell-symbol-artwork",
                    symbolMode: "custom",
                    artworkText: JSON.stringify(artwork.symbol),
                    pinMap: artwork.pinMap,
                  },
                ],
              },
            },
          ]
        : []),
      {
        tool: "apply_actions",
        args: {
          documentId: child.id,
          actions: [
            { kind: "create-cell", id: callerId, name: "layout_" + digest(child.id).slice(0, 12) },
          ],
        },
      },
      {
        tool: "circuit_place",
        args: {
          documentId: callerId,
          actions: [
            {
              kind: "place-cell",
              childDocumentId: child.id,
              instanceId: "caller",
              reference: "X1",
              placement: { position: { x: 0, y: 0 } },
            },
          ],
        },
      },
    ],
    true,
  );
  const sample = expanded(built.project),
    parent =
      sample.documents.find((c) => c.id === callerId) ??
      invalid("Canvas did not create the layout Cell");
  const occurrence =
    parent.instances.find((i) => i.id === "caller") ??
    invalid("Canvas did not place the child Cell");
  const definition =
    sample.componentDefinitions.find((c) => c.symbol.id === occurrence.type) ??
    invalid("Canvas did not export its native hierarchical symbol");
  const cellSymbol = sample.documents.find((c) => c.id === child.id)
    ?.presentation.cellSymbol;
  return { sample, parent, occurrence, definition, cellSymbol };
}

export async function captureNativeCellComponent(
  input: unknown,
  canvas: CanvasMcp,
  symbolLibrary: unknown,
) {
  return (await nativeCellSample(input, canvas, symbolLibrary)).definition;
}

async function reanchorCallers(
  parent: Project,
  uses: Map<string, Set<string>>,
  before: Map<string, unknown>,
  captured: Awaited<ReturnType<typeof nativeCellSample>>,
  canvas: CanvasMcp,
) {
  const probes: Array<{
    id: string;
    doc: Cell;
    instance: z.infer<typeof part>;
    junctions: Array<{
      id: string;
      coordinate: unknown;
      contactAnchor: { instanceId: string; pinName: string };
    }>;
  }> = [];
  for (const c of parent.documents) {
    const junctions = Array.isArray(c.junctions) ? c.junctions : [];
    for (const id of uses.get(c.id) ?? []) {
      const anchored = junctions.filter(
        (j) => j.contactAnchor?.instanceId === id,
      );
      if (!anchored.length) continue;
      const instance = c.instances.find((i) => i.id === id)!;
      if (!Array.isArray(instance.coordinate))
        invalid("Unplaced caller has a physical bus contact: " + id);
      probes.push({
        id: "probe-" + probes.length,
        doc: c,
        instance,
        junctions: anchored,
      });
    }
  }
  const updates: Array<{
    documentId: string;
    junctionId: string;
    instanceId: string;
    pin: string;
    from: unknown;
    to: unknown;
  }> = [];
  if (!probes.length) return updates;
  const grids = [...new Set(probes.map((q) => q.doc.presentation.grid))];
  for (const grid of grids) {
    const group = probes.filter((q) => q.doc.presentation.grid === grid);
    captured.parent.presentation.grid = grid;
    captured.parent.instances = group.map(({ instance, id }, n) => {
      const { labels: _labels, ...sample } = captured.occurrence;
      return {
        ...sample,
        id,
        name: "X" + (n + 1),
        coordinate: instance.coordinate,
        rotation: instance.rotation,
        mirror: instance.mirror,
      };
    });
    const look = await local(
      canvas,
      captured.sample,
      group.map((p) => ({
        tool: "inspect",
        args: {
          documentId: captured.parent.id,
          target: { kind: "object", id: p.id },
        },
      })),
    );
    for (const [n, q] of group.entries())
      for (const j of q.junctions) {
        const pin = j.contactAnchor.pinName,
          old = before.get(stable([q.doc.id, q.instance.id, pin])) as
            { x: number; y: number } | undefined;
        const pos = look.values[n]?.pins?.find(
          (p: { name: string }) => p.name === pin,
        )?.connection?.gridLanding;
        if (!old || !pos || !same(j.coordinate, [old.x, old.y]))
          invalid(
            "Cannot relocate an existing bus junction off its recorded pin landing: " +
              q.doc.id +
              "/" +
              j.id,
          );
        const next = [pos.x, pos.y];
        if (same(j.coordinate, next)) continue;
        updates.push({
          documentId: q.doc.id,
          junctionId: j.id,
          instanceId: q.instance.id,
          pin,
          from: j.coordinate,
          to: next,
        });
        j.coordinate = next;
      }
  }
  return updates;
}

export async function bindChildProject(
  parentInput: unknown,
  childInput: unknown,
  settings: unknown,
  canvas: CanvasMcp,
) {
  const plan = HierarchyBindingSchema.parse(settings),
    parent = expanded(parentInput),
    child = expanded(childInput);
  if (parent.id === child.id)
    invalid("Parent and child must be distinct Projects");
  if (
    !same(parent.symbolLibrary, child.symbolLibrary) ||
    !same(parent.defaults, child.defaults)
  )
    invalid(
      "The Projects use different Canvas symbol libraries or file defaults",
    );
  const root =
    child.documents.find((c) => c.id === child.topDocumentId) ??
    invalid("Missing child root Cell");
  const selected =
    parent.documents.find(
      (c) => c.id === (plan.parentDocumentId ?? parent.topDocumentId),
    ) ?? invalid("Unknown parent Cell");
  const ids = new Set(plan.externalDefinitionIds);
  for (const id of plan.instanceIds) {
    const i = selected.instances.find((i) => i.id === id);
    if (
      !i ||
      i.target?.kind !== "external-subcircuit" ||
      !i.target.definitionId
    )
      invalid("Select an existing external subcircuit instance: " + id);
    ids.add(i.target.definitionId);
  }
  if (!ids.size)
    invalid("Select one or more externalDefinitionIds or instanceIds");
  const allowed = new Set([
    "schemaVersion",
    "id",
    "name",
    "topDocumentId",
    "defaults",
    "documents",
    "componentDefinitions",
    "externalSubcircuitDefinitions",
    "structureRevision",
    "symbolLibrary",
    "source",
    "modelSources",
  ]);
  for (const [key, v] of Object.entries(child)) {
    if (!allowed.has(key) && v !== null && !(Array.isArray(v) && !v.length))
      invalid("Child project-level resource needs an explicit import: " + key);
  }
  parent.source=mergeCellSources(parent.source,child.source,child.documents.map(c=>c.id));
  const sources = modelSources(
    parent.modelSources ?? [],
    child.modelSources ?? [],
    child.documents.map((c) => c.netlist.name),
    z.looseObject({ files: z.unknown() }).safeParse(parent.source).data?.files,
  );
  if (sources.length) parent.modelSources = sources;
  const childIds = new Set(child.documents.map((c) => c.id)),
    names = new Set(parent.documents.map((c) => c.netlist.name.toLowerCase()));
  for (const c of child.documents)
    if (
      parent.documents.some((p) => p.id === c.id) ||
      names.has(c.netlist.name.toLowerCase())
    )
      invalid("Duplicate Cell ID or name: " + c.name);
  const reachable = new Set([root.id]);
  for (const id of reachable) {
    const c =
      child.documents.find((c) => c.id === id) ??
      invalid("Missing child dependency: " + id);
    for (const i of c.instances)
      if (i.target?.kind === "subcircuit" && i.target.childDocumentId)
        reachable.add(i.target.childDocumentId);
  }
  if (reachable.size !== childIds.size)
    invalid("Child Project contains sheets outside its top Cell hierarchy");
  if (
    child.documents.some((c) =>
      c.instances.some(
        (i) =>
          i.target?.kind === "external-subcircuit" &&
          ids.has(i.target.definitionId ?? ""),
      ),
    )
  )
    invalid(
      "Child depends on a selected external master; rebinding it would make a recursive Cell",
    );
  const byName = new Map(root.netlist.terminals.map((t) => [t.name, t.id])),
    ports = interfaceOf(root.netlist.terminals, root.name);
  const uses = new Map<string, Set<string>>();
  const hit = new Set<string>();
  for (const c of parent.documents)
    for (const i of c.instances) {
      const t = i.target;
      if (
        t?.kind !== "external-subcircuit" ||
        !t.definitionId ||
        !ids.has(t.definitionId)
      )
        continue;
      hit.add(t.definitionId);
      if (!uses.has(c.id)) uses.set(c.id, new Set());
      uses.get(c.id)!.add(i.id);
    }
  let presentation: Box | undefined;
  for (const id of ids) {
    const d =
      parent.externalSubcircuitDefinitions.find((d) => d.id === id) ??
      invalid("Unknown external definition: " + id);
    if (!same(ports, interfaceOf(d.terminals, d.name)))
      invalid("Cell Pin names or directions disagree with " + d.name);
    if (!same(d.formalParameters, root.netlist.formalParameters))
      invalid("Formal parameters disagree with " + d.name);
  }
  if (hit.size !== ids.size)
    invalid("One or more selected external masters have no callers");
  const artwork = callerArtwork(parent, uses, ids);
  for (const id of artwork ? [] : ids) {
    const d = parent.externalSubcircuitDefinitions.find((d) => d.id === id)!;
    if (!d.presentation) continue;
    const next = structuredClone(d.presentation),
      pins = new Map(d.terminals.map((t) => [t.id, t.name]));
    for (const row of next.pinPlacements ?? []) {
      const target =
        byName.get(pins.get(row.terminalId) ?? "") ??
        invalid("Unknown box pin on " + d.name);
      row.terminalId = target;
    }
    next.pinPlacements?.sort((a, b) =>
      a.terminalId.localeCompare(b.terminalId),
    );
    if (presentation && !same(presentation, next))
      invalid(
        "Selected external masters have conflicting box layouts: " + d.name,
      );
    presentation = next;
  }

  if (
    presentation &&
    root.presentation.cellSymbol &&
    !same(
      {
        ...root.presentation.cellSymbol,
        pinPlacements: [
          ...(root.presentation.cellSymbol.pinPlacements ?? []),
        ].sort((a, b) => a.terminalId.localeCompare(b.terminalId)),
      },
      presentation,
    )
  )
    invalid("Child Cell already has a conflicting symbol layout");
  const referenceChanges = parent.documents.flatMap((c) =>
    uses.has(c.id) ? renameCallers(c, uses.get(c.id)!) : [],
  );
  checkExperimentReferences(
    parent.simulationFolders,
    referenceChanges.map((r) => r.from),
  );
  const [priorP, priorC] = await Promise.all([
    local(canvas, parentInput, [
      ...evidenceCalls(parent, uses),
      ...netlistCalls(parent.topDocumentId),
    ]),
    local(canvas, childInput, [
      ...evidenceCalls(child, new Map()),
      ...netlistCalls(child.topDocumentId),
    ]),
  ]);
  const members = memberMap(
    parent.externalSubcircuitDefinitions.filter((d) => ids.has(d.id)),
    root,
  );
  const parentEvidence = readEvidence(parent, uses, priorP.values, members),
    childEvidence = readEvidence(child, new Map(), priorC.values);
  const interfaces = new Map(
    [...parent.documents, ...child.documents].map((c) => [
      c.id,
      cellPortTuples(c),
    ]),
  );
  const prior = root.presentation.cellSymbol;
  root.presentation.cellSymbol = presentation ?? prior;
  // Schema 89 artwork can contain pin name orientation, which the schema 48 stub cannot read.
  const hasNewArtwork =
    !artwork && child.schemaVersion >= 89 && prior?.artwork !== undefined;
  const sample = await nativeCellSample(
      root,
      canvas,
      parent.symbolLibrary,
      artwork,
      members.size || hasNewArtwork ? child : undefined,
    ),
    definition = sample.definition;
  if (artwork) {
    if (prior && !same(prior, sample.cellSymbol))
      invalid("Child Cell already has a conflicting symbol layout");
    root.presentation.cellSymbol = sample.cellSymbol;
  }
  const reanchoredJunctions = await reanchorCallers(
    parent,
    uses,
    parentEvidence.landings,
    sample,
    canvas,
  );
  merge(
    parent.componentDefinitions,
    [...child.componentDefinitions, definition],
    (d) => d.symbol.id,
    "component definition",
  );
  merge(
    parent.externalSubcircuitDefinitions,
    child.externalSubcircuitDefinitions,
    (d) => d.id,
    "external definition",
  );
  for (const c of parent.documents) {
    const changes=new Map<string,{before:unknown;after:unknown}>();
    for (const i of c.instances)
      if (uses.get(c.id)?.has(i.id)) {
        const before={...i};
        delete i.variant;
        i.type = definition.symbol.id;
        i.target = { kind: "subcircuit", childDocumentId: root.id };
        changes.set(i.id,{before,after:i});
      }
    if (changes.size) remapMembers(c, members);
    if(changes.size)parent.source=rebindSourceIdentity(parent.source,c.id,changes,parent.externalSubcircuitDefinitions);
  }

  // The combined Project can contain fields that require the child's newer schema.
  if (child.schemaVersion > parent.schemaVersion)
    parent.schemaVersion = child.schemaVersion;
  parent.documents.push(...child.documents);
  const count = [...uses.values()].reduce((n, v) => n + v.size, 0);
  const saved = await local(canvas, parent, [], true);
  const reopened = expanded(saved.project);
  if(!same(parent.source,reopened.source))invalid("Canvas changed retained Cell source evidence");
  for (const c of reopened.documents) {
    if (!same(interfaces.get(c.id), cellPortTuples(c)))
      invalid("Cell Pin declarations changed in " + c.name);
    for (const id of uses.get(c.id) ?? []) {
      const i = c.instances.find((i) => i.id === id);
      if (
        i?.target?.kind !== "subcircuit" ||
        i.target.childDocumentId !== root.id ||
        i.type !== definition.symbol.id
      )
        invalid("Reopened instance no longer calls the imported Cell: " + id);
    }
  }
  for (const r of referenceChanges) {
    const actual = reopened.documents
      .find((c) => c.id === r.documentId)
      ?.instances.find((i) => i.id === r.instanceId)?.name;
    if (actual !== r.to)
      invalid("Reopened subcircuit Reference differs on " + r.instanceId);
  }
  const checked = await local(canvas, saved.project, [
    ...evidenceCalls(reopened, uses),
    ...netlistCalls(reopened.topDocumentId),
  ]);
  const after = readEvidence(reopened, uses, checked.values);
  const beforeExports = [
      ...netlists(priorP.values),
      ...netlists(priorC.values),
    ],
    exports = netlists(checked.values);
  for (const result of exports) {
    const old = beforeExports.filter((n) => n.format === result.format);
    const caused = addedNetlistErrors(
      old.flatMap((n) => n.diagnostics),
      result.diagnostics,
    );
    const badCaller = result.diagnostics.find(
      (d) =>
        d.code === "WRONG_REFERENCE_PREFIX" &&
        (d.objectIds ?? []).some((id) =>
          [...uses.values()].some((u) => u.has(id)),
        ),
    );
    if (badCaller && !caused.includes(badCaller)) caused.push(badCaller);
    if (
      caused.length ||
      (result.status !== "ready" &&
        (plan.requireReadyNetlist || old.every((n) => n.status === "ready")))
    )
      invalid(
        result.format +
          " netlist " +
          result.status +
          " after binding: " +
          JSON.stringify(caused.length ? caused : result.diagnostics),
      );
  }
  for (const update of reanchoredJunctions) {
    const c = reopened.documents.find((c) => c.id === update.documentId),
      j = Array.isArray(c?.junctions)
        ? c.junctions.find((j) => j.id === update.junctionId)
        : null;
    const landing = after.landings.get(
      stable([update.documentId, update.instanceId, update.pin]),
    ) as { x: number; y: number } | undefined;
    if (
      !landing ||
      !same(j?.coordinate, [landing.x, landing.y]) ||
      j?.contactAnchor?.instanceId !== update.instanceId ||
      j?.contactAnchor?.pinName !== update.pin
    )
      invalid(
        "Reopened bus Junction did not stay on the new Cell pin: " +
          update.junctionId,
      );
  }
  if (
    !same(
      [...(reopened.modelSources ?? [])].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
      [...sources].sort((a, b) => a.id.localeCompare(b.id)),
    )
  )
    invalid("Canvas changed one or more retained model source records");
  const expected = new Map([...parentEvidence.nets, ...childEvidence.nets]);
  if (after.nets.size !== expected.size)
    invalid("Logical Net count changed in the merged Project");
  for (const [k, v] of expected)
    if (after.nets.get(k) !== v)
      invalid("Logical Net name or endpoints changed: " + k);
  const moved = [];
  for (const [key, before] of parentEvidence.landings) {
    const position = after.landings.get(key);
    if (!same(before, position))
      moved.push({ pin: JSON.parse(key), before, after: position ?? null });
  }
  if (artwork && moved.length)
    invalid(
      "Canvas moved caller pins drawn with their source symbol: " +
        JSON.stringify(moved.map((m) => m.pin)),
    );
  return {
    project: saved.project,
    report: {
      canvasMcp: canvas.version,
      childDocumentId: root.id,
      childSymbol: artwork ? "caller-artwork" : "cell-block",
      linkedInstances: count,
      referenceChanges,
      reanchoredJunctions,
      netlists: exports,
      callers: Object.fromEntries(
        [...uses].map(([id, instances]) => [id, [...instances]]),
      ),
      modelSourceIds: sources.map((s) => s.id),
      verifiedCells: reopened.documents.length,
      verifiedNets: expected.size,
      movedPinLandings: moved,
    },
  };
}

import {libraryFormat,checkModelExport} from "./model-library.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CanvasRefusedError,
  runLocal,
  type CanvasMcp,
} from "../../canvas-local/index.js";
import { BackendError, digest, stable, z } from "../core/index.js";

export const NativeProjectVersionSchema = z.literal([87, 88, 89, 93]);

const id = z.string().min(1);
const at = z.tuple([z.number().finite(), z.number().finite()]);
const nets = z.array(id).min(1).max(256);
export const NativeConnectivityPlanSchema = z.strictObject({
  version: z.literal(1),
  documentId: id,
  arrays: z
    .array(
      z.strictObject({
        id,
        prefix: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
        members: z
          .array(
            z.strictObject({
              instanceId: id,
              index: z.number().int().nonnegative(),
            }),
          )
          .min(2)
          .max(256),
      }),
    )
    .default([]),
  points: z.array(
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("port"),
        id,
        at,
        name: id,
        direction: z.enum(["input", "output", "inout", "passive"]),
        rotation: z
          .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
          .optional(),
        mirror: z.literal("vertical").optional(),
        nets,
      }),
      z.strictObject({ kind: z.literal("junction"), id, at, nets }),
      z.strictObject({
        kind: z.literal("scalar-pin"),
        id,
        instanceId: id,
        pin: id,
      }),
      z.strictObject({
        kind: z.literal("array-pin"),
        id,
        arrayId: id,
        pin: id,
      }),
      // A bus pin of one part, such as a block's D<7:0>: its existing member
      // endpoints in order, by member ID.
      z.strictObject({
        kind: z.literal("bus-pin"),
        id,
        instanceId: id,
        pin: id,
        members: z.array(id).min(2).max(256),
      }),
    ]),
  ),
  wires: z.array(
    z.strictObject({
      id,
      from: id,
      to: id,
      nets: nets.optional(),
      bends: z.array(at).default([]),
    }),
  ),
});
export type NativePlan = z.infer<typeof NativeConnectivityPlanSchema>;
type Endpoint = ({ terminal: [string, string] } | { junction: string }) & {
  memberId?: string;
};
type Terminal = { instanceId: string; pinName: string; memberId?: string };
export type ReadNet = { id: string; name: string; terminals: Terminal[] };
type NativePoint = {
  endpoint: Endpoint;
  members: Map<string, string | undefined>;
};
const documentSchema = z.looseObject({
  id,
  instances: z.array(
    z.looseObject({
      id,
      type: id,
      name: z.string().optional(),
      labels: z
        .array(
          z.looseObject({
            id,
            bind: z.unknown().optional(),
            order: z.number().optional(),
          }),
        )
        .optional(),
    }),
  ),
  netlist: z.looseObject({
    terminals: z.array(z.looseObject({ id, name: id })),
  }),
  nets: z.array(z.looseObject({ id, at: z.unknown() })),
  instanceGroups: z
    .array(z.looseObject({ id, memberIds: z.array(id) }))
    .optional(),
  annotations: z
    .array(z.looseObject({ id, order: z.number().optional() }))
    .default([]),
  junctions: z.array(z.looseObject({ id })),
  routes: z.array(z.looseObject({ id })),
  connections: z.looseObject({ unrouted: z.array(z.array(z.unknown())) }),
});
const projectSchema = z.looseObject({
  schemaVersion: NativeProjectVersionSchema,
  topDocumentId: id,
  documents: z.array(documentSchema),
});
export type NativeCell = z.infer<typeof documentSchema>;
export function nextLabelOrder(doc: {
  annotations?: unknown;
  instances: Array<Record<string, unknown>>;
}) {
  const labels = [
    ...(Array.isArray(doc.annotations) ? doc.annotations : []),
    ...doc.instances.flatMap((p) => (Array.isArray(p.labels) ? p.labels : [])),
  ];
  return labels.reduce(
    (next: number, label) =>
      Math.max(next, Number.isInteger(label.order) ? label.order + 1 : 0),
    0,
  );
}
function invalid(message: string): never {
  throw new BackendError("INVALID_NATIVE_CONNECTIVITY", message);
}
function distinct<T>(values: T[], description: string) {
  if (new Set(values).size !== values.length)
    invalid("Duplicate " + description);
}
function assemble(
  doc: NativeCell,
  plan: NativePlan,
  before: ReadNet[],
  gridLandings: Map<string, [number, number]>,
  contactPoints: Map<string, [number, number]>,
) {
  const parts = new Map(doc.instances.map((i) => [i.id, i]));
  const grouped = new Set(doc.instanceGroups?.flatMap((g) => g.memberIds));
  const groupMembers = new Map<string, string[]>();
  const existingLabels = [
    ...doc.instances.flatMap((i) => i.labels ?? []),
    ...(doc.annotations ?? []),
  ];
  let labelOrder = nextLabelOrder(doc);
  const allocated = new Set(
    [
      ...doc.instances,
      ...existingLabels,
      ...doc.netlist.terminals,
      ...doc.junctions,
      ...doc.routes,
      ...(doc.instanceGroups ?? []),
      ...doc.nets,
    ].map((x) => x.id),
  );
  function reserve(value: string) {
    if (allocated.has(value)) invalid("ID already in use: " + value);
    allocated.add(value);
    return value;
  }
  for (const group of plan.arrays) {
    const ids = group.members.map((m) => m.instanceId),
      step = group.members[1]!.index - group.members[0]!.index;
    if (
      Math.abs(step) !== 1 ||
      group.members.some(
        (m, i) => m.index !== group.members[0]!.index + i * step,
      )
    )
      invalid(
        "Array indices must be contiguous in declaration order: " + group.id,
      );
    for (const m of group.members) {
      const part = parts.get(m.instanceId);
      if (
        !part ||
        grouped.has(m.instanceId) ||
        part.type === "port" ||
        part.type !== parts.get(ids[0]!)?.type
      )
        invalid(
          "Array member is missing, grouped, or has a different symbol: " +
            m.instanceId,
        );
      if (m.instanceId === ids[0] && !Array.isArray(part.coordinate))
        invalid("Place the array leader: " + m.instanceId);
      part.name = group.prefix + m.index;
      grouped.add(m.instanceId);
    }
    (doc.instanceGroups ??= []).push({
      id: reserve(group.id),
      collapsed: true,
      memberIds: ids,
      referencePrefix: group.prefix,
    });
    const leader = parts.get(ids[0]!)!;
    if (!leader.labels?.some((label) => label.bind === "name")) {
      const [x, y] = leader.coordinate as [number, number];
      (leader.labels ??= []).push({
        id: reserve("array-label-" + digest(group.id).slice(0, 20)),
        kind: "instance-label",
        bind: "name",
        order: labelOrder++,
        alignment: "start",
        anchor: { offset: [20, -30], fallback: [x + 20, y - 30] },
      });
    }
    groupMembers.set(group.id, ids);
  }
  distinct(
    doc.instances
      .filter((p) => p.name && p.type !== "port")
      .map((p) => p.name!.toLowerCase()),
    "instance reference",
  );
  const byNet = new Map(before.map((n) => [n.id, n]));
  const anchors = new Map(doc.nets.map((n) => [n.id, n.at]));
  const owner = new Map(
    before.flatMap((n) =>
      n.terminals.map(
        (t) =>
          [
            stable([t.instanceId, t.pinName, t.memberId ?? null]),
            n.id,
          ] as const,
      ),
    ),
  );
  const points = new Map<string, NativePoint>();
  const added = new Map<string, Terminal[]>();
  for (const p of plan.points) {
    reserve(p.id);
    let netIds: string[], endpoint: Endpoint;
    let anchored: { instanceId: string; pinName: string } | undefined;
    if (p.kind === "scalar-pin") {
      const net =
        owner.get(stable([p.instanceId, p.pin, null])) ??
        invalid("Missing scalar endpoint: " + p.instanceId + "." + p.pin);
      points.set(p.id, {
        endpoint: { terminal: [p.instanceId, p.pin] },
        members: new Map([[net, undefined]]),
      });
      continue;
    }
    if (p.kind === "bus-pin") {
      const lanes = p.members.map(
        (memberId) =>
          [
            owner.get(stable([p.instanceId, p.pin, memberId])) ??
              invalid(
                "Missing bus member endpoint: " +
                  p.instanceId +
                  "." +
                  p.pin +
                  "/" +
                  memberId,
              ),
            memberId,
          ] as const,
      );
      distinct(
        lanes.map(([net]) => net),
        "lane in " + p.id,
      );
      points.set(p.id, {
        endpoint: { terminal: [p.instanceId, p.pin] },
        members: new Map(lanes),
      });
      continue;
    }
    if (p.kind === "array-pin") {
      const ids =
        groupMembers.get(p.arrayId) ?? invalid("Unknown array: " + p.arrayId);
      netIds = ids.map(
        (i) =>
          owner.get(stable([i, p.pin, null])) ??
          invalid("Missing scalar endpoint: " + i + "." + p.pin),
      );
      anchored = { instanceId: ids[0]!, pinName: p.pin };
      if (new Set(netIds).size === 1) {
        points.set(p.id, {
          endpoint: { terminal: [ids[0]!, p.pin] },
          members: new Map([[netIds[0]!, undefined]]),
        });
        continue;
      }
    } else netIds = p.nets;
    distinct(netIds, "lane in " + p.id);
    const lanes = netIds.map((netId, i) => {
      const net = byNet.get(netId) ?? invalid("Unknown scalar Net: " + netId);
      if (!anchors.get(netId) && (p.kind !== "port" || net.terminals.length))
        invalid("Net has no existing electrical anchor: " + netId);
      return {
        id: "member-" + digest([p.id, i]).slice(0, 20),
        name: net.name,
        netId,
      };
    });
    const first = lanes[0]!,
      vector = lanes.length > 1;
    if (p.kind === "port") {
      if (!vector && p.name !== first.name)
        invalid("Scalar port must name its Net: " + p.name);
      const terminalId = reserve("terminal-" + digest(p.id).slice(0, 20));
      // A pin whose lead runs vertically reads its name along the lead, beyond
      // the circle, so pins on neighbouring stubs keep their names apart.
      const up = p.rotation === 90,
        down = p.rotation === 270;
      const offset: [number, number] = up ? [16, -15] : down ? [16, 15] : [-10, -10];
      doc.instances.push({
        id: p.id,
        type: "port",
        coordinate: p.at,
        ...(p.rotation ? { rotation: p.rotation } : {}),
        ...(p.mirror ? { mirror: p.mirror } : {}),
        labels: [
          {
            id: reserve("label-" + digest(p.id).slice(0, 20)),
            kind: "instance-label",
            order: labelOrder++,
            alignment: up ? "start" : "end",
            ...(up || down ? { rotation: 270 } : {}),
            bind: { kind: "cell-terminal-name", terminalId },
            anchor: {
              offset,
              fallback: [p.at[0] + offset[0], p.at[1] + offset[1]],
            },
          },
        ],
      });
      doc.netlist.terminals.push({
        id: terminalId,
        name: p.name,
        direction: p.direction,
        netId: first.netId,
        interfaceInstanceIds: [p.id],
        ...(vector ? { signal: { expression: p.name, members: lanes } } : {}),
      });
      endpoint = { terminal: [p.id, "P"] };
      for (const lane of lanes)
        if (!anchors.get(lane.netId)) {
          // An unused Cell Pin: its marker is its Net's only endpoint.
          const at = { ...endpoint, ...(vector ? { memberId: lane.id } : {}) };
          doc.nets.push({ id: lane.netId, at });
          anchors.set(lane.netId, at);
        }
      for (const lane of lanes) {
        const terminals = added.get(lane.netId) ?? [];
        terminals.push({
          instanceId: p.id,
          pinName: "P",
          ...(vector ? { memberId: lane.id } : {}),
        });
        added.set(lane.netId, terminals);
      }
    } else {
      const coordinate =
        p.kind === "array-pin"
          ? (gridLandings.get(stable([anchored!.instanceId, p.pin])) ??
            invalid("Canvas cannot locate array pin " + p.pin))
          : p.at;
      doc.junctions.push({
        id: p.id,
        coordinate,
        role: "route-anchor",
        ...(vector ? { members: lanes.map(({ id }) => ({ id })) } : {}),
        ...(anchored ? { contactAnchor: anchored } : {}),
      });
      endpoint = { junction: p.id };
    }
    for (const l of lanes)
      if (p.kind !== "port" || byNet.get(l.netId)!.terminals.length)
        doc.connections.unrouted.push([
        anchors.get(l.netId),
        { ...endpoint, ...(vector ? { memberId: l.id } : {}) },
      ]);
    points.set(p.id, {
      endpoint,
      members: new Map(lanes.map((l) => [l.netId, vector ? l.id : undefined])),
    });
  }
  for (const wire of plan.wires) {
    const a =
      points.get(wire.from) ?? invalid("Unknown wire start: " + wire.from);
    const b = points.get(wire.to) ?? invalid("Unknown wire end: " + wire.to);
    const selected = wire.nets ?? [...a.members.keys()];
    distinct(selected, "wire lane: " + wire.id);
    for (const n of selected)
      if (!a.members.has(n) || !b.members.has(n))
        invalid("Wire " + wire.id + " has an unmatched Net " + n);
    const vector = selected.length > 1,
      first = selected[0]!;
    const start = {
      ...a.endpoint,
      ...(!vector && a.members.get(first)
        ? { memberId: a.members.get(first) }
        : {}),
    };
    const end = {
      ...b.endpoint,
      ...(!vector && b.members.get(first)
        ? { memberId: b.members.get(first) }
        : {}),
    };
    const leg = (index: number) =>
      reserve("leg-" + digest([wire.id, index]).slice(0, 20));
    doc.routes.push({
      id: reserve(wire.id),
      start,
      legs: [
        ...wire.bends.map((coordinate, i) => ({
          id: leg(i),
          bend: reserve("bend-" + digest([wire.id, i]).slice(0, 20)),
          coordinate,
        })),
        { id: leg(wire.bends.length), ...end },
      ],
      ...(vector
        ? {
            members: selected.map((n, i) => ({
              id: "lane-" + digest([wire.id, i]).slice(0, 20),
              startMemberId: a.members.get(n),
              endMemberId: b.members.get(n),
            })),
          }
        : {}),
    });
  }
  const pointCoordinates = new Map<string, [number, number]>();
  for (const p of plan.points) {
    const instance =
      p.kind === "scalar-pin" || p.kind === "bus-pin"
        ? p.instanceId
        : p.kind === "array-pin"
          ? groupMembers.get(p.arrayId)![0]
          : undefined;
    const xy = "at" in p ? p.at : contactPoints.get(stable([instance, p.pin]));
    if (xy) pointCoordinates.set(p.id, xy);
  }
  return { added, pointCoordinates };
}

/** Add native array and bus geometry to verified scalar connectivity in a portable Project. */
export async function convertNativeConnectivity(
  input: unknown,
  settings: unknown,
  canvas: CanvasMcp,
  expectedScalarNets?: ReadNet[],
  geometry?: {
    modelLibrary?:unknown;
    inspectInstanceIds: string[];
    decorate: (
      doc: NativeCell,
      points: Map<string, [number, number]>,
      pins: Map<string, [number, number]>,
      outward: Map<string, [number, number]>,
    ) => void;
  },
) {
  const project = projectSchema.parse(input);
  const parsed = NativeConnectivityPlanSchema.safeParse(settings);
  if (!parsed.success) {
    throw new BackendError(
      "INVALID_NATIVE_CONNECTIVITY",
      "Invalid native connectivity plan",
      parsed.error.issues,
    );
  }
  const plan = parsed.data;
  const doc = project.documents.find((d) => d.id === plan.documentId);
  if (!doc || doc.id !== project.topDocumentId)
    invalid("Expected the top-level Cell: " + plan.documentId);
  const work = await mkdtemp(path.join(os.tmpdir(), "vc-native-"));
  const file = path.join(work, "project.icproj.json"),
    out = path.join(work, "canonical.icproj.json");
  const inspect = async (): Promise<ReadNet[]> => {
    const calls = doc.nets.map(({ id }) => ({
      tool: "inspect",
      args: { documentId: doc.id, target: { kind: "net", id } },
    }));
    const [summary, ...results] = await runLocal(canvas, work, [
      {
        tool: "inspect",
        args: {
          documentId: doc.id,
          target: { kind: "document" },
          detail: "parts",
        },
      },
      ...calls,
    ]);
    if (
      !summary?.ok ||
      stable(summary.value.nets.map((n: ReadNet) => n.id).sort()) !==
        stable(doc.nets.map((n) => n.id).sort())
    )
      invalid(
        "Expected the declared Net identities to match Canvas logical Nets",
      );
    return results.map((r, i) => {
      if (!r.ok || r.value.id !== doc.nets[i]!.id)
        invalid("Cannot resolve unambiguous scalar Net " + doc.nets[i]!.id);
      return r.value as ReadNet;
    });
  };
  try {
    await writeFile(file, JSON.stringify(project));
    const before = await inspect();
    if (expectedScalarNets) {
      const signature = (rows: ReadNet[]) =>
        rows
          .map((n) =>
            stable([
              n.id,
              n.name,
              n.terminals
                .map((t) =>
                  stable([t.instanceId, t.pinName, t.memberId ?? null]),
                )
                .sort(),
            ]),
          )
          .sort();
      const anchored = expectedScalarNets.filter((n) => n.terminals.length);
      if (stable(signature(before)) !== stable(signature(anchored)))
        invalid(
          "Canvas scalar Net names or terminal memberships differ from the supplied source",
        );
    }
    const gridLandings = new Map<string, [number, number]>();
    const contactPoints = new Map<string, [number, number]>();
    const outward = new Map<string, [number, number]>();
    const leaders = [
      ...new Set([
        ...plan.arrays.map((g) => g.members[0]!.instanceId),
        ...(geometry?.inspectInstanceIds ?? []),
      ]),
    ];
    if (leaders.length) {
      const results = await runLocal(
        canvas,
        work,
        leaders.map((id) => ({
          tool: "inspect",
          args: { documentId: doc.id, target: { kind: "object", id } },
        })),
      );
      for (const [i, r] of results.entries()) {
        if (!r.ok || !Array.isArray(r.value.pins))
          invalid("Cannot inspect array leader " + leaders[i]);
        for (const pin of r.value.pins) {
          const key = stable([leaders[i], pin.name]);
          const {gridLanding, contactPoint, outward: direction} = pin.connection ?? {};
          if (gridLanding) gridLandings.set(key, [gridLanding.x, gridLanding.y]);
          if (contactPoint) contactPoints.set(key, [contactPoint.x, contactPoint.y]);
          if (direction) outward.set(key, [direction.x, direction.y]);
        }
      }
    }
    // Nets that only a new Cell Pin uses exist once the plan places it.
    const nets = [
      ...before,
      ...(expectedScalarNets ?? []).filter((n) => !n.terminals.length),
    ];
    const { added, pointCoordinates } = assemble(
      doc,
      plan,
      nets,
      gridLandings,
      contactPoints,
    );
    geometry?.decorate(doc, pointCoordinates, contactPoints, outward);
    await writeFile(file, JSON.stringify(project));
    const [exported] = await runLocal(canvas, work, [
      { tool: "export_file", args: { artifact: "project", outputPath: out } },
    ]);
    if (!exported?.ok)
      invalid(
        "Canvas refused the native Project: " + JSON.stringify(exported?.value),
      );
    const bytes = await readFile(out);
    await writeFile(file, bytes);
    const after = await inspect();
    let modelCheck;
    if(geometry?.modelLibrary!==undefined){
      const [reply]=await runLocal(canvas,work,[{tool:"netlist_code",args:{action:"read",format:libraryFormat(geometry.modelLibrary),documentId:doc.id}}]);
      if(!reply?.ok)invalid("Canvas could not export the model library netlist");
      modelCheck=checkModelExport(z.looseObject({netlist:z.unknown()}).parse(reply.value).netlist);
    }
    for (const n of nets) {
      const expected = [...n.terminals, ...(added.get(n.id) ?? [])]
        .map((t) => stable(t))
        .sort();
      const actual = after.find((a) => a.id === n.id);
      if (
        !actual ||
        n.name !== actual.name ||
        stable(expected) !==
          stable(actual.terminals.map((t) => stable(t)).sort())
      )
        invalid("Scalar connectivity changed on Net " + n.id);
    }
    return {
      project: JSON.parse(bytes.toString("utf8")),
      report: {
        canvasMcp: canvas.version,
        ...(modelCheck?{modelCheck}:{}),
        verifiedNets: nets.length,
        sourceTerminals: before.reduce((sum, n) => sum + n.terminals.length, 0),
        arrays: plan.arrays.length,
        wires: plan.wires.length,
      },
    };
  } catch (error) {
    if (error instanceof CanvasRefusedError) invalid(error.message);
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

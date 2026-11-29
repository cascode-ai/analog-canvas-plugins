import { BackendError } from "./contracts.js";
import { stable, validateSnapshot } from "./index.js";

function mismatch(message: string): never {
  throw new BackendError("NATIVE_EVIDENCE_MISMATCH", message);
}

function indexRows<T>(
  rows: T[],
  key: (row: T) => string,
  expected: string[],
  kind: string,
) {
  const byKey = new Map(rows.map((r) => [key(r), r]));
  if (
    byKey.size !== rows.length ||
    stable([...byKey.keys()].sort()) !== stable([...expected].sort())
  ) {
    mismatch(
      "Missing, extra or duplicate " + kind + " in native member evidence",
    );
  }
  return byKey;
}

/** Resolve recorded OA offsets and check them against signal-owned terminal backlinks. */
export function readNativeConnectivity(input: unknown) {
  const source = validateSnapshot(input),
    e = source.nativeConnectivity;
  if (!e)
    throw new BackendError(
      "NATIVE_EVIDENCE_MISSING",
      "Re-export with native member evidence enabled",
    );
  const instances = indexRows(
    e.instances,
    (r) => r.id,
    source.instances.map((r) => r.id),
    "instance",
  );
  const nets = indexRows(
    e.nets,
    (r) => r.id,
    source.nets.map((r) => r.id),
    "net",
  );
  const ports = indexRows(
    e.ports,
    (r) => r.id,
    source.terminals.map((r) => r.id),
    "port",
  );
  const pinKey = (instance: string, pin: string) => stable([instance, pin]);
  const pins = indexRows(
    e.pins,
    (r) => pinKey(r.instanceId, r.pin),
    source.instances.flatMap((i) =>
      i.terminals.map((t) => pinKey(i.id, t.name)),
    ),
    "instance pin",
  );
  for (const n of source.nets) {
    const row = nets.get(n.id)!;
    if (
      !row.members.length ||
      (typeof n.numBits === "number" && row.members.length !== n.numBits) ||
      stable(row.members) !== stable(row.signalNames)
    )
      mismatch("Net member order or width differs: " + n.id);
  }
  const allSignals = [...new Set(e.nets.flatMap((n) => n.members))];
  indexRows(e.signals, (s) => s.name, allSignals, "scalar signal");
  const forwardPins: string[] = [],
    forwardPorts: string[] = [];
  const endpoints: {
    sourceInstance: string;
    instance: string;
    pin: string;
    net: string | null;
    sourceNet: string | null;
  }[] = [];
  const seenInstances = new Set<string>();
  for (const i of source.instances) {
    const members = instances.get(i.id)!.members;
    if (
      !members.length ||
      (typeof i.arrayCount === "number" && members.length !== i.arrayCount)
    )
      mismatch("Instance width differs: " + i.id);
    for (const member of members) {
      if (seenInstances.has(member))
        mismatch("Duplicate scalar instance: " + member);
      seenInstances.add(member);
    }
    const scalarPins = new Set<string>();
    for (const t of i.terminals) {
      const row = pins.get(pinKey(i.id, t.name))!;
      if (!row.members.length || row.members.length !== row.masterWidth)
        mismatch("Master terminal width differs: " + i.id + "." + t.name);
      if (row.members.length > 1 && members.length > 1)
        throw new BackendError(
          "NATIVE_MEMBER_LAYOUT_UNSUPPORTED",
          "Array of vector master pins requires a member-to-member correspondence: " +
            i.id +
            "." +
            t.name,
        );
      const width = members.length * row.members.length;
      const connected = t.netId !== null ? nets.get(t.netId)!.members : null;
      if (
        connected &&
        (!row.widthOK || row.width !== width || connected.length !== width)
      )
        mismatch("Connected terminal width differs: " + i.id + "." + t.name);
      for (let offset = 0; offset < width; offset++) {
        const instance = members[members.length === 1 ? 0 : offset]!,
          pin = row.members[row.members.length === 1 ? 0 : offset]!;
        const id = pinKey(instance, pin);
        if (scalarPins.has(id))
          mismatch("Duplicate scalar instance pin: " + instance + "." + pin);
        scalarPins.add(id);
        const net = connected?.[offset] ?? null;
        endpoints.push({
          sourceInstance: i.id,
          instance,
          pin,
          net,
          sourceNet: t.netId,
        });
        if (net !== null) forwardPins.push(stable([net, i.id, t.name, offset]));
      }
    }
  }
  const seenPorts = new Set<string>();
  const scalarPorts = source.terminals.flatMap((t) => {
    const row = ports.get(t.id)!,
      connected = nets.get(t.netId)!.members;
    if (
      !row.members.length ||
      row.width !== row.members.length ||
      connected.length !== row.members.length
    )
      mismatch("Top terminal width differs: " + t.id);
    return row.members.map((port, offset) => {
      if (seenPorts.has(port)) mismatch("Duplicate scalar port: " + port);
      seenPorts.add(port);
      const net = connected[offset]!;
      forwardPorts.push(stable([net, t.id, offset]));
      return {
        sourcePort: t.id,
        port,
        net,
        direction: typeof t.direction === "string" ? t.direction : null,
      };
    });
  });
  const backPins = e.signals.flatMap((s) =>
    s.pins.map((p) => stable([s.name, p.instanceId, p.pin, p.offset])),
  );
  const backPorts = e.signals.flatMap((s) =>
    s.ports.map((p) => stable([s.name, p.id, p.offset])),
  );
  if (stable(forwardPins.sort()) !== stable(backPins.sort()))
    mismatch("Forward pin membership differs from OA signal backlinks");
  if (stable(forwardPorts.sort()) !== stable(backPorts.sort()))
    mismatch("Forward port membership differs from OA signal backlinks");
  return {
    version: 1 as const,
    instances: e.instances,
    nets: e.nets.map(({ id, members }) => ({ id, members })),
    endpoints,
    ports: scalarPorts,
  };
}

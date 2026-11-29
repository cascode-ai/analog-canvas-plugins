import { BackendError, type Snapshot } from "./contracts.js";

export const nativeGates = [
  "buffer",
  "inverter",
  "nand-gate",
  "nand-gate-3",
  "nor-gate",
  "nor-gate-3",
  "d-flip-flop-q",
  "delay-cell",
];

export function gateVariant(pins: string[]): "supply-pins" | "signal-pins" {
  return pins.includes("VDD") || pins.includes("VSS")
    ? "supply-pins"
    : "signal-pins";
}

type Instance = Snapshot["instances"][number];

function simulators(instance: Instance, simulator?: string) {
  const evidence = instance.simulationInfo;
  return (evidence?.status === "available" ? evidence.simulators : []).filter(
    (item) => !simulator || item.name === simulator,
  );
}

function cdfOrders(instance: Instance, simulator?: string) {
  return simulators(instance, simulator)
    .filter((item) => item.termOrder !== null)
    .map((item) =>
      Array.isArray(item.termOrder)
        ? item.termOrder
        : item.termOrder!.trim().split(/\s+/),
    );
}

export type ExternalNameSource = ReturnType<typeof externalName>["source"];

/** The subcircuit a netlist calls for an OA master: the rule's name, else its one CDF model name, else the cell. */
export function externalName(
  instance: Instance,
  mapping: { externalName?: string; externalSimulator?: string },
) {
  if (mapping.externalName)
    return { name: mapping.externalName, source: "rule" as const };
  const models = new Set(
    simulators(instance, mapping.externalSimulator).flatMap((s) =>
      s.modelName?.trim() ? [s.modelName.trim()] : [],
    ),
  );
  if (models.size > 1)
    throw new BackendError(
      "EXTERNAL_NAME_CONFLICT",
      "Select a simulator or externalName for " + instance.library + "/" + instance.cell,
      { instanceId: instance.id, models: [...models] },
    );
  const [model] = models;
  return model
    ? { name: model, source: "cdf-model" as const }
    : { name: instance.cell, source: "source-cell" as const };
}

/** A box keeps every master pin: the CDF order that lists exactly those pins, else the master's order. */
export function boxTerminalOrder(instance: Instance, pins: string[], simulator?: string) {
  const sorted = JSON.stringify([...pins].sort());
  const orders = cdfOrders(instance, simulator).filter(
    (order) => JSON.stringify([...order].sort()) === sorted,
  );
  if (orders.some((other) => JSON.stringify(other) !== JSON.stringify(orders[0])))
    throw new BackendError(
      "EXTERNAL_TERMINAL_ORDER",
      "Simulators disagree on the CDF terminal order of " + instance.id + "; select externalSimulator",
      { instanceId: instance.id, simulator, sourcePins: pins, orders },
    );
  const [order] = orders;
  return order
    ? { order, source: "cdf" as const }
    : { order: pins, source: "master" as const };
}

export function externalOrder(
  instance: Instance,
  pins: string[],
  simulator?: string,
): string[] {
  const orders = cdfOrders(instance, simulator);
  const order = orders[0];
  if (
    !order ||
    orders.some((other) => JSON.stringify(other) !== JSON.stringify(order)) ||
    JSON.stringify([...order].sort()) !== JSON.stringify([...pins].sort())
  )
    throw new BackendError(
      "EXTERNAL_TERMINAL_ORDER",
      "External gate requires a complete, consistent CDF terminal order for " +
        instance.id,
      { instanceId: instance.id, simulator, sourcePins: pins, orders },
    );
  return order;
}

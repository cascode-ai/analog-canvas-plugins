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

export function externalOrder(
  instance: Snapshot["instances"][number],
  pins: string[],
  simulator?: string,
): string[] {
  const evidence = instance.simulationInfo;
  const orders = (evidence?.status === "available" ? evidence.simulators : [])
    .filter(
      (item) =>
        item.termOrder !== null && (!simulator || item.name === simulator),
    )
    .map((item) =>
      Array.isArray(item.termOrder)
        ? item.termOrder
        : item.termOrder!.trim().split(/\s+/),
    );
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

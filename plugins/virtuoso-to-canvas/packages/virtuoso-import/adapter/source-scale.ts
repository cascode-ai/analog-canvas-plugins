import { BackendError, type Mapping, type Snapshot } from "../core/index.js";

type Point = readonly [number, number];
type SymbolGeometry = {
  symbolId: string;
  pins: Array<{name: string; at: {x: number; y: number}}>;
};

function spread(points: Point[]): number {
  const x = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  const y = points.reduce((sum, p) => sum + p[1], 0) / points.length;
  return points.reduce((sum, p) => sum + (p[0] - x) ** 2 + (p[1] - y) ** 2, 0);
}

/** Centred pin spans give the same ratio after translation, rotation or mirroring. */
export function estimateSourceScale(snapshot: Snapshot, mappings: ReadonlyMap<string, Mapping>, symbols: SymbolGeometry[]) {
  const catalog = new Map(symbols.map(s => [s.symbolId, s]));
  const samples: Array<{instanceId: string; pins: number; ratio: number}> = [];
  for (const inst of snapshot.instances) {
    const mapping = mappings.get(inst.id);
    const symbol = mapping && catalog.get(mapping.symbol);
    if (!symbol || !mapping) continue;
    const source: Point[] = [], target: Point[] = [];
    for (const terminal of inst.terminals) {
      const pin = symbol.pins.find(p => p.name === mapping.pins[terminal.name]);
      if (!pin || terminal.pins.length !== 1) continue;
      source.push(terminal.pins[0]!.worldCenter);
      target.push([pin.at.x, pin.at.y]);
    }
    if (source.length < 2) continue;
    const ratio = Math.sqrt(spread(target) / spread(source));
    if (Number.isFinite(ratio) && ratio > 0) samples.push({instanceId: inst.id, pins: source.length, ratio});
  }
  if (!samples.length) throw new BackendError("SCALE_EVIDENCE_MISSING",
    "Automatic scale needs a mapped symbol with two distinct source and target pin positions. Supply a numeric scale or map a suitable symbol.");
  const sorted = samples.map(s => s.ratio).sort((a,b) => a-b);
  const mid = Math.floor(sorted.length / 2);
  const scale = sorted.length % 2 ? sorted[mid]! : (sorted[mid-1]! + sorted[mid]!) / 2;
  return {method: "median-mapped-pin-span", scale, samples};
}

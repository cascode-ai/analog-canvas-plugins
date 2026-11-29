import {
  BackendError,
  digest,
  stable,
  type Mapping,
  type Snapshot,
} from "../core/index.js";
import {
  externalOrder,
  gateVariant,
  nativeGates,
} from "../core/gate-interface.js";

type Point = { x: number; y: number };
type Bounds = Point & { width: number; height: number };
type Pin = { name: string; at: Point; direction: string };
type CatalogSymbol = {
  symbolId: string;
  pins: Pin[];
  variants: Array<{ id: string; bounds?: Bounds; hiddenPinNames?: string[] }>;
};
export type CapturedComponent = { symbol: { id: string } };
type Terminal = { id: string; name: string; direction: string };

// Canvas routes and the PDK declaration use the source formal names. The
// captured artwork keeps the catalog's graphic pin names; circuitBinding
// connects these two namespaces without changing the glyph.
export function captureMappedGates(
  snapshot: Snapshot,
  mappings: Map<string, Mapping>,
  catalog: CatalogSymbol[],
  originals: CapturedComponent[],
) {
  const definitions = new Map<
    string,
    {
      id: string;
      name: string;
      symbolId: string;
      terminals: Terminal[];
      formalParameters: never[];
      interfaceStatus: "declared";
    }
  >();
  const components = new Map<
    string,
    {
      symbol: CapturedComponent["symbol"];
      circuitBinding: {
        definitionId: string;
        terminals: { terminalId: string; pinName: string }[];
      };
    }
  >();
  const geometry: Record<string, { id: string; bounds: Bounds; pins: Pin[] }> =
    {};
  const mastersByExternalName = new Map<string, string>();
  const interfaces = new Map<string, string>();
  const instances: Record<
    string,
    {
      catalogSymbolId: string;
      variant: string;
      externalDefinitionId: string;
      externalName: string;
      externalNameSource: "rule" | "cdf-model" | "source-cell";
    }
  > = {};
  for (const inst of snapshot.instances) {
    const mapping = mappings.get(inst.id)!;
    if (!nativeGates.includes(mapping.symbol)) continue;
    const modelNames = new Set(inst.simulationInfo?.status === "available"
      ? inst.simulationInfo.simulators.filter(s=>!mapping.externalSimulator || s.name===mapping.externalSimulator)
        .flatMap(s=>s.modelName?.trim() ? [s.modelName.trim()] : []) : []);
    if (!mapping.externalName && modelNames.size>1)
      throw new BackendError("EXTERNAL_NAME_CONFLICT","Select a simulator or externalName for "+inst.library+"/"+inst.cell);
    const [cdfModel] = modelNames;
    const name = mapping.externalName ?? cdfModel ?? inst.cell,
      foldedName = name.toLowerCase();
    const masterKey = inst.library + "/" + inst.cell;
    const previousMaster = mastersByExternalName.get(foldedName);
    if (previousMaster && previousMaster !== masterKey)
      throw new BackendError(
        "EXTERNAL_NAME_CONFLICT",
        "Two masters declare the same external subcircuit name: " + name,
        { masters: [previousMaster, masterKey] },
      );
    mastersByExternalName.set(foldedName, masterKey);
    const catalogSymbolId = mapping.symbol;
    const symbol = catalog.find((c) => c.symbolId === catalogSymbolId)!;
    const original = originals.find((c) => c.symbol.id === catalogSymbolId);
    if (!original)
      throw new BackendError("CANVAS_SYMBOL_MISSING", catalogSymbolId);
    const entries = Object.entries(mapping.pins);
    const names = entries.map(([name]) => name);
    const order = externalOrder(inst, names, mapping.externalSimulator);
    const variant = gateVariant(Object.values(mapping.pins));
    const selected = symbol.variants.find((v) => v.id === variant);
    if (!selected?.bounds)
      throw new BackendError(
        "CANVAS_SYMBOL_MISSING",
        catalogSymbolId + "/" + variant,
      );
    const key = digest([inst.library, inst.cell]).slice(0, 20);
    const symbolId = "mapped-gate-" + key,
      definitionId = "gate-" + key;
    const master = snapshot.symbols.find((s) => s.id === inst.symbolId);
    const terminals = order.map((name, index) => {
      const d =
        inst.terminals.find((t) => t.name === name)?.direction ??
        master?.terminals.find((t) => t.name === name)?.direction;
      return {
        id: "pin-" + index,
        name,
        direction:
          d === "input"
            ? "input"
            : d === "output"
              ? "output"
              : d === "inputOutput" || d === "inout"
                ? "inout"
                : "passive",
      };
    });
    const definition = {
      id: definitionId,
      name,
      symbolId,
      terminals,
      formalParameters: [] as never[],
      interfaceStatus: "declared" as const,
    };
    const binding = terminals.map((t) => ({
      terminalId: t.id,
      pinName: mapping.pins[t.name]!,
    }));
    const component = {
      symbol: { ...original.symbol, id: symbolId },
      circuitBinding: { definitionId, terminals: binding },
    };
    const signature = stable([
      name,
      catalogSymbolId,
      variant,
      terminals,
      binding,
    ]);
    if (interfaces.has(key) && interfaces.get(key) !== signature)
      throw new BackendError(
        "EXTERNAL_INTERFACE_CONFLICT",
        "External interface differs across instances of " +
          inst.library +
          "/" +
          inst.cell,
      );
    if (!interfaces.has(key)) {
      interfaces.set(key, signature);
      definitions.set(key, definition);
      components.set(key, component);
      geometry[symbolId] = {
        id: symbolId,
        bounds: selected.bounds,
        pins: entries.map(([name, canonical]) => ({
          ...symbol.pins.find((p) => p.name === canonical)!,
          name,
        })),
      };
    }
    instances[inst.id] = {
      catalogSymbolId,
      externalName: name,
      externalNameSource: mapping.externalName ? "rule" : cdfModel ? "cdf-model" : "source-cell",
      variant,
      externalDefinitionId: definitionId,
    };
    mappings.set(inst.id, {
      ...mapping,
      symbol: symbolId,
      pins: Object.fromEntries(names.map((name) => [name, name])),
    });
  }
  return {
    definitions: [...definitions.values()],
    components: [...components.values()],
    geometry,
    instances,
  };
}

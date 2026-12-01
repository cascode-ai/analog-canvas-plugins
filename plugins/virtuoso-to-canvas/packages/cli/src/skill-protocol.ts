import type { prepareMappings } from "../../virtuoso-import/core/mapping-table.js";
import type { loadCatalog, loadFullCatalog } from "../../virtuoso-import/adapter/index.js";

export const SKILL_UI_PROTOCOL_VERSION = 1;
type Prepared = ReturnType<typeof prepareMappings>;
type Catalog = Awaited<ReturnType<typeof loadCatalog>>;
type FullCatalog = Awaited<ReturnType<typeof loadFullCatalog>>;

// This file is loaded as SKILL code. Never interpolate unescaped source text.
export function skillString(value: string): string {
  return '"' + value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function skillStrings(values: string[]): string {
  return `list(${values.map(skillString).join(" ")})`;
}

function skillPairs(values: Record<string, string>): string {
  return `list(${Object.entries(values).map(([left, right]) => skillStrings([left, right])).join(" ")})`;
}

export function renderScanResult(
  snapshot: {instances: unknown[]; nets: unknown[]},
  prepared: Prepared,
  catalog: Catalog,
  fullCatalog: FullCatalog,
): string {
  const supported = catalog.map((item) => `list(${skillString(item.id)} ${skillStrings(item.pins)} ${skillStrings(item.parameters)})`);
  const allSymbols = fullCatalog.symbols.map((item) => skillStrings([
    item.id, item.category, item.pins.join(", "), item.conversion,
  ]));
  const rules = prepared.items.map((item) => {
    const rule = item.mapping;
    const mapped = rule && "symbol" in rule ? rule : undefined;
    const {pins = {}, parameters = {}, omitPins = [], ...fields} = mapped ?? {};
    const symbol = mapped?.symbol ?? (rule ? "omit" : "generic-box");
    // Keep the stored symbol and its additional fields with the editor's pin and parameter data.
    return `list(${skillString(item.device)} ${skillStrings(item.pins)} ${skillStrings(item.parameters)} ${skillString(symbol)} ${skillPairs(pins)} ${skillStrings(omitPins)} ${skillPairs(parameters)} ${skillPairs(fields)})`;
  });
  const rows = prepared.items.map((item) => {
    const target = item.mapping === null ? "generic-box" : "omit" in item.mapping ? "omit" : item.mapping.symbol;
    const pinSummary = item.pins.join(", ");
    return skillStrings([
      item.device,
      String(item.instances.length),
      target,
      pinSummary,
      item.origin,
      item.status,
    ]);
  });
  return [
    `VCUIAcceptCatalog(${SKILL_UI_PROTOCOL_VERSION} list(${supported.join(" ")}) list(${allSymbols.join(" ")}))`,
    `VCUIAcceptRules(${SKILL_UI_PROTOCOL_VERSION} list(${rules.join(" ")}))`,
    `VCUIAcceptScan(${SKILL_UI_PROTOCOL_VERSION} ${snapshot.instances.length} ${snapshot.nets.length} list(${rows.join(" ")}))`,
  ].join("\n") + "\n";
}

export function protocolEvent(kind: "PROGRESS" | "DONE" | "ERROR", stage: string, detail?: string): string {
  const parts = ["VCUI", SKILL_UI_PROTOCOL_VERSION, kind, stage];
  if (detail) parts.push(detail.toUpperCase().replace(/[^A-Z0-9_]/g, "_"));
  return parts.join("|") + "\n";
}

export function renderMappingApplied(device: string, mode: "session" | "personal", file: string): string {
  return `VCUIAcceptMapping(${SKILL_UI_PROTOCOL_VERSION} ${skillString(device)} ${skillString(mode)} ${skillString(file)})\n`;
}

export function renderConfigResult(mode: "load" | "save", powerNets: string[], groundNets: string[], file: string): string {
  return `VCUIAcceptConfig(${SKILL_UI_PROTOCOL_VERSION} ${skillString(mode)} ${skillStrings(powerNets)} ${skillStrings(groundNets)} ${skillString(file)})\n`;
}

export function renderExportComplete(status: "success" | "success_with_warnings", output: string, projectFile: string,
    diagnostics: Array<{severity: string; message: string}>): string {
  const entries = diagnostics.map((item) => skillStrings([item.severity, item.message]));
  return `VCUIAcceptExport(${SKILL_UI_PROTOCOL_VERSION} ${skillString(status)} ${skillString(output)} ${skillString(projectFile)} list(${entries.join(" ")}))\n`;
}

export function renderExportFailure(code: string, message: string, diagnosticsDirectory: string,
    details: string[]): string {
  return `VCUIAcceptExportError(${SKILL_UI_PROTOCOL_VERSION} ${skillString(code)} ${skillString(message)} ${skillString(diagnosticsDirectory)} ${skillStrings(details)})\n`;
}

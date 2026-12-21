import { readFile, writeFile, mkdtemp, rm, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import {createGenericBoxes} from './generic-box.js';
import {estimateSourceScale} from "./source-scale.js";
import {recordCellSource} from "./source-evidence.js";
import {externalModelBindings} from "./model-library.js";
import {captureMappedGates, type CapturedComponent} from './native-gates.js';
import {nativeGates} from '../core/gate-interface.js';
import {assessFidelity} from './fidelity.js';
import {describeShapes} from './source-symbol.js';
import {checkWithCanvas, type CanvasCheck} from './canvas-check.js';
import type {CanvasMcp} from '../../canvas-local/index.js';
export {bindChildProject, captureNativeCellComponent, HierarchyBindingSchema} from './native-hierarchy.js';
export {convertNativeSnapshot} from './native-snapshot.js';
export {convertNativeConnectivity, NativeConnectivityPlanSchema} from './native-connectivity.js';
import {
  scanDesign,
  resolveMappings,
  validateSnapshot,
  projectMappings,
  stable,
  usesStoredParameters,
  BackendError,
  type Catalog,
  type MappingPackage,
  type OperationOptions,
  type Snapshot,
} from "../core/index.js";

export interface Runtime {
  root: string;
  python?: string;
  timeoutMs?: number;
}
/** The schema 48 Project file the converter writes. */
export interface CanvasProject {
  schemaVersion: number;
  componentDefinitions?: Array<{symbol:{id:string}}>;
  documents: Array<{
    id: string;
    instances: Array<{id: string; symbolId: string; reference?: string}>;
    nets: Array<{id: string; terminals: Array<{instanceId: string; pinName: string}>}>;
    netlist?: {terminals: Array<{name: string; interfaceInstanceIds: string[]}>};
    annotations: Array<{id: string; binding?: {kind: string}; anchor: {kind: string; objectId?: string}; visible?: boolean}>;
  }>;
  [key: string]: unknown;
}
export interface ConversionResult {
  status: "success" | "success_with_warnings";
  filteredSnapshot: Snapshot;
  project: CanvasProject;
  /** The same Project as a Canvas MCP exports it, at Canvas's current version; null unchecked. */
  canvasProject: Record<string, unknown> | null;
  report: Record<string, unknown>;
  validation: Record<string, unknown>;
  refinement: unknown;
  /** Canvas's formal SVG; null when no Canvas MCP checked the result. */
  svg: string | null;
}
interface CanvasSymbolTable {
  generatedFrom: {canvasMcp: string};
  primitives: Array<{id: string}>;
  symbols: Array<{symbolId: string; name: string; defaultVariantId: string | null;
    pins: Array<{name: string; at: {x: number; y: number}; direction: string}>;
    parameters?: Array<{name: string}>;
    variants: Array<{id: string; bounds?:{x:number; y:number; width:number; height:number}; hiddenPinNames?:string[]; auxiliaryPins?: Array<{name: string}>}>}>;
}
// Generated from the pinned Canvas MCP by scripts/generate-canvas-symbols.mjs.
async function canvasSymbols(runtime: Runtime): Promise<CanvasSymbolTable> {
  return JSON.parse(await readFile(path.join(runtime.root, "packages/virtuoso-import/engine/canvas-symbols.json"), "utf8"));
}
function canvasSymbol(table: CanvasSymbolTable, id: string) {
  const symbol = table.symbols.find(s => s.symbolId === id);
  if (!symbol) throw new BackendError('CANVAS_SYMBOL_MISSING', `Analog Canvas symbol missing: ${id}`);
  return symbol;
}
// Target symbols the converter maps to; their pins and parameters come from Canvas.
const supported = [
  ...nativeGates.map(id=>({id})),
  { id: "nmos", modelClass: "mos" },
  { id: "pmos", modelClass: "mos" },
  { id: "npn" },
  { id: "pnp" },
  { id: "resistor", deviceClass: "resistor" },
  { id: "capacitor", deviceClass: "capacitor" },
  { id: "current-source", deviceClass: "current-source" },
  { id: "voltage-source" },
  { id: "pulse-voltage-source" },
  { id: "ground" },
  { id: "voltage-controlled-switch" },
  { id: "port" },
];
export async function loadCatalog(runtime: Runtime): Promise<Catalog> {
  const table = await canvasSymbols(runtime);
  return supported.map(spec => {
    const symbol = canvasSymbol(table, spec.id);
    return {...spec, pins: symbol.pins.map(p => p.name),
      parameters: nativeGates.includes(spec.id) ? [] : (symbol.parameters ?? []).map(p => p.name)};
  });
}
export async function loadFullCatalog(runtime: Runtime) {
  const table = await canvasSymbols(runtime);
  const convertible = await loadCatalog(runtime);
  const symbols = table.symbols.map(entry => {
    const mapping = convertible.find(s => s.id === entry.symbolId);
    return { id: entry.symbolId, name: entry.name, category: mapping ? "mapping" : "reference",
      pins: entry.pins.map(p => p.name),
      conversion: mapping ? 'supported' : ['named-ground', 'vdd-port'].includes(entry.symbolId) ? 'automatic-marker-only' : 'not-implemented',
      mappingParameters: mapping?.parameters ?? [] };
  });
  return { library: { id: "razavi-symbols", version: 1 },
    canvasMcp: table.generatedFrom.canvasMcp, symbols,
    semanticPrimitives: table.primitives, genericBox: { supported: true } };
}

export function catalogMarkdown(catalog: Awaited<ReturnType<typeof loadFullCatalog>>) {
  const status: Record<string,string> = { supported: '可直接映射', 'automatic-marker-only': '仅自动电源/地标记', 'not-implemented': '转换器尚未适配' };
  return `# Analog Canvas 完整符号表\n\n来自 Canvas MCP ${catalog.canvasMcp} 的内置符号目录。Canvas 存在符号不等于转换器已经支持。参数列只列转换器支持的映射参数。\n\n` +
    '| symbol | 名称 | 分类 | 引脚 | 转换支持 | 映射参数 |\n| --- | --- | --- | --- | --- | --- |\n' +
    catalog.symbols.map(s => `| ${s.id} | ${s.name} | ${s.category} | ${s.pins.join(', ')} | ${status[s.conversion]} | ${s.mappingParameters.join(', ') || '-'} |`).join('\n') +
    '\n\n## 连接语义元素\n\n' + catalog.semanticPrimitives.map((s: {id:string}) => `- ${s.id}：连接语义元素，不是器件映射目标。`).join('\n') + '\n';
}
export async function defaultPresentation(runtime: Runtime): Promise<unknown> {
  return JSON.parse(
    await readFile(
      path.join(
        runtime.root,
        "packages/virtuoso-import/engine/presentation_config.json",
      ),
      "utf8",
    ),
  );
}
async function run(
  command: string,
  args: string[],
  runtime: Runtime,
  options: OperationOptions,
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal?.aborted)
    throw new BackendError("CANCELLED", "Conversion cancelled");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: runtime.root,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH:
          path.dirname(process.execPath) +
          path.delimiter +
          (process.env.PATH ?? ""),
      },
    });
    let stdout = "",
      stderr = "",
      failure: BackendError | undefined;
    const stop = () => {
      try {
        if (child.pid && process.platform !== "win32")
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* Process may already have exited. */
      }
    };
    const abort = () => {
      failure = new BackendError("CANCELLED", "Conversion cancelled");
      stop();
    };
    const timer = setTimeout(() => {
      failure = new BackendError("TIMEOUT", "Conversion exceeded timeout");
      stop();
    }, runtime.timeoutMs ?? 120000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    };
    child.stdout.on("data", (c) => {
      stdout += String(c);
      if (stdout.length > 2_000_000) {
        failure = new BackendError(
          "OUTPUT_LIMIT",
          "Converter output exceeded limit",
        );
        stop();
      }
    });
    child.stderr.on("data", (c) => {
      stderr += String(c);
      if (stderr.length > 2_000_000) {
        failure = new BackendError(
          "OUTPUT_LIMIT",
          "Converter output exceeded limit",
        );
        stop();
      }
    });
    child.on("error", (e) => {
      cleanup();
      reject(new BackendError("RUNTIME_ERROR", e.message));
    });
    child.on("close", (code) => {
      cleanup();
      if (failure) { failure.details={code,stdout,stderr}; reject(failure); }
      else if (code !== 0)
        reject(
          new BackendError(
            "CONVERSION_FAILED",
            "Native conversion or validation failed",
            { code, stdout, stderr },
          ),
        );
      else resolve({ stdout, stderr });
    });
  });
}

export async function convertDesign(
  input: unknown,
  packageInput: MappingPackage | unknown,
  options: OperationOptions & {
    runtime: Runtime;
    presentation?: unknown;
    modelLibrary?: unknown;
    allowLabelOverlap?: boolean;
    allowSymbolOverlap?: boolean;
    scale?: number | "auto";
    busMode?: 'reject' | 'bundled';
    disabledInstances?: 'keep' | 'omit';
    isolatedPorts?: 'keep' | 'omit';
    unmappedDevices?: 'generic-box' | 'error';
    /** A Canvas MCP that opens, checks and upgrades the result; omitted, the check is left to `check`. */
    canvas?: CanvasMcp;
  },
): Promise<ConversionResult> {
  const requestedScale = options.scale ?? 160;
  const busMode=options.busMode ?? 'reject';
  const disabledInstances=options.disabledInstances ?? 'keep';
  const isolatedPorts=options.isolatedPorts ?? 'omit';
  const unmappedDevices=options.unmappedDevices ?? 'generic-box';
  if (!['reject','bundled'].includes(busMode) || !['keep','omit'].includes(disabledInstances) ||
      !['keep','omit'].includes(isolatedPorts) || !['generic-box','error'].includes(unmappedDevices))
    throw new BackendError('INVALID_OPTION','Invalid conversion policy option');
  if (requestedScale !== "auto" && (!Number.isFinite(requestedScale) || requestedScale <= 0))
    throw new BackendError('INVALID_SCALE', 'Scale must be a finite positive number');
  const source = validateSnapshot(input),
    inventory = scanDesign(source, options),
    catalog = await loadCatalog(options.runtime),
    table = await canvasSymbols(options.runtime);
  const projection =
    packageInput &&
    typeof packageInput === "object" &&
    "devices" in packageInput
      ? projectMappings(source, packageInput, catalog, {disabledInstances,isolatedPorts,unmappedDevices})
      : undefined;
  const snapshot = projection?.snapshot ?? source;
  if (!projection && disabledInstances==='omit')
    throw new BackendError('LEGACY_OPTION_UNSUPPORTED','disabledInstances=omit requires the current mappings.json format');
  const mappings =
    projection?.mappings ?? resolveMappings(inventory, packageInput, catalog);
  // The drawing engine anchors every formal marker on the Canvas port contact P.
  const markers = new Set(snapshot.terminals.flatMap(t => t.pins.map(p => p.instanceId)));
  for (const instance of snapshot.instances) {
    if (markers.has(instance.id) && mappings.get(instance.id)?.symbol !== "port")
      throw new BackendError("PORT_MAPPING_REQUIRED",
        `convert needs an explicit port mapping for ${instance.library}/${instance.cell} (${instance.id}). ` +
        "Map the marker terminal to Canvas port pin P in mappings.json and retry.");
  }
  const scaleFit = requestedScale === "auto" ? estimateSourceScale(snapshot, mappings, table.symbols) : undefined;
  const scale = requestedScale === "auto" ? scaleFit!.scale : requestedScale;
  const boxes=createGenericBoxes(snapshot,mappings,scale,projection?.unmappedInstances);
  const needsCapture=Object.values(boxes.instances).some(box=>box.sourceArtwork || box.boundBox) ||
    [...mappings.values()].some(mapping=>nativeGates.includes(mapping.symbol));
  const builtins: CapturedComponent[] = needsCapture ? JSON.parse(await readFile(
    path.join(options.runtime.root,'packages/virtuoso-import/engine/canvas-components.json'),'utf8')) : [];
  const gates=captureMappedGates(snapshot,mappings,table.symbols,builtins);
  // One subcircuit name belongs to one declaration, whether a box or a mapped gate declares it.
  const claimed=new Map<string,{definitionId:string;master:string}>();
  for (const i of snapshot.instances) {
    const box=boxes.instances[i.id], gate=gates.instances[i.id];
    const [name,definitionId]=box ? [box.externalName,box.definitionId] : gate ? [gate.externalName,gate.externalDefinitionId] : [];
    if (!name || !definitionId) continue;
    const master=i.library+'/'+i.cell, previous=claimed.get(name.toLowerCase());
    if (previous && previous.definitionId!==definitionId)
      throw new BackendError('EXTERNAL_NAME_CONFLICT','Two masters declare the same external subcircuit name: '+name,
        {masters:[previous.master,master]});
    claimed.set(name.toLowerCase(),{definitionId,master});
  }
  for (const net of snapshot.nets)
    if (busMode==='reject' && typeof net.numBits === "number" && net.numBits > 1)
      throw new BackendError(
        "BUS_UNSUPPORTED",
        `Bus ${net.name} must be expanded explicitly`,
      );
  for (const i of snapshot.instances)
    if (typeof i.arrayCount === "number" && i.arrayCount > 1)
      throw new BackendError(
        "UNSUPPORTED_INSTANCE_ARRAY",
        `Array ${i.name} must be expanded explicitly`,
        { instanceId: i.id, name: i.name, arrayCount: i.arrayCount },
      );
  validateSourcePinContacts(snapshot);
  const filtered = structuredClone(snapshot);
  const rules = filtered.instances.map((i) => {
    const mapping = mappings.get(i.id)!;
    const spec = catalog.find((s) => s.id === mapping.symbol);
    const keep = new Set(Object.keys(mapping.parameters));
    i.properties = i.properties.filter((p) => keep.has(p.name));
    i.effectiveCdfParameters = usesStoredParameters(mapping)
      ? []
      : i.effectiveCdfParameters.filter((p) => keep.has(p.name));
    return {
      instanceId: i.id,
      library: i.library,
      cell: i.cell,
      symbol: mapping.symbol,
      pins: mapping.pins,
      parameters: Object.fromEntries(
        Object.entries(mapping.parameters).map(([from, to]) => [
          from.toLowerCase(),
          to,
        ]),
      ),
      ...(spec?.deviceClass ? { deviceClass: spec.deviceClass } : {}),
      ...(mapping.model ? { model: { deviceClass: spec!.modelClass, name: mapping.model } } : {}),
      ...gates.instances[i.id],
      ...(boxes.instances[i.id] ? {externalDefinitionId:boxes.instances[i.id]!.definitionId, masterLabel:boxes.instances[i.id]!.label,
        sourceArtwork:boxes.instances[i.id]!.sourceArtwork} : {}),
    };
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "virtuoso-canvas-"));
  try {
    if (options.signal?.aborted)
      throw new BackendError("CANCELLED", "Conversion cancelled");
    options.onProgress?.({ stage: "convert", completed: 0, total: 1 });
    const inputFile = path.join(dir, "snapshot.json"),
      mappingFile = path.join(dir, "mapping.json"),
      styleFile = path.join(dir, "presentation.json");
    await writeFile(inputFile, JSON.stringify(filtered));
    await writeFile(
      mappingFile,
      JSON.stringify({ version: 1, grid: 10, scale, rules, customSymbols:{...boxes.symbols,...gates.geometry}, externalDefinitions:[...boxes.definitions,...gates.definitions],
        symbolDefinitions: Object.fromEntries([...new Set(rules.map(rule => rule.symbol))]
          .flatMap(id => { const symbol=table.symbols.find(s => s.symbolId === id); return symbol ? [[id, symbol]] : []; })),
        canvasSymbols: table.generatedFrom,
        portPinAt: pinAt(canvasSymbol(table,'port'),'P'),
        markerPins: Object.fromEntries(['vdd-port','ground','named-ground'].map(id => {
          const pin=canvasSymbol(table,id).pins[0]!;
          return [id,{pin:pin.name,at:[pin.at.x,pin.at.y]}]; })) }),
    );
    await writeFile(
      styleFile,
      JSON.stringify(
        options.presentation ?? (await defaultPresentation(options.runtime)),
      ),
    );
    const output = path.join(dir, "result.icproj.json");
    const args = [
      path.join(
        options.runtime.root,
        "packages/virtuoso-import/engine/convert_canvas.py",
      ),
      inputFile,
      "--mapping",
      mappingFile,
      "--presentation",
      styleFile,
      "--output",
      output,
    ];
    if (options.allowLabelOverlap) args.push("--allow-label-overlap");
    if (options.allowSymbolOverlap) args.push("--allow-symbol-overlap");
    try {
      await run(
        options.runtime.python ?? process.env.VC_PYTHON ?? "python3",
        args,
        options.runtime,
        options,
      );
    } catch (error) {
      // Return failure diagnostics as data before cleaning private scratch files.
      if (error instanceof BackendError) {
        const diagnostics: Record<string, unknown> = {};
        for (const name of await readdir(dir))
          if (name.includes(".failed-")) {
            for (const file of await readdir(path.join(dir, name))) {
              if (file.endsWith(".json"))
                diagnostics[file] = JSON.parse(
                  await readFile(path.join(dir, name, file), "utf8"),
                );
            }
          }
        if (diagnostics["result.validation.json"]) {
          error.code = "VALIDATION_FAILED";
          error.message = "Generated project did not pass validation";
        }
        error.details = { process: error.details, diagnostics };
      }
      throw error;
    }
    const readJson = async (name: string) =>
      JSON.parse(await readFile(path.join(dir, name), "utf8"));
    const written: CanvasProject = await readJson("result.icproj.json");
    const sourceSymbols=Object.keys(boxes.instances).filter(id => boxes.instances[id]!.sourceArtwork);
    const sourceMasters=new Map(source.symbols.map(s => [s.id,s]));
    const representations=source.instances.flatMap(instance => {
      const mapped=mappings.get(instance.id);
      if (!mapped) return [];
      const box=boxes.instances[instance.id];
      return [{instanceId:instance.id, sourceSymbolId:instance.symbolId, targetSymbolId:mapped.symbol,
        ...gates.instances[instance.id],
        ...(box ? {externalName:box.externalName, externalNameSource:box.externalNameSource,
          terminalOrderSource:box.terminalOrderSource} : {}),
        kind:box ? (box.sourceArtwork ? 'source-symbol' : 'generic-box') : 'native',
        reason:box?.reason ?? 'mapped-native',
        shapes:box?.shapes ?? describeShapes(sourceMasters.get(instance.symbolId)!,'mapped-native')}];
    });
    if (needsCapture) {
      const available=new Map([...builtins,...boxes.components,...gates.components].map(c => [c.symbol.id,c]));
      const used=new Set(written.documents.flatMap(d => d.instances.map(i => i.symbolId)));
      written.componentDefinitions=[...used].sort().map(id => {
        const component=available.get(id);
        if (!component) throw new BackendError('CANVAS_SYMBOL_MISSING', `Missing captured definition for ${id}`);
        return component;
      });
    }
    const rawReport = await readJson("result.icproj.report.json");
    if(options.modelLibrary!==undefined) {
      if(!options.canvas) throw new BackendError("CANVAS_MCP_REQUIRED","A local Canvas MCP must validate the supplied model library");
    }
    validateConversion(snapshot, written, rawReport, mappings);
    const sourceInstances = new Map(source.instances.map(i=>[i.id,i]));
    const bindings = rawReport.placements.map((p:{sourceId:string;targetId:string})=>{
      const instance=sourceInstances.get(p.sourceId)!;
      return {instanceId:p.targetId, sourceInstanceId:instance.id, memberName:instance.name,
        pinMap:mappings.get(instance.id)!.pins};
    });
    recordCellSource(written,written.documents[0]!.id,source,bindings,written.documents[0]!.instances);
    rawReport.retainedNetEndpoints = written.documents[0]!.nets.map(({id, terminals}) => ({id, terminals}));
    let validation: Record<string, unknown> = await readJson("result.validation.json"), svg: string | null = null;
    let check: CanvasCheck | undefined;
    if (options.canvas) {
      options.onProgress?.({ stage: "canvas-check", completed: 0, total: 1 });
      try {
        check = await checkWithCanvas(written, rawReport, options.canvas,options.modelLibrary);
      } catch (error) {
        if (error instanceof BackendError && error.code === "VALIDATION_FAILED") {
          const details = error.details as {process?: unknown; validation?: Record<string, unknown>};
          error.details = {process: details.process, diagnostics: {"result.validation.json": {...validation, ...details.validation}}};
        }
        throw error;
      }
      validation = {...validation, ...check.validation};
      if (check.blocking) throw new BackendError("VALIDATION_FAILED", "Generated project did not pass validation",
        {process: {stdout: "", stderr: "Canvas found blocking ERC or visual errors; see validation.json"},
          diagnostics: {"result.validation.json": validation}});
      svg = check.svg;
    }
    const warnings = [
      ...(Array.isArray(rawReport.warnings) ? rawReport.warnings : []),
      ...(snapshot.nets.some(n=>Number(n.numBits)>1) ? ['Bundled buses are drawing abstractions; bit connectivity and simulation equivalence are not verified. See bundledBuses.'] : []),
      ...(source.instances.some(i=>i.properties.some(p=>p.name==='nlAction' && p.value==='ignore')) ? [`Disabled instances mode: ${disabledInstances}; retained instances use ordinary symbols. See disabledInstances.`] : []),
      // Without Canvas only the converter's own structure checks ran.
      ...(check ? [] : ['Not checked by Canvas: run `virtuoso-to-canvas check` with a Canvas MCP, or review the drawing after Import Project File.']),
    ];
    const genericBoxes = Object.keys(boxes.instances).filter(id => !boxes.instances[id]!.sourceArtwork);
    const fidelity = assessFidelity(source, mappings, check?.project ?? written, rawReport, genericBoxes,
        check?.validation.netlistDiagnostics ?? [], {
          drawing: check ? 'rendered' : 'not-run', canvasConnectivity: check ? 'passed' : 'not-run',
          erc: check ? (check.validation.erc.some((d: {severity:string}) => d.severity === 'error') ? 'errors' : 'passed') : 'not-run',
          netlist: check?.validation.netlist.status ?? 'not-run',
          bitConnectivity: snapshot.nets.some(n => Number(n.numBits)>1) ? 'not-verified' : 'scalar',
        });
    const warningSummary = {
      fidelity: fidelity.entries.filter(e => e.code !== 'PARAMETER_WRITTEN').length,
      messages: warnings.length,
      visual: Array.isArray(validation.visualWarnings)
        ? validation.visualWarnings.length
        : Array.isArray(validation.visual) ? validation.visual.length : 0,
      erc: Array.isArray(validation.erc) ? validation.erc.length : 0,
      netlist: Array.isArray(validation.netlistDiagnostics) ? validation.netlistDiagnostics.length : 0,
    };
    const status: ConversionResult["status"] =
      Object.values(warningSummary).some((count) => count > 0)
        ? "success_with_warnings"
        : "success";
    const report = {
      ...rawReport,
      modelBindings:externalModelBindings(check?.project??written),
      ...(scaleFit ? {scaleFit} : {}),
      warnings,
      resultStatus: status,
      warningSummary,
      backendVersion: "0.3.0",
      engine: "isolated-python-compatibility",
      projectFileVersion: check ? check.project.schemaVersion : written.schemaVersion,
      canvasCheck: check ? {canvasMcp: options.canvas!.version, status: "passed"} :
        {status: "not-run", next: "Run `virtuoso-to-canvas check` on a machine with Canvas MCP, or import the file in the Canvas editor."},
      snapshotDigest: inventory.snapshotDigest,
      mappingPackage: packageInput,
      sourceConnectivityVerified: !projection?.report.simplified && !snapshot.nets.some(n=>Number(n.numBits)>1),
      busMode,
      bundledBuses: snapshot.nets.filter(n=>Number(n.numBits)>1).map(n=>({name:n.name,width:n.numBits,terminals:n.terminals})),
      bitConnectivityVerified: !snapshot.nets.some(n=>Number(n.numBits)>1),
      disabledInstances: {mode:disabledInstances, ids:source.instances.filter(i=>i.properties.some(p=>p.name==='nlAction' && p.value==='ignore')).map(i=>i.id)},
      isolatedPorts: {mode:isolatedPorts, ids:projection?.report.isolatedPorts ?? []},
      unmappedDevices,
      retainedConnectivityVerified: true,
      sourceSymbols,
      genericBoxes,
      fidelity,
      representations,
      simplification: projection?.report ?? { simplified: false },
    };
    if (options.signal?.aborted)
      throw new BackendError("CANCELLED", "Conversion cancelled");
    options.onProgress?.({ stage: "convert", completed: 1, total: 1 });
    return {
      status,
      filteredSnapshot: filtered,
      project: written,
      canvasProject: check?.project ?? null,
      report,
      validation,
      refinement: await readJson("result.refinement.json"),
      svg,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function pinAt(symbol: CanvasSymbolTable["symbols"][number], name: string): [number, number] {
  const pin = symbol.pins.find(p => p.name === name);
  if (!pin) throw new BackendError('CANVAS_SYMBOL_MISSING', `Analog Canvas pin missing: ${symbol.symbolId}.${name}`);
  return [pin.at.x, pin.at.y];
}

function validateSourcePinContacts(snapshot: Snapshot) {
  const netNames = new Map(snapshot.nets.map(({id, name}) => [id, name]));
  const contacts = new Map<string, {
    sourceId: string;
    pinName: string;
    label: string;
    netId: string;
    netName: string;
  }>();

  function check(sourceId: string, label: string, terminal: Snapshot["instances"][number]["terminals"][number]) {
    const {name: pinName, netId, pins} = terminal;
    if (netId === null) return;
    const netName = netNames.get(netId) ?? netId;
    const contact = {sourceId, pinName, label, netId, netName};
    for (const {worldCenter: position} of pins) {
      const key = JSON.stringify(position);
      const other = contacts.get(key);
      if (other?.netId === netId) continue;
      if (other)
        throw new BackendError(
          "CONNECTIVITY_MISMATCH",
          `Source pins ${other.label} (${other.netName}) and ${label} (${netName}) share [${position.join(", ")}]`,
          {position, contacts: [other, contact]},
        );
      contacts.set(key, contact);
    }
  }

  // Check every retained figure before a fallback box can merge the contacts of a terminal.
  for (const instance of snapshot.instances)
    for (const terminal of instance.terminals)
      check(instance.id, `${instance.id}.${terminal.name}`, terminal);
  for (const terminal of snapshot.terminals)
    check(terminal.id, `Cell Pin ${terminal.name}`, terminal);
}

export function validateConversion(
  snapshot: Snapshot,
  project: CanvasProject,
  report: { placements: Array<{ sourceId: string; targetId: string }>;
    sourceNetIds?: Record<string,string>;
    endpointMarkers?: Array<{ id: string; kind: string; name?: string }> },
  mappings: ReturnType<typeof resolveMappings>,
): void {
  const targetToSource = new Map(
    report.placements.map((p) => [p.targetId, p.sourceId]),
  );
  if (targetToSource.size !== snapshot.instances.length)
    throw new BackendError("LOST_INSTANCE", "Instance mapping incomplete");
  const expected = snapshot.nets
    .map((n) => {
      const members = n.terminals.map((t) => [
        t.instanceId,
        mappings.get(t.instanceId)!.pins[t.pinName],
      ]);
      for (const t of snapshot.terminals)
        if (t.netId === n.id)
          for (const pin of t.pins)
            if (pin.instanceId) members.push([pin.instanceId, "P"]);
      const endpoints = members.map(stable).sort();
      return stable(report.sourceNetIds ? [report.sourceNetIds[n.id], endpoints] : endpoints);
    })
    .sort();
  const doc = project.documents[0]!;
  const actual = doc.nets
    .map((n) => {
      const endpoints = n.terminals
          .filter((t) => targetToSource.has(t.instanceId))
          .map((t) => stable([targetToSource.get(t.instanceId), t.pinName]))
          .sort();
      return stable(report.sourceNetIds ? [n.id, endpoints] : endpoints);
    })
    .sort();
  if (stable(expected) !== stable(actual))
    throw new BackendError(
      "CONNECTIVITY_MISMATCH",
      "Source net partition changed after native normalization",
    );
  const generatedPorts = (report.endpointMarkers ?? []).filter((marker) => marker.kind === "port");
  const expectedInterface = [
    ...snapshot.terminals.map((terminal) => terminal.name),
    ...generatedPorts.map((marker) => marker.name),
  ].sort();
  const actualInterface = doc.netlist?.terminals ?? [];
  if (generatedPorts.some((marker) => !marker.name ||
      !doc.instances.some((instance) => instance.id === marker.id && instance.symbolId === "port") ||
      !actualInterface.some((terminal) => terminal.name === marker.name &&
        terminal.interfaceInstanceIds[0] === marker.id)) ||
    stable(expectedInterface) !== stable(actualInterface.map((terminal) => terminal.name).sort()))
    throw new BackendError("INTERFACE_CHANGED", "Formal interface changed");
}

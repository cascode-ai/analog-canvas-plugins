// Canvas accepts the result when a Canvas MCP opens it in local mode and its
// checks pass. The same run places device labels the editor's way and exports
// the Project at Canvas's current file version.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasRefusedError, runLocal, type CanvasMcp, type LocalResult } from "../../canvas-local/index.js";
import { BackendError } from "../core/index.js";
import {bindModelLibrary,verifyModelLibrary,libraryFormat,checkModelExport} from "./model-library.js";

export interface CanvasCheck {
  /** The Project as Canvas exports it, at its current file version. */
  project: any;
  svg: string;
  validation: Record<string, unknown> & { counts: unknown; erc: Diagnostic[]; netlistDiagnostics: Diagnostic[]; netlist: {status?: string} };
  blocking: boolean;
  warnings: boolean;
}

interface Diagnostic {
  code: string;
  domain?: string;
  severity: string;
  message: string;
  objectIds?: string[];
  parameters?: Record<string, any>;
}
interface GroundIdentity {
  id: string;
  sourceName: string;
  name: string;
  scope: "global";
  powerDomain: "ground";
}
interface ConversionReport {
  sourceUnconnectedBoxPins?: Array<{ instanceId: string; pinName: string }>;
  omittedPortInterfaces?: Array<{ targetNetId?: string }>;
  /** The Canvas MCP whose symbols the converter drew with. */
  canvasSymbols?: { canvasMcp?: string };
  retainedNetEndpoints?: Array<{id:string; terminals:Array<{instanceId:string; pinName:string}>}>;
  groundNetIdentities?: GroundIdentity[];
}

function expectOk(result: LocalResult): any {
  if (!result.ok)
    throw new BackendError("CANVAS_CHECK_FAILED", `Canvas ${result.tool} refused the Project`,
      { tool: result.tool, result: result.value });
  return result.value;
}

/** Instances whose visible reference label Canvas should place, as the editor does on insert. */
function labelledInstanceIds(project: any): string[] {
  const doc = project.documents?.[0];
  return [...new Set<string>((doc?.annotations ?? [])
    .filter((a: any) => a.binding?.kind === "instance-reference" && a.visible !== false && !a.locked)
    .map((a: any) => a.binding.instanceId))];
}

// The gate before the port: ERC and visual errors block, except source-open box
// pins and the single-ended Nets left by an omitted external port. Netlist
// readiness findings (domain "spice") are reported without blocking the drawing.
function classify(diagnostics: Diagnostic[], project: any, report: ConversionReport) {
  const doc = project.documents?.[0] ?? { nets: [] };
  const sourceOpen = report.sourceUnconnectedBoxPins ?? [];
  const boundary = report.omittedPortInterfaces ?? [];
  const sourceUnconnectedBoxPins = diagnostics.filter((d) => d.code === "ERC_UNCONNECTED_PIN" && !d.parameters?.netId &&
    sourceOpen.some((p) => p.instanceId === d.parameters?.instanceId && p.pinName === d.parameters?.pinName));
  const omittedPortBoundaryWarnings = diagnostics.filter((d) => ["ERC_UNCONNECTED_PIN", "ERC_FLOATING_GATE"].includes(d.code) &&
    boundary.some((t) => t.targetNetId && t.targetNetId === d.parameters?.netId) &&
    doc.nets.some((n: any) => n.id === d.parameters?.netId && n.terminals.length === 1));
  const tolerated = new Set([...sourceUnconnectedBoxPins, ...omittedPortBoundaryWarnings]);
  // Canvas files visual observations under several domains (routing, labels, ...).
  const visual = diagnostics.filter((d) => d.code.startsWith("VISUAL_"));
  const erc = diagnostics.filter((d) => d.domain === "erc" && !visual.includes(d));
  return {
    erc, visual, sourceUnconnectedBoxPins, omittedPortBoundaryWarnings,
    blockingErc: erc.filter((d) => d.severity === "error" && !tolerated.has(d)),
    blockingVisual: visual.filter((d) => d.severity === "error"),
    netlistDiagnostics: diagnostics.filter((d) => !erc.includes(d) && !visual.includes(d)),
    visualWarnings: visual.filter((d) => d.severity !== "error"),
  };
}

export async function checkWithCanvas(project: any, report: ConversionReport, mcp: CanvasMcp, modelLibrary?:unknown): Promise<CanvasCheck> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "virtuoso-to-canvas-check-"));
  try {
    await writeFile(path.join(workspace, "project.icproj.json"), JSON.stringify(project));
    const exported = path.join(workspace, "export.icproj.json");
    const instanceIds = labelledInstanceIds(project);
    const calls = [
      { tool: "connect", args: {} },
      ...(instanceIds.length ? [{ tool: "apply_actions", args: { actions: [{ kind: "arrange-labels", instanceIds, includeManual: true }] } }] : []),
      { tool: "verify", args: {} },
      { tool: "inspect", args: { target: { kind: "diagnostics" } } },
      { tool: "netlist_code", args: { action: "read", ...(modelLibrary!==undefined?{format:libraryFormat(modelLibrary)}:{}) } },
      { tool: "render", args: {} },
      { tool: "export_file", args: { artifact: "project", outputPath: exported } },
    ];
    let results: LocalResult[];
    try {
      if(modelLibrary!==undefined){
        const [upgraded]=await runLocal(mcp,workspace,[{tool:"export_file",args:{artifact:"project",outputPath:exported}}]);
        expectOk(upgraded!);
        const portable=JSON.parse(await readFile(exported,"utf8"));
        bindModelLibrary(portable,modelLibrary);
        await writeFile(path.join(workspace,"project.icproj.json"),JSON.stringify(portable));
      }
      results = await runLocal(mcp, workspace, calls);
    } catch (error) {
      if (!(error instanceof CanvasRefusedError)) throw error;
      throw new BackendError("VALIDATION_FAILED", `Canvas refused the generated Project: ${error.message}`,
        { process: error.details, validation: { canvasMcp: mcp.version, opened: false, refusal: error.message } });
    }
    const byTool = (tool: string) => expectOk(results.find((r) => r.tool === tool)!);
    const connected = byTool("connect");
    const labels = instanceIds.length ? byTool("apply_actions") : null;
    const verified = byTool("verify");
    const diagnostics: Diagnostic[] = byTool("inspect").items ?? [];
    const netlist = byTool("netlist_code").netlist;
    if(modelLibrary!==undefined)checkModelExport(netlist);
    const rendered = results.find((r) => r.tool === "render")!;
    expectOk(rendered);
    const svg = rendered.content.find((block) => block.mimeType === "image/svg+xml");
    if (!svg?.data) throw new BackendError("CANVAS_CHECK_FAILED", "Canvas render returned no SVG");
    byTool("export_file");
    const checked = JSON.parse(await readFile(exported, "utf8"));
    if(modelLibrary!==undefined)verifyModelLibrary(checked,modelLibrary);
    const nets = report.retainedNetEndpoints ?? [];
    if (report.retainedNetEndpoints) {
      const actualIds = (checked.documents[0].nets ?? []).map((n: {id:string}) => n.id).sort();
      const expectedIds = nets.map(n => n.id).sort();
      if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds))
        throw new BackendError("CONNECTIVITY_MISMATCH", "Canvas read back a different set of nets");
    }
    // Reopen the exported artifact. Portable files store route anchors and can
    // inherit instance parameters, so their JSON isn't a terminal membership table.
    await writeFile(path.join(workspace, "project.icproj.json"), JSON.stringify(checked));
    const reads = nets.length ? await runLocal(mcp, workspace,
      nets.map(n => ({tool:"inspect", args:{target:{kind:"net", id:n.id}}}))) : [];
    const membership = (pins: Array<{instanceId:string; pinName:string}>) =>
      pins.map(p => JSON.stringify([p.instanceId, p.pinName])).sort();
    const grounds = new Map(report.groundNetIdentities?.map((identity) => [identity.id, identity]));
    for (const [index, net] of nets.entries()) {
      const readback = expectOk(reads[index]!);
      if (JSON.stringify(membership(readback.terminals)) !== JSON.stringify(membership(net.terminals)))
        throw new BackendError("CONNECTIVITY_MISMATCH", "Canvas read back different endpoints for net " + net.id);
      const ground = grounds.get(net.id);
      if (ground) {
        const { name, scope, powerDomain } = readback;
        if (name !== ground.name || scope !== ground.scope || powerDomain !== ground.powerDomain)
          throw new BackendError("CONNECTIVITY_MISMATCH", `Canvas read back different ground identity for ${ground.sourceName}`,
            { expected: ground, actual: { name, scope, powerDomain } });
        grounds.delete(net.id);
      }
    }
    if (report.retainedNetEndpoints && grounds.size)
      throw new BackendError("CONNECTIVITY_MISMATCH", "Ground net is missing from retained endpoint evidence",
        { groundNetIds: [...grounds.keys()] });
    const classes = classify(diagnostics, project, report);
    const blocking = classes.blockingErc.length + classes.blockingVisual.length > 0;
    // Local mode changes with each MCP release; name the one the symbols came from.
    const testedWith = report.canvasSymbols?.canvasMcp ?? null;
    const validation = {
      canvasMcp: mcp.version, testedWithCanvasMcp: testedWith,
      retainedConnectivityReadback: report.retainedNetEndpoints ? "passed" : "not-run",
      groundIdentityReadback: report.retainedNetEndpoints && report.groundNetIdentities?.length ? "passed" : "not-run",
      ...(testedWith && testedWith !== mcp.version ? { canvasMcpWarning:
        `Converted with Canvas MCP ${testedWith} symbols, checked with ${mcp.version}; results may differ` } : {}),
      opened: connected.mode, projectFileVersion: checked.schemaVersion,
      counts: verified, labelArrangement: labels && { instanceIds, warnings: labels.warnings ?? [] },
      netlist: { status: netlist?.status, text: netlist?.text ?? null }, ...classes,
    };
    return { project: checked, svg: Buffer.from(svg.data, "base64").toString("utf8"), validation, blocking,
      warnings: diagnostics.length > 0 };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

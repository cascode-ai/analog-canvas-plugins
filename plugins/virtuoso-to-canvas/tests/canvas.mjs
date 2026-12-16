// The pinned Canvas MCP that tests check results with (CANVAS_MCP, ANALOG_CANVAS_HEADLESS).
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {canvasMcpFromEnvironment, runLocal} from '../dist/packages/canvas-local/index.js';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import {blockSymbol} from '../dist/packages/virtuoso-import/adapter/generic-box.js';
import {createSymbolResolver, loadCanvasSymbols} from '../packages/virtuoso-import/engine/canvas_geometry.mjs';

/** Resolves built-in symbols from the generated table and the Project's generic boxes. */
export function resolverFor(project) {
  return createSymbolResolver(loadCanvasSymbols(), Object.fromEntries((project.externalSubcircuitDefinitions ?? [])
    .map(definition => {const symbol = blockSymbol(definition); return [symbol.id, symbol];})));
}

export const root = fileURLToPath(new URL('../', import.meta.url));
export const canvas = canvasMcpFromEnvironment(path.join(root, '.build'));
if (!canvas) throw new Error('Set CANVAS_MCP and ANALOG_CANVAS_HEADLESS to the pinned Canvas MCP release');

/** An empty one-Cell schema 48 Project, the shape the converter writes. */
export function emptyProject(name) {
  const document = {id: 'doc-' + name, name, revision: 0, sourceStatus: 'in-sync',
    netlist: {name, terminals: [], formalParameters: []}, instances: [], nets: [], connectivityEvidence: [],
    routes: [], junctions: [], annotations: [], presentation: {styleProfileId: 'razavi-textbook-v1', grid: 10,
      compactness: 'normal'}, layoutGroups: [], constraints: [], noConnects: [], drafting: {objects: []}};
  return {schemaVersion: 48, id: 'project-' + name, name, source: {entry: null, dialect: 'none', sourcePolicy: 'copy',
    files: []}, symbolLibrary: {id: 'razavi-symbols', version: '1', hash: 'razavi-reference-v1'}, structureRevision: 0,
    topDocumentId: document.id, documents: [document], externalSubcircuitDefinitions: [], simulationSetups: []};
}

/** Opens a Project with the pinned Canvas MCP and returns each call's parsed result. */
export async function withCanvas(project, calls) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'virtuoso-to-canvas-test-'));
  try {
    await writeFile(path.join(workspace, 'project.icproj.json'), JSON.stringify(project));
    const results = await runLocal(canvas, workspace, calls);
    for (const result of results)
      if (!result.ok) throw new Error(`Canvas ${result.tool} failed: ${JSON.stringify(result.value).slice(0, 2000)}`);
    return results.map(result => result.value);
  } finally {
    await rm(workspace, {recursive: true, force: true});
  }
}

/** Reopen the converter output and read back the Project saved by Canvas. */
export async function reopenProject(project) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vc-readback-'));
  try {
    const outputPath = path.join(dir, 'saved.icproj.json');
    await withCanvas(project, [{tool: 'export_file', args: {artifact: 'project', outputPath}}]);
    return JSON.parse(await readFile(outputPath, 'utf8'));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

/** Canvas's diagnostics for a Project, as `inspect` lists them. */
export async function canvasDiagnostics(project) {
  const [inspected] = await withCanvas(project, [{tool: 'inspect', args: {target: {kind: 'diagnostics'}}}]);
  return inspected.items;
}

/** Exercise the same in-memory projection the receiving plugin uses. */
export async function projectCell(workspace, project, outputPath) {
  const engine = await import(pathToFileURL(process.env.ANALOG_CANVAS_HEADLESS));
  const documentId = project.topDocumentId;
  if (engine.projectCellForPlugin) {
    return engine.projectCellForPlugin(engine.parseProject(JSON.stringify(project)), documentId);
  }
  const [reply] = await runLocal(canvas, workspace, [
    {tool:"export_file",args:{artifact:"eda-source-v3",documentId,outputPath}},
  ]);
  if (!reply.ok) return {status:"blocked", diagnostics:[reply.value.error]};
  return {status:"ready", source:JSON.parse(await readFile(outputPath,"utf8"))};
}

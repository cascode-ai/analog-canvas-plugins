import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runLocal } from '../dist/packages/canvas-local/index.js';
import { loadCatalog } from '../dist/packages/virtuoso-import/adapter/index.js';

// Schema 48 names x and y. Recent portable Projects compact Symbol coordinates as pairs.
function expandPoint(value) {
  return Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
    ? { x: value[0], y: value[1] }
    : value;
}
function expandSymbol(key, value) {
  if (key === 'points') return value.map(expandPoint);
  if (['at', 'from', 'to', 'center', 'preferredLanding', 'landing'].includes(key)) return expandPoint(value);
  return value;
}

// Adding custom artwork makes componentDefinitions exhaustive. Capture exactly
// the built-ins the converter can emit, through the same public export users get.
export async function captureComponents(root, workspace, mcp) {
  const catalog = await loadCatalog({ root });
  const ids = [...new Set([...catalog.map((c) => c.id), 'vdd-port', 'named-ground'])].sort();
  const port = 'capture-port',
    net = 'capture-net';
  const doc = {
    id: 'capture',
    name: 'Capture',
    revision: 0,
    sourceStatus: 'in-sync',
    netlist: {
      name: 'Capture',
      formalParameters: [],
      terminals: [{ id: 'formal', name: 'P', direction: 'passive', netId: net, interfaceInstanceIds: [port] }],
    },
    instances: ids.map((symbolId, i) => ({
      id: 'capture-' + symbolId,
      symbolId,
      placement: { position: { x: i * 300, y: 0 }, rotation: 0, mirror: 'none' },
    })),
    nets: [{ id: net, terminals: [{ instanceId: port, pinName: 'P' }] }],
    connectivityEvidence: [],
    routes: [],
    junctions: [],
    annotations: [],
    presentation: { styleProfileId: 'razavi-textbook-v1', grid: 10, compactness: 'normal' },
    layoutGroups: [],
    constraints: [],
    noConnects: [],
    drafting: { objects: [] },
  };
  await writeFile(
    path.join(workspace, 'project.icproj.json'),
    JSON.stringify({
      schemaVersion: 48,
      id: 'capture-project',
      name: 'Capture',
      source: { entry: null, dialect: 'none', sourcePolicy: 'copy', files: [] },
      symbolLibrary: { id: 'razavi-symbols', version: '1', hash: 'razavi-reference-v1' },
      structureRevision: 0,
      topDocumentId: doc.id,
      documents: [doc],
      externalSubcircuitDefinitions: [],
      simulationSetups: [],
    }),
  );
  const outputPath = path.join(workspace, 'captured.icproj.json');
  const [result] = await runLocal(mcp, workspace, [
    { tool: 'export_file', args: { artifact: 'project', outputPath } },
  ]);
  if (!result.ok) throw Error('Canvas refused to capture built-in definitions: ' + JSON.stringify(result.value));
  const definitions = JSON.parse(await readFile(outputPath, 'utf8'), expandSymbol).componentDefinitions;
  if (ids.some((id) => !definitions.some((d) => d.symbol.id === id)))
    throw Error('Incomplete Canvas component capture');
  const file = path.join(root, 'packages/virtuoso-import/engine/canvas-components.json');
  await writeFile(file, '[\n' + definitions.map((d) => '  ' + JSON.stringify(d)).join(',\n') + '\n]\n');
}

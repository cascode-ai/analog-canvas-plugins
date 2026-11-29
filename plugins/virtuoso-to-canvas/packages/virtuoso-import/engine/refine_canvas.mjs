// Refine the converter's schema 48 Project in place, then check its structure.
// Canvas itself checks the result later: see adapter/canvas-check.ts.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { refineBoxRoutes } from './box_routes.mjs';
import { trimBulkRoutes } from './bulk_routes.mjs';
import { placePortLabels } from './port_labels.mjs';
import { alignEndMarkers } from './align_end_markers.mjs';
import { applySdbTemplates } from './sdb_templates.mjs';
import { PROJECT_SCHEMA_VERSION, createSymbolResolver, loadCanvasSymbols, resolveEndpointPoint,
  resolveRouteGeometry, routeEnd } from './canvas_geometry.mjs';

const [file, stubLength = '40', customSymbolsFile] = process.argv.slice(2);
const sibling = suffix => file.replace('.icproj.json', suffix);
const project = JSON.parse(fs.readFileSync(file, 'utf8'));
if (project.schemaVersion !== PROJECT_SCHEMA_VERSION || project.documents?.length !== 1) {
  fs.writeFileSync(sibling('.validation.json'), JSON.stringify({structureValid: false,
    reason: `Expected one schema ${PROJECT_SCHEMA_VERSION} document`}, null, 2));
  console.error('Generated project is not a one-Cell schema 48 Project.');
  process.exit(1);
}
const customSymbols = customSymbolsFile ? JSON.parse(fs.readFileSync(customSymbolsFile, 'utf8')) : {};
const resolver = createSymbolResolver(loadCanvasSymbols(), customSymbols);
const doc = project.documents[0];
const originalNets = structuredClone(doc.nets);
const timings = {};
function timed(name, fn) {
  const start=performance.now();
  console.error(`[refine:start] ${name}`);
  const result=fn();
  timings[name]=Math.round(performance.now()-start);
  console.error(`[refine:done] ${name} ${timings[name]}ms`);
  return result;
}
const boxRoutes = timed('boxRoutes',()=>refineBoxRoutes(doc, resolver,{stubLength:Number(stubLength)}));
doc.revision++;
const bulkJoins = timed('bulkJoins',()=>trimBulkRoutes(doc,resolver));
const sdbTemplates = timed('sdbTemplates',()=>applySdbTemplates(doc, resolver));
const endMarkers = timed('endMarkers',()=>alignEndMarkers(doc,resolver));
const portLabelChanges = timed('portLabels',()=>placePortLabels(doc,resolver));
assert.deepEqual(doc.nets, originalNets, 'Route refinement changed electrical membership');
doc.revision++;

// Every wire must still end on a drawn pin or junction and resolve to segments.
const unresolved = [];
let diagonalSegments = 0;
for (const route of doc.routes) {
  for (const endpoint of [route.start, routeEnd(route)])
    if (!resolveEndpointPoint(doc, resolver, endpoint)) unresolved.push({routeId: route.id, endpoint});
  for (const segment of resolveRouteGeometry(doc, resolver, route)?.segments ?? [])
    if (segment.from.x !== segment.to.x && segment.from.y !== segment.to.y) diagonalSegments++;
}
const validation = {structureValid: unresolved.length === 0, endpointsResolved: 2 * doc.routes.length - unresolved.length,
  unresolvedEndpoints: unresolved, diagonalSegments};
fs.writeFileSync(sibling('.validation.json'), JSON.stringify(validation, null, 2));
fs.writeFileSync(sibling('.refinement.json'), JSON.stringify({boxRoutes, bulkJoins, timings, endMarkers, sdbTemplates,
  portLabelChanges, electricalMembershipVerified: true}, null, 2));
if (unresolved.length) {
  console.error('Refined project has wire ends that no pin or junction resolves.');
  process.exit(1);
}
fs.writeFileSync(file, JSON.stringify(project, null, 2) + '\n');
console.log(JSON.stringify({routes: doc.routes.length, diagonalSegments}));

// Regenerates packages/virtuoso-import/engine/canvas-symbols.json from the
// pinned Canvas MCP's built-in catalog, so a Canvas symbol change shows up as
// a diff of this file in the upgrade pull request.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import {captureComponents} from "./capture-components.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canvasMcpFromEnvironment, readResource } from "../dist/packages/canvas-local/index.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(root, "packages/virtuoso-import/engine/canvas-symbols.json");
const uri = "analog-canvas://catalog/builtins";

const mcp = canvasMcpFromEnvironment(path.join(root, ".build"));
if (!mcp) throw new Error("Set CANVAS_MCP and ANALOG_CANVAS_HEADLESS to the pinned Canvas MCP release");
const scratch = await mkdtemp(path.join(os.tmpdir(), "virtuoso-to-canvas-symbols-"));
try {
  const catalog = JSON.parse(await readResource(mcp, path.join(scratch, "workspace"), uri));
  if (catalog.format !== "icm-razavi-authoring-catalog-v1")
    throw new Error(`Unsupported Canvas catalog format: ${catalog.format}`);
  // Project only the scheduled geometry and electrical names consumed by the adapter.
  const electrical = new Set(["nmos", "pmos", "npn", "pnp", "resistor", "capacitor",
    "current-source", "voltage-source", "pulse-voltage-source", "voltage-controlled-switch"]);
  const symbols = catalog.symbols.map(({symbolId, name, defaultVariantId, bounds, pins, variants, parameters}) => ({
    symbolId, name, defaultVariantId, bounds, pins, variants,
    parameters: electrical.has(symbolId) ? (parameters ?? []).map(({name}) => ({name})) : [],
  })).sort((a, b) => a.symbolId.localeCompare(b.symbolId, "en"));
  const header = { format: "virtuoso-to-canvas.canvas-symbols.v1",
    generatedFrom: { canvasMcp: mcp.version, resource: uri } };
  const text = JSON.stringify(header, null, 2).replace(/\n}$/, ",\n") +
    `  "primitives": [],\n  "symbols": [\n` +
    symbols.map((symbol) => "    " + JSON.stringify(symbol)).join(",\n") + "\n  ]\n}\n";
  JSON.parse(text);
  await writeFile(output, text);
  await captureComponents(root, scratch, mcp);
  console.log(`Canvas MCP ${mcp.version}: ${symbols.length} symbols -> ${path.relative(root, output)}`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

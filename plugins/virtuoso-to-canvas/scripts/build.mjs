// Compiles the converter, prepares the test Python and regenerates the Canvas
// symbol table from the pinned Canvas MCP (CANVAS_MCP, ANALOG_CANVAS_HEADLESS).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
if (Number(process.versions.node.split(".")[0]) < 24)
  throw new Error("virtuoso-to-canvas requires Node.js 24 or newer");

function run(command, args) {
  console.log(`> ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"]);

// Tests run Python from the plugin's own .venv; the converter needs only the standard library.
const venvPython = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
if (!existsSync(venvPython)) {
  const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  run(python, ["-m", "venv", path.join(root, ".venv")]);
}

run(process.execPath, [path.join(root, "scripts/generate-canvas-symbols.mjs")]);

// Runs the Node and Python tests with the plugin's .venv Python against the
// pinned Canvas MCP (CANVAS_MCP, ANALOG_CANVAS_HEADLESS), as CI provides them.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
if (!process.env.CANVAS_MCP || !process.env.ANALOG_CANVAS_HEADLESS)
  throw new Error("Set CANVAS_MCP and ANALOG_CANVAS_HEADLESS to the pinned Canvas MCP release before testing");
const python = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
if (!existsSync(python)) throw new Error("Run the build first: it creates the test .venv");
const env = { ...process.env, VC_PYTHON: python, PYTHONDONTWRITEBYTECODE: "1" };

function run(command, args) {
  console.log(`> ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

const tests = readdirSync(path.join(root, "tests")).filter((name) => name.endsWith(".test.mjs")).sort()
  .map((name) => path.join("tests", name));
const node = run(process.execPath, ["--test", "--test-concurrency=4", ...tests]);
const unit = run(python, ["-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"]);
process.exitCode = node || unit;

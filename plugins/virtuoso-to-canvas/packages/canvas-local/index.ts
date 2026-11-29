// Drives a released Canvas MCP in local mode (`--local <dir> --http batch`).
// Local mode is public but not stable, so callers record the version they ran.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export interface CanvasMcp {
  bin: string;
  version: string;
  headless?: string;
}
export interface LocalCall {
  tool: string;
  args: Record<string, unknown>;
}
export interface LocalResult {
  tool: string;
  ok: boolean;
  /** Parsed JSON of the first text block, when it is JSON. */
  value: any;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

export class CanvasMcpError extends Error {
  constructor(message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}
/** The MCP ran but would not open the Project file: Canvas rejects its content. */
export class CanvasRefusedError extends CanvasMcpError {}

function packageVersion(bin: string): string {
  const manifest = path.join(path.dirname(bin), "..", "package.json");
  const json = JSON.parse(readFileSync(manifest, "utf8"));
  if (json.name !== "@analog-canvas/mcp-server") throw new CanvasMcpError(`Not a Canvas MCP package: ${manifest}`);
  return String(json.version);
}

/** The files of an npm tarball under `package/`, without trusting its paths. */
function extractPackage(tgz: string, into: string): void {
  const tar = gunzipSync(readFileSync(tgz));
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) =>
      header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const name = (prefix ? prefix + "/" : "") + field(0, 100);
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1) || "0";
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type !== "0") continue;
    const parts = name.split("/");
    if (parts[0] !== "package" || parts.some((part) => part === ".." || part === "") || path.isAbsolute(name))
      throw new CanvasMcpError(`Unsafe path in Canvas MCP package: ${name}`);
    const target = path.join(into, ...parts);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

/**
 * Accepts the released `analog-canvas-mcp-server-<v>.tgz`, a directory holding
 * that package (or its `package/` folder), or the package's bin file.
 */
export function resolveCanvasMcp(spec: string, options: { cacheDir: string; headless?: string }): CanvasMcp {
  const target = path.resolve(spec);
  if (!existsSync(target)) throw new CanvasMcpError(`Canvas MCP not found: ${target}`);
  let bin: string;
  if (statSync(target).isFile() && target.endsWith(".tgz")) {
    const digest = createHash("sha256").update(readFileSync(target)).digest("hex").slice(0, 16);
    const unpacked = path.join(path.resolve(options.cacheDir), `canvas-mcp-${digest}`);
    bin = path.join(unpacked, "package", "bin", "analog-canvas-mcp.mjs");
    if (!existsSync(bin)) {
      const staging = `${unpacked}.partial-${process.pid}`;
      rmSync(staging, { recursive: true, force: true });
      extractPackage(target, staging);
      rmSync(unpacked, { recursive: true, force: true });
      renameSync(staging, unpacked);
    }
  } else if (statSync(target).isDirectory()) {
    bin = [path.join(target, "bin", "analog-canvas-mcp.mjs"), path.join(target, "package", "bin", "analog-canvas-mcp.mjs")]
      .find((candidate) => existsSync(candidate)) ?? "";
    if (!bin) throw new CanvasMcpError(`No bin/analog-canvas-mcp.mjs in ${target}`);
  } else {
    bin = target;
  }
  const headless = options.headless ? path.resolve(options.headless) : undefined;
  if (headless && !existsSync(headless)) throw new CanvasMcpError(`Canvas headless bundle not found: ${headless}`);
  return { bin, version: packageVersion(bin), ...(headless ? { headless } : {}) };
}

/** CANVAS_MCP and ANALOG_CANVAS_HEADLESS, as the plugins repository provides them. */
export function canvasMcpFromEnvironment(cacheDir: string, env = process.env): CanvasMcp | undefined {
  if (!env.CANVAS_MCP) return undefined;
  return resolveCanvasMcp(env.CANVAS_MCP, { cacheDir, headless: env.ANALOG_CANVAS_HEADLESS });
}

function parseResult(tool: string, line: string): LocalResult {
  const raw = JSON.parse(line);
  const content = Array.isArray(raw.content) ? raw.content : [];
  const text = content.find((block: { type: string }) => block.type === "text")?.text;
  let value: any = text;
  try {
    value = text === undefined ? undefined : JSON.parse(text);
  } catch {
    /* Plain-text summaries stay text. */
  }
  const ok = !raw.isError && !(value && typeof value === "object" && value.ok === false);
  return { tool, ok, value, content };
}

/** Runs the calls in one process against `<workspace>/project.icproj.json`. */
export async function runLocal(
  mcp: CanvasMcp,
  workspace: string,
  calls: LocalCall[],
  options: { create?: boolean; timeoutMs?: number } = {},
): Promise<LocalResult[]> {
  const args = [mcp.bin, "--local", workspace, ...(options.create ? ["--new"] : []), "--http", "batch"];
  const env = { ...process.env, ...(mcp.headless ? { ANALOG_CANVAS_HEADLESS: mcp.headless } : {}) };
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 300_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new CanvasMcpError(`Cannot start Canvas MCP: ${error.message}`));
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ stdout, stderr });
    });
    child.stdin.end(calls.map((call) => JSON.stringify(call)).join("\n") + "\n");
  });
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim());
  const refusal = /^Local workspace: (.+)$/m.exec(stderr);
  if (lines.length !== calls.length && refusal)
    throw new CanvasRefusedError(refusal[1]!, { stderr, stdout });
  if (lines.length !== calls.length)
    throw new CanvasMcpError(`Canvas MCP ${mcp.version} could not open the workspace: ${stderr.trim() || "no output"}`,
      { stderr, stdout });
  return lines.map((line, index) => parseResult(calls[index]!.tool, line));
}

/** Reads one MCP resource, such as analog-canvas://catalog/builtins. */
export async function readResource(mcp: CanvasMcp, workspace: string, uri: string): Promise<string> {
  const env = { ...process.env, ...(mcp.headless ? { ANALOG_CANVAS_HEADLESS: mcp.headless } : {}) };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcp.bin, "--local", workspace, "--new", "--http", "resource"], { env });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new CanvasMcpError(`Cannot read ${uri}: ${stderr.trim()}`));
      resolve(JSON.parse(stdout).text);
    });
    child.stdin.end(uri);
  });
}

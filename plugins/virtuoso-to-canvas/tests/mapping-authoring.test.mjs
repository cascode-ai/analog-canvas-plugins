import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixture } from "./fixture.mjs";

const cli = fileURLToPath(new URL("../dist/packages/cli/src/main.js", import.meta.url));
const device = "exampleLib/customImpedance";
const rule = { symbol: "resistor", pins: { PLUS: "1", MINUS: "2" }, parameters: { r: "value" } };
const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
function run(...args) {
  const env = { ...process.env };
  delete env.CANVAS_MCP;
  delete env.ANALOG_CANVAS_HEADLESS;
  const child = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
  if (child.error) throw child.error;
  return JSON.parse(child.status === 0 ? child.stdout : child.stderr);
}
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vc-mapping-author-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = fixture();
  for (const instance of source.instances) {
    [instance.library, instance.cell] = device.split("/");
  }
  return { source, snapshot: path.join(dir, "source.json"), dir };
}

test("prepare exposes per-instance source evidence, including missing model or unit metadata", async t => {
  const { source, snapshot, dir } = await setup(t);
  const [first, second] = source.instances;
  first.effectiveCdfParameters[0].units = "resistance";
  first.simulationInfo.simulators[0].modelName = "demo_res";
  delete second.simulationInfo;
  source.symbols[0].terminals.push({ name: "SENSE", pins: [] });
  await fs.writeFile(snapshot, JSON.stringify(source));
  const out = path.join(dir, "prepared");
  const prepared = run("prepare", snapshot, "--out", out, "--mappings", path.join(dir, "personal.json"));
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const { symbols } = await read(path.join(out, "catalog.json"));
  const target = symbols.find(symbol => symbol.id === "resistor");
  assert.equal(target.conversion, "supported");
  assert.deepEqual(target.pins, ["1", "2"]);
  assert.deepEqual(target.mappingParameters, ["value"]);
  const [item] = (await read(path.join(out, "devices.json"))).items;
  assert.equal(item.device, device);
  assert.deepEqual(item.instances, ["R1", "R2"]);
  const [a, b] = item.evidence;
  assert.deepEqual(a.master, { library: "exampleLib", cell: "customImpedance", view: "symbol" });
  assert.equal(a.instanceId, "R1");
  assert.equal(a.symbolId, "res-symbol");
  assert.deepEqual(a.pins.find(p => p.name === "PLUS"), { name: "PLUS", netId: "VIN" });
  assert.deepEqual(a.pins.find(p => p.name === "SENSE"), { name: "SENSE", netId: null });
  assert.deepEqual(a.properties.find(p => p.name === "r"), { name: "r", type: "string", value: "Rbias" });
  assert.deepEqual(a.effectiveCdfParameters[0], { name: "r", type: "string", value: "1k", units: "resistance" });
  assert.deepEqual(a.simulationInfo, first.simulationInfo);
  assert.equal(b.instanceId, "R2");
  assert.equal(b.effectiveCdfParameters[0].units, undefined);
  assert.deepEqual(b.simulationInfo, { status: "unavailable", simulators: [] });
});

test("a proposed mapping can be previewed without writes, saved, and replayed offline", async t => {
  const { source, snapshot, dir } = await setup(t);
  await fs.writeFile(snapshot, JSON.stringify(source));
  const settings = path.join(dir, "settings.json");
  const personal = path.join(dir, "new-directory", "mappings.json");
  const save = (...flags) => run("save-mappings", snapshot, "--settings", settings, "--mappings", personal, ...flags);
  await fs.writeFile(settings, JSON.stringify({ version: 1, devices: { [device]: null } }));
  const added = save("--dry-run");
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(added.result.changes, [{ device, after: null }]);
  await assert.rejects(fs.stat(path.dirname(personal)), { code: "ENOENT" });
  assert.equal(save().ok, true);
  const original = await fs.readFile(personal);
  await fs.writeFile(settings, JSON.stringify({ version: 1, devices: { [device]: rule } }));
  const preview = save("--dry-run");
  const canonical = { ...rule, omitPins: [] };
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.deepEqual(preview.result.changes, [{ device, before: null, after: canonical }]);
  assert.deepEqual(await fs.readFile(personal), original);
  assert.equal(save().error.code, "MAPPING_CONFLICT");
  assert.equal(save("--replace").ok, true);
  assert.deepEqual((await read(personal)).devices[device], canonical);
  assert.deepEqual(save("--dry-run").result.changes, []);

  const outputs = [];
  for (const name of ["first", "replay"]) {
    const out = path.join(dir, name);
    const result = run("convert", snapshot, "--mappings", personal, "--out", out);
    assert.equal(result.ok, true, JSON.stringify(result));
    outputs.push(await fs.readFile(path.join(out, "project.icproj.json")));
  }
  assert.deepEqual(outputs[0], outputs[1]);
  const { instances } = JSON.parse(outputs[0]).documents[0];
  for (const reference of ["R1", "R2"]) {
    const mapped = instances.find(instance => instance.reference === reference);
    assert.equal(mapped.symbolId, "resistor");
    assert.equal(mapped.netlist.parameters.value, "{Rbias}");
  }
});

test("read-only validation identifies the rule and any incompatible instance before saving", async t => {
  const { source, snapshot, dir } = await setup(t);
  const second = source.instances[1];
  second.properties = second.properties.filter(p => p.name !== "r");
  second.effectiveCdfParameters = second.effectiveCdfParameters.filter(p => p.name !== "r");
  await fs.writeFile(snapshot, JSON.stringify(source));
  const settings = path.join(dir, "settings.json"), personal = path.join(dir, "personal.json");
  async function validate(devices) {
    await fs.writeFile(settings, JSON.stringify({ version: 1, devices }));
    const result = run("save-mappings", snapshot, "--settings", settings, "--mappings", personal, "--dry-run");
    assert.equal(result.ok, false);
    return result.error;
  }
  const invalid = { ...rule, parameters: { r: "wrong-target" } };
  for (const key of [device, "anotherLib/unused"]) {
    const error = await validate({ [key]: invalid });
    assert.equal(error.code, "UNKNOWN_TARGET_PARAMETER");
    assert.equal(error.details.device, key);
  }
  const mismatch = await validate({ [device]: rule });
  assert.equal(mismatch.code, "INSTANCE_MAPPING_MISMATCH");
  assert.equal(mismatch.details.device, device);
  assert.equal(mismatch.details.instanceId, "R2");
  await assert.rejects(fs.stat(personal), { code: "ENOENT" });
});

test("preview and save validate every instance sharing a mapping across source views", async t => {
  const { source, snapshot, dir } = await setup(t);
  const [incompatible, compatible] = source.instances;
  incompatible.view = "symbol-alt";
  compatible.view = "symbol";
  incompatible.properties = incompatible.properties.filter(p => p.name !== "r");
  incompatible.effectiveCdfParameters = incompatible.effectiveCdfParameters.filter(p => p.name !== "r");
  const settings = path.join(dir, "proposal.json"), personal = path.join(dir, "personal.json");
  await fs.writeFile(settings, JSON.stringify({ version: 1, devices: { [device]: rule } }));
  for (const instances of [[incompatible, compatible], [compatible, incompatible]]) {
    await fs.writeFile(snapshot, JSON.stringify({ ...source, instances }));
    for (const flags of [["--dry-run"], []]) {
      const result = run("save-mappings", snapshot, "--settings", settings, "--mappings", personal, ...flags);
      assert.equal(result.ok, false);
      assert.equal(result.error.details.device, device);
      assert.equal(result.error.details.instanceId, "R1");
      assert.equal(result.error.details.view, "symbol-alt");
      await assert.rejects(fs.stat(personal), { code: "ENOENT" });
    }
  }
});

test("a pin unique to a source view identifies the incompatible instance", async t => {
  const { source, snapshot, dir } = await setup(t);
  const alternate = structuredClone(source.symbols[0]);
  alternate.id = "sense-variant";
  alternate.terminals.push({ name: "SENSE", pins: [] });
  source.symbols.push(alternate);
  source.instances[1].view = "sense";
  source.instances[1].symbolId = alternate.id;
  await fs.writeFile(snapshot, JSON.stringify(source));
  const settings = path.join(dir, "proposal.json");
  await fs.writeFile(settings, JSON.stringify({ version: 1, devices: { [device]: rule } }));
  const { error } = run("save-mappings", snapshot, "--settings", settings, "--mappings", path.join(dir,"personal.json"), "--dry-run");
  assert.equal(error.code, "PIN_COVERAGE");
  assert.equal(error.details.instanceId, "R2");
  assert.equal(error.details.view, "sense");
});

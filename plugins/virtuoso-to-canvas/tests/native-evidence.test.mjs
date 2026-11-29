import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";
import * as core from "../dist/packages/virtuoso-import/core/index.js";

function example() {
  const s = fixture();
  s.instances = [s.instances[0]];
  const i = s.instances[0];
  i.id = "L<0:1>";
  i.name = i.id;
  i.arrayCount = 2;
  const [a, b] = i.terminals;
  a.netId = "IN<1>,CLK";
  b.netId = "<*2>REF";
  s.nets = [a, b].map((t, index) => ({
    id: t.netId,
    name: t.netId,
    isGlobal: false,
    numBits: 2,
    terminals: [{ instanceId: i.id, pinName: t.name }],
  }));
  s.shapes = [];
  s.terminals = [
    {
      id: "input",
      name: "PIN<1:0>",
      netId: a.netId,
      direction: "input",
      pins: [],
    },
  ];
  s.nativeConnectivity = {
    version: 1,
    instances: [{ id: i.id, members: ["L<0>", "L<1>"] }],
    nets: [
      { id: a.netId, members: ["IN<1>", "CLK"], signalNames: ["IN<1>", "CLK"] },
      { id: b.netId, members: ["REF", "REF"], signalNames: ["REF", "REF"] },
    ],
    pins: [a, b].map((t) => ({
      instanceId: i.id,
      pin: t.name,
      members: [t.name],
      masterWidth: 1,
      width: 2,
      widthOK: true,
    })),
    ports: [{ id: "input", members: ["PIN<1>", "PIN<0>"], width: 2 }],
    signals: [
      {
        name: "IN<1>",
        pins: [{ instanceId: i.id, pin: a.name, offset: 0 }],
        ports: [{ id: "input", offset: 0 }],
      },
      {
        name: "CLK",
        pins: [{ instanceId: i.id, pin: a.name, offset: 1 }],
        ports: [{ id: "input", offset: 1 }],
      },
      {
        name: "REF",
        pins: [
          { instanceId: i.id, pin: b.name, offset: 0 },
          { instanceId: i.id, pin: b.name, offset: 1 },
        ],
        ports: [],
      },
    ],
  };
  return s;
}
test("a filtered snapshot drops full-view evidence and preserves the original export", () => {
  const source = example();
  const rules = {version:1,devices:{"analogLib/res":{omit:true}}};
  const {snapshot} = core.projectMappings(source, rules, []);
  assert.equal(snapshot.nativeConnectivity, undefined);
  assert.equal(core.readNativeConnectivity(source).endpoints.length, 4);
});
test("source member order, mixed signal names, broadcasts and ports agree with scalar OA backlinks", () => {
  const s = example(),
    e = core.readNativeConnectivity(s);
  assert.deepEqual(e.instances[0].members, ["L<0>", "L<1>"]);
  assert.deepEqual(
    e.endpoints.map((p) => [p.instance, p.pin, p.net]),
    [
      ["L<0>", "PLUS", "IN<1>"],
      ["L<1>", "PLUS", "CLK"],
      ["L<0>", "MINUS", "REF"],
      ["L<1>", "MINUS", "REF"],
    ],
  );
  assert.deepEqual(
    e.ports.map((p) => [p.port, p.net, p.direction]),
    [
      ["PIN<1>", "IN<1>", "input"],
      ["PIN<0>", "CLK", "input"],
    ],
  );
  s.nativeConnectivity.signals[0].pins[0].offset = 1;
  assert.throws(() => core.readNativeConnectivity(s), {
    code: "NATIVE_EVIDENCE_MISMATCH",
  });
  delete s.nativeConnectivity;
  assert.doesNotThrow(() => core.validateSnapshot(s));
  assert.throws(() => core.readNativeConnectivity(s), {
    code: "NATIVE_EVIDENCE_MISSING",
  });
});
test("inconsistent evidence and multidimensional offsets identify their source terminal", () => {
  const s = example(),
    pin = s.nativeConnectivity.pins[0];
  pin.widthOK = false;
  assert.throws(() => core.readNativeConnectivity(s), /L<0:1>\.PLUS/);
  pin.widthOK = true;
  pin.members = ["P<0>", "P<1>"];
  pin.masterWidth = 2;
  assert.throws(() => core.readNativeConnectivity(s), {
    code: "NATIVE_MEMBER_LAYOUT_UNSUPPORTED",
  });
  const alias = example();
  alias.nativeConnectivity.nets[0].signalNames.reverse();
  assert.throws(() => core.readNativeConnectivity(alias), /Net member order/);
});

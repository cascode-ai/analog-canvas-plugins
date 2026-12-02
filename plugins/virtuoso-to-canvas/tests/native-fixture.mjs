import { fixture } from "./fixture.mjs";

export function nativeExample(prefix = "L") {
  const s = fixture();
  s.instances = [s.instances[0]];
  const i = s.instances[0];
  i.id = prefix + "<0:1>";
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
    instances: [{ id: i.id, members: [prefix + "<0>", prefix + "<1>"] }],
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

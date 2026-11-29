import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { prepareMappings } from "../dist/packages/virtuoso-import/core/index.js";
import {
  convertDesign,
  convertNativeSnapshot,
  loadCatalog,
} from "../dist/packages/virtuoso-import/adapter/index.js";
import { canvas, root, withCanvas } from "./canvas.mjs";
import { fixture } from "./fixture.mjs";

const runtime = { root };
const catalog = await loadCatalog(runtime);
const mapping = {
  version: 1,
  devices: {
    "demo/logic_element": {
      symbol: "buffer",
      pins: { INPUT: "A", RESULT: "Y", POWER: "VDD", RETURN: "VSS" },
    },
  },
};
function circuit() {
  const source = fixture();
  source.shapes = [];
  source.nets = [];
  source.terminals = [];
  const pins = [
    ["INPUT", -0.1875, 0, "input"],
    ["RESULT", 0.0625, 0, "output"],
    ["POWER", -0.0625, 0.125, "inputOutput"],
    ["RETURN", -0.0625, -0.125, "inputOutput"],
  ];
  for (const [j, i] of source.instances.entries()) {
    i.library = "demo";
    i.cell = "logic_element";
    i.name = i.id = "X" + (j + 1);
    i.simulationInfo.simulators[0].termOrder = [
      "RESULT",
      "POWER",
      "INPUT",
      "RETURN",
    ];
    i.terminals = pins.map(([name, x, y, direction]) => ({
      name,
      netId: name,
      direction,
      pins: [{ localCenter: [x, y], worldCenter: [x + j, y] }],
    }));
  }
  source.symbols[0].terminals = source.instances[0].terminals.map((t) => ({
    ...t,
    netId: null,
  }));
  for (const [name] of pins)
    source.nets.push({
      id: name,
      name,
      isGlobal: false,
      numBits: 1,
      terminals: source.instances.map((i) => ({
        instanceId: i.id,
        pinName: name,
      })),
    });
  return source;
}

test("configured native gate preserves catalog artwork, physical supplies, OA pin aliases and CDF order in Canvas", async () => {
  const source = circuit();
  const direction = {
    INPUT: [-1, 0],
    RESULT: [1, 0],
    POWER: [0, 1],
    RETURN: [0, -1],
  };
  for (const instance of source.instances)
    for (const terminal of instance.terminals) {
      const [x, y] = terminal.pins[0].worldCenter,
        [dx, dy] = direction[terminal.name];
      source.shapes.push({
        id: instance.id + "-" + terminal.name,
        type: "line",
        layer: "wire",
        netId: terminal.netId,
        points: [
          [x, y],
          [x + dx * 0.25, y + dy * 0.25],
        ],
      });
    }
  assert.equal(
    prepareMappings(source, mapping, catalog).items[0].status,
    "ready",
  );
  const result = await convertDesign(source, mapping, { runtime, canvas });
  const project = result.canvasProject,
    doc = project.documents[0],
    placed = doc.instances.find((i) => i.name === "X1");
  const applied = {
    ...project.defaults.instancesByType[placed.type],
    ...placed,
  };
  assert.equal(applied.variant, "supply-pins");
  assert.equal(project.externalSubcircuitDefinitions.length, 1);
  const external = project.externalSubcircuitDefinitions[0];
  assert.equal(external.name, "logic_element");
  assert.deepEqual(
    external.terminals.map((t) => t.name),
    ["RESULT", "POWER", "INPUT", "RETURN"],
  );
  assert.deepEqual(applied.target, {
    kind: "external-subcircuit",
    definitionId: external.id,
  });
  const definition = project.componentDefinitions.find(
    (c) => c.symbol.id === placed.type,
  );
  const originals = JSON.parse(
    await readFile(
      new URL(
        "../packages/virtuoso-import/engine/canvas-components.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const original = originals.find((c) => c.symbol.id === "buffer").symbol;
  const imported = result.project.componentDefinitions.find(
    (c) => c.symbol.id === placed.type,
  ).symbol;
  assert.deepEqual(imported, { ...original, id: placed.type });
  assert.ok(project.documents[0].routes.length >= 8);
  assert.ok(
    result.validation.netlistDiagnostics.some(
      (d) => d.code === "MODEL_LEGACY_IMPLEMENTATION_UNVERIFIED",
    ),
  );
  assert.deepEqual(
    definition.circuitBinding.terminals.map((p) => [
      external.terminals.find((t) => t.id === p.terminalId).name,
      p.pinName,
    ]),
    [
      ["RESULT", "Y"],
      ["POWER", "VDD"],
      ["INPUT", "A"],
      ["RETURN", "VSS"],
    ],
  );
  const [pins] = await withCanvas(project, [
    {
      tool: "inspect",
      args: { target: { kind: "pins", instanceIds: [placed.id] } },
    },
  ]);
  const positions = Object.fromEntries(
    pins.instances[0].pins.map((p) => [
      p.name,
      [p.localPosition.x, p.localPosition.y],
    ]),
  );
  assert.deepEqual(positions, {
    INPUT: [-30, 0],
    RESULT: [10, 0],
    POWER: [-10, -20],
    RETURN: [-10, 20],
  });
});

test("signal-only gate displays signal contacts and preserves a two-terminal CDF interface", async () => {
  const source = circuit();
  source.nets = source.nets.slice(0, 2);
  source.symbols[0].terminals = source.symbols[0].terminals.slice(0, 2);
  for (const i of source.instances) {
    i.terminals = i.terminals.slice(0, 2);
    i.simulationInfo.simulators[0].termOrder = ["RESULT", "INPUT"];
  }
  const table = {
    version: 1,
    devices: {
      "demo/logic_element": {
        symbol: "buffer",
        pins: { INPUT: "A", RESULT: "Y" },
      },
    },
  };
  assert.equal(
    prepareMappings(source, table, catalog).items[0].status,
    "ready",
  );
  const checked = await convertDesign(source, table, { runtime, canvas });
  const placed = checked.canvasProject.documents[0].instances.find(
    (i) => i.name === "X1",
  );
  const [pins] = await withCanvas(checked.canvasProject, [
    {
      tool: "inspect",
      args: { target: { kind: "pins", instanceIds: [placed.id] } },
    },
  ]);
  assert.deepEqual(pins.instances[0].pins.map((p) => p.name).sort(), [
    "INPUT",
    "RESULT",
  ]);
});

test("prepare reports inconsistent CDF order and accepts a named simulator with complete evidence", async () => {
  const source = circuit();
  for (const i of source.instances)
    i.simulationInfo.simulators.push({
      ...i.simulationInfo.simulators[0],
      name: "other",
      termOrder: ["RETURN", "POWER", "INPUT", "RESULT"],
    });
  assert.equal(
    prepareMappings(source, mapping, catalog).items[0].status,
    "invalid",
  );
  const selected = structuredClone(mapping);
  selected.devices["demo/logic_element"].externalSimulator = "other";
  selected.devices["demo/logic_element"].externalName = "verified_subcircuit";
  assert.equal(
    prepareMappings(source, selected, catalog).items[0].status,
    "ready",
  );
  const result = await convertDesign(source, selected, { runtime });
  assert.equal(
    result.project.externalSubcircuitDefinitions[0].name,
    "verified_subcircuit",
  );
  assert.equal(result.report.representations[0].externalNameSource, "rule");
  assert.deepEqual(
    result.project.externalSubcircuitDefinitions[0].terminals.map(
      (t) => t.name,
    ),
    ["RETURN", "POWER", "INPUT", "RESULT"],
  );
});

test("all eight gate targets reopen with their signal and supply contacts at the released catalog positions", async () => {
  const buffer = [
    ["A", -30, 0],
    ["Y", 10, 0],
  ];
  const twoInputs = [
    ["A", -30, -10],
    ["B", -30, 10],
    ["Y", 30, 0],
  ];
  const threeInputs = [
    ["A", -30, -10],
    ["B", -30, 0],
    ["C", -30, 10],
    ["Y", 30, 0],
  ];
  const gates = [
    ["buffer", buffer, -10, 20],
    [
      "inverter",
      [
        ["A", -30, 0],
        ["Y", 20, 0],
      ],
      -10,
      20,
    ],
    ["nand-gate", twoInputs, -10, 20],
    ["nand-gate-3", threeInputs, -10, 20],
    ["nor-gate", twoInputs, -10, 20],
    ["nor-gate-3", threeInputs, -10, 20],
    [
      "d-flip-flop-q",
      [
        ["D", -40, -10],
        ["CK", -40, 10],
        ["Q", 40, 0],
      ],
      0,
      40,
    ],
    [
      "delay-cell",
      [
        ["A", -40, 0],
        ["Y", 40, 0],
      ],
      0,
      20,
    ],
  ];
  const source = circuit(),
    example = source.instances[0];
  Object.assign(source, { instances: [], symbols: [], nets: [], shapes: [] });
  const table = { version: 1, devices: {} };
  for (const [index, [target, signals, supplyX, supplyY]] of gates.entries()) {
    const cell = "example_" + index,
      symbolId = "symbol-" + index,
      pins = [
        ...signals,
        ["VDD", supplyX, -supplyY],
        ["VSS", supplyX, supplyY],
      ];
    const names = pins.map(([name]) => "P_" + name);
    table.devices["demo/" + cell] = {
      symbol: target,
      pins: Object.fromEntries(pins.map(([name], i) => [names[i], name])),
    };
    for (const j of [0, 1]) {
      const instanceId = "X" + (index * 2 + j),
        origin = [index * 3, j * 2],
        instance = structuredClone(example);
      Object.assign(instance, {
        id: instanceId,
        name: instanceId,
        position: origin,
        transform: [origin, "R0", 1],
        cell,
        symbolId,
      });
      instance.simulationInfo.simulators[0].termOrder = [...names].reverse();
      instance.terminals = pins.map(([name, x, y], i) => ({
        name: names[i],
        direction: "inputOutput",
        netId: cell + "_" + name,
        pins: [
          {
            localCenter: [x / 160, -y / 160],
            worldCenter: [origin[0] + x / 160, origin[1] - y / 160],
          },
        ],
      }));
      source.instances.push(instance);
      if (!j)
        source.symbols.push({
          id: symbolId,
          terminals: instance.terminals.map((t) => ({ ...t, netId: null })),
          shapes: [],
        });
    }
    for (const [i, [name]] of pins.entries())
      source.nets.push({
        id: cell + "_" + name,
        name: cell + "_" + name,
        numBits: 1,
        isGlobal: false,
        terminals: [0, 1].map((j) => ({
          instanceId: "X" + (index * 2 + j),
          pinName: names[i],
        })),
      });
  }
  const result = await convertDesign(source, table, { runtime, canvas });
  const project = result.canvasProject,
    placed = project.documents[0].instances;
  assert.equal(project.externalSubcircuitDefinitions.length, 8);
  const [contacts] = await withCanvas(project, [
    {
      tool: "inspect",
      args: { target: { kind: "pins", instanceIds: placed.map((i) => i.id) } },
    },
  ]);
  for (const [index, [target, signals, x, y]] of gates.entries()) {
    const inst = placed.find((i) => i.name === "X" + index * 2);
    const readback = contacts.instances.find(
      (i) => i.id === inst.id || i.instanceId === inst.id,
    );
    const offsets = Object.fromEntries(
      readback.pins.map((p) => [
        p.name,
        [p.localPosition.x, p.localPosition.y],
      ]),
    );
    assert.deepEqual(
      offsets,
      Object.fromEntries(
        [...signals, ["VDD", x, -y], ["VSS", x, y]].map(([name, dx, dy]) => [
          "P_" + name,
          [dx, dy],
        ]),
      ),
      target,
    );
  }
});

const library = { language:"spice",entry:"cells.spi",files:[{path:"cells.spi",
  text:".subckt BUF_MODEL RESULT POWER INPUT RETURN\nR1 RESULT INPUT 1k\n.ends BUF_MODEL\n"}],subcircuits:["BUF_MODEL"] };

test("a gate keeps its original master and explicit CDF implementation after a Canvas round trip",async()=>{
  const input=circuit();
  for(const inst of input.instances) inst.simulationInfo.simulators[0].modelName="BUF_MODEL";
  const result=await convertDesign(input,mapping,{runtime,canvas,modelLibrary:library,allowSymbolOverlap:true,allowLabelOverlap:true});
  const project=result.canvasProject, def=project.externalSubcircuitDefinitions[0];
  assert.equal(def.name,"BUF_MODEL");
  assert.equal(def.implementation.kind,"source");
  assert.equal(project.modelSources.find(s=>s.id===def.implementation.sourceId).files[0].text,library.files[0].text);
  const source=JSON.parse(project.source.files[0].content.text);
  assert.deepEqual(source.snapshot,input);
  assert.equal(source.instances.length,input.instances.length);
  assert.equal(source.instances[0].canvasIdentity.externalName,def.name);
  const [deck]=await withCanvas(project,[{tool:"netlist_code",args:{action:"read",format:"spice"}}]);
  assert.equal(deck.netlist.status,"ready");
  assert.match(deck.netlist.text,/R1 RESULT INPUT 1k/i);
});

test("native conversion rejects a supplied model with reversed positional pins",async()=>{
  const input=circuit();
  for(const i of input.instances)i.simulationInfo.simulators[0].modelName="BUF_MODEL";
  input.nativeConnectivity={version:1,ports:[],
    instances:input.instances.map(i=>({id:i.id,members:[i.name]})),
    nets:input.nets.map(n=>({id:n.id,members:[n.name],signalNames:[n.name]})),
    pins:input.instances.flatMap(i=>i.terminals.map(t=>({instanceId:i.id,pin:t.name,
      members:[t.name],masterWidth:1,width:1,widthOK:true}))),
    signals:input.nets.map(n=>({name:n.name,ports:[],pins:n.terminals.map(t=>({instanceId:t.instanceId,pin:t.pinName,offset:0}))}))};
  const run=modelLibrary=>convertNativeSnapshot(input,mapping,{runtime,canvas,modelLibrary});
  const good=await run(library);
  assert.equal(good.report.modelCheck.status,"ready");
  assert.deepEqual(JSON.parse(good.project.source.files[0].content.text).snapshot,input);
  const wrong=structuredClone(library);
  wrong.files[0].text=wrong.files[0].text.replace("RESULT POWER INPUT","INPUT POWER RESULT");
  await assert.rejects(run(wrong),/interface|terminal order/i);
});

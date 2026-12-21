# xschem bridge

Exchange wired scalar Cells between xschem and Analog Canvas. The CLI asks the released MCP to import structural SPICE, restores placement and wire paths from the drawings, then checks the editable Project against the native netlist. Export reads a `.icproj.json` Project and generates local symbols with the original calls and terminal order. No simulator, PDK or third-party symbol library is bundled.

## Install

Use Linux, Node.js 24 and xschem 3.4.4 with its standard device library. For the review build, use this directory at the reviewed commit. For a released build, download the ZIP and SHA256SUMS.txt from the matching [plugin Release](https://github.com/cascode-ai/analog-canvas-plugins/releases), run `sha256sum -c SHA256SUMS.txt` beside the ZIP, extract into a fresh directory and enter `xschem-bridge`. Keep previous versions side by side. No npm install is needed.

Get [MCP 0.17.167](https://github.com/cascode-ai/analog-canvas/releases/tag/mcp-v0.17.167) as described in [the offline rehearsal](HANDOVER.md). With its four verified files in an absolute directory `$NEW`, run the following from the plugin directory.

```sh
mkdir "$NEW/runtime"
tar -xmzf "$NEW/analog-canvas-mcp-server-0.17.167.tgz" -C "$NEW/runtime"
export CANVAS_MCP="$NEW/runtime/package/bin/analog-canvas-mcp.mjs"
export ANALOG_CANVAS_HEADLESS="$NEW/analog-canvas-headless-0.17.167.mjs"
node --test tests/bridge.test.mjs
```

Use Project 93 with Agent API 3.0. Keep the original Project when changing the runtime.

## Use with Canvas

Use only reviewed local drawings, symbols, startup files, Project files and Testbenches. xschem can run Tcl while opening files. The bridge never launches xschem or runs input scripts. Generate native SPICE separately in a trusted environment. Keep the current directory and the stock devices directory on xschem's library path. The [rehearsal](HANDOVER.md) includes an isolated setup. For an extracted installation, add `--rcfile "$XSCHEM_RC"` after `xschem` in both commands below.

```sh
work=$(mktemp -d)
(cd examples && xschem -n -x -q -s -o "$work" wrapper.sch)
node bridge.mjs import examples/wrapper.sch "$work/wrapper.spice" "$work/canvas"
node bridge.mjs export "$work/canvas/project.icproj.json" "$work/back"
(cd "$work/back" && xschem -n -x -q -s -o . wrapper.sch)
node bridge.mjs compare "$work/wrapper.spice" "$work/back/wrapper.spice"
```

Open `project.icproj.json` in Canvas. To return an edited Project, export that file from Canvas and give it to `export` with a new output directory. Compare its `canvas.spi` against the newly generated native SPICE. Keep every generated `.sym` and `.sch` together. Inspect xschem's diagnostics even when it exits successfully. Every conversion writes `report.json` with geometry, diagnostics and render receipts, and `canvas.spi`. Treat a failed command's output as incomplete. All outputs may contain sensitive design data.

For one trusted source Testbench, pass an explicit JSON array as shown in [bench.json](examples/bench.json). Use the top Cell name as the single subcircuit binding. The bridge remaps that binding, verifies the Testbench on reopen and exports it separately only with explicit opt-in. Review every file and dependency before opening, sharing or running it.

```sh
node bridge.mjs import examples/lowpass.sch examples/lowpass.spice examples/bench.json "$work/filter"
node bridge.mjs export "$work/filter/project.icproj.json" --bench "$work/filter-back"
```

### Supported subset

- File version 1.2, one scalar Cell per file, matching basename and subcircuit, named ports, orthogonal N wires on the Canvas two-unit grid, single connected nets, local symbols with ordered layer-5 pin boxes, rotations and horizontal mirroring. An endpoint on a segment joins it. Degree-two corners become route bends. Labels and symbol artwork are redrawn. Review any pin adjustments.
- Positive literal R and C values without multiplicity, local child Cells without parameters, and four-terminal SKY130 `nfet_01v8` and `pfet_01v8` subcircuit calls with explicit L and W in micrometres. Optional NF and M must survive the MCP readback. The adapter creates its own scalar symbols. A vendor library with extra expressions, callbacks, pin overrides or defaults needs separate qualification.
- The native netlist is authoritative. Regenerate it after every edit. The comparator checks exact names, ordered ports and device nodes, model identity, numeric parameters and parameter presence. It ignores line order and numeric spelling. It does not prove that a supplied netlist is fresh.
- Unsupported inputs include embedded scripts, arbitrary code blocks, text and drawing primitives, bus syntax, disconnected label islands, coincident pins, process substitution, implicit wire routing, additional model families and drawn Testbenches. The bridge rejects unsupported records and failed electrical checks. Raw source Testbench files including `* @spec` comments travel in the separate JSON file. Supply referenced models separately. No LVS or simulation claim follows from a successful conversion.

The MIT examples include a common-source stage, its hierarchical wrapper, a five-device OTA with an external bias gate, and an RC filter. The OTA is an independent teaching example. Its device sizes, bias and performance are distinct from any separately licensed reference. Only the public files in this directory are required for [handover](HANDOVER.md).

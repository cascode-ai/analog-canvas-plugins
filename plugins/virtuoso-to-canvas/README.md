# virtuoso-to-canvas

Converts a Cadence Virtuoso schematic into an Analog Canvas Project file that
you open in the Canvas editor. Conversion runs offline and needs no Canvas
source, Bridge, LLM or cloud service.

For a fresh snapshot with OA member evidence, `native-convert` builds editable
arrays, buses and Cell Pins directly. With the local Canvas MCP configured,
run the following command with your mapping table.

```sh
node dist/packages/cli/src/main.js native-convert design.snapshot.json --mappings mappings.json --scale auto --out converted
```

Use a numeric scale when the drawing has no mapped symbols with measurable
pin spans. The report lists source and target coordinates, omitted shapes
and verified connections. [Native conversion inputs and limits](docs/native-connectivity.md)

Both `convert` and `native-convert` draw in the Razavi textbook style by
default. A MOS transistor uses the three-terminal symbol with a dashed body
line, including a body tied to a supply or ground. To hide the body lines on
configured supply and ground nets, set `presentation.bulkVisibility` to
`hide-power-ground` in a config file and pass it with `--config FILE`. The B
connection stays in the netlist. [Settings](docs/配置参考.md)

An unmapped standard cell, such as an inverter or a flip-flop, keeps its source
artwork or a box with every pin. All instances of one OA master call one
external subcircuit under the master's netlist name: the mapping's
`externalName`, else the CDF model name, else the cell name. If the CDF names
two models, or two libraries share a cell name, set `externalSimulator` or
`externalName` on that device's rule. Pins follow the CDF terminal order when it
lists exactly the master's pins, else the master's order; `report.json` records
which. Pass the PDK's standard-cell netlist with `--model-library FILE` to bind
those subcircuits.
Without it, Canvas names each missing body and writes no netlist. The Project
keeps each instance's OA library, cell and view, which `reverse-bindings` reads
back.

Ported from [virtuoso-canvas](https://github.com/Lzy23321/virtuoso-canvas)
v0.1.0 by 学物理的小李 (Lzy23321), whose converter, mapping tables and Virtuoso
window this plugin keeps. Thank you. The port replaces its pinned Canvas
checkout with a released Canvas MCP. MIT licensed; see [LICENSE](LICENSE).

## Read the original Virtuoso master after editing

```sh
node dist/packages/cli/src/main.js reverse-bindings edited.icproj.json --out bindings
```

`bindings/reverse-bindings.json` lists each current instance by Cell ID and instance ID. A resolved entry gives the original OA library, cell, view, scalar member and pin aliases beside the current Canvas reference, placement, parameters and electrical target. The command checks the embedded Cell snapshot checksum and compares the saved identity to the live Project. Added parts require a new mapping. Removed parts are listed separately. Replacing a symbol or target, renaming an external declaration or changing a port marker's direction invalidates its previous mapping.

Pass `--eda-source source.json` with Canvas's eda-source export of the same Cell (`analog-canvas-eda-source-v2`, Canvas MCP 0.17.131 or newer: File › Export › EDA Source… or `export_file` with `artifact: "eda-source"`). The optional `bridge` result checks the projected device class, MOS polarity, invocation kind and target name, or the subcircuit a call names, against the current Project before checking whether each Bridge device key can select one OA master and pin map across the included Cells. An unverified class or target is listed under `unresolved`. canvas-to-virtuoso chooses MOS targets by kind, a subcircuit call by `subcircuit:<name>` and other devices by class, so a standard cell's key gives back its original OA master. Read the `conflicts` and `unresolved` lists before preparing a native import. The target PDK still supplies its pin offsets and parameter mapping.

## Upgrade and rollback

Version 0.2.2 narrows the [default drawing rules](docs/mapping-scope.md) to four synthetic controls. Check the exact master and pin names before converting. Supply authorized personal mappings for other devices. For PORT_MAPPING_REQUIRED, map the indicated marker to the port symbol and its terminal to pin P in mappings.json, then retry. Review any automatic boxes before electrical export. The [component library notice](docs/library.md) covers the generated tables. Code remains MIT.

Keep the previous directory, personal settings, mapping files and input Project together as a backup. Verify the new ZIP in an empty staging directory, set VC_ROOT to the new directory and run the help check below. Start with a copy of a known snapshot and inspect report.json. On failure keep the diagnostics, restore the previous VC_ROOT and matching settings, then reopen the original Project. Never unpack over an existing install or edit the schema number to force compatibility.

The repository pin 0.17.135 writes schema 89. MCP 0.17.164 writes schema 93. The published 0.2.1 converter is a rollback option for schema 89 only. A successful conversion does not guarantee export. If a resistor array has an L prefix, SPICE and EDA Source v3 can reject it with WRONG_REFERENCE_PREFIX. Confirm the device class and fix the references in the source before converting again. A resistor with an R prefix is the tested control. Do not rename a real inductor as a resistor.

## Install

The release archive `virtuoso-to-canvas-<version>.zip` carries everything the
converter runs, its JavaScript dependencies included, so it installs on a host
without network access.

1. On a machine with network access, download the archive and `SHA256SUMS.txt`
   from the plugin's Release, check the digest, and copy the archive to the
   host:

   ```sh
   sha256sum -c SHA256SUMS.txt
   ```

2. On the host, extract the archive into `/tools`. It creates the
   `/tools/virtuoso-to-canvas` directory.

   ```sh
   unzip virtuoso-to-canvas-0.2.2.zip -d /tools
   ```

3. Check the runtimes. The converter needs Node.js 24 or newer and Python 3.9 or
   newer with only its standard library; nothing else is installed.

   ```sh
   node /tools/virtuoso-to-canvas/dist/packages/cli/src/main.js --help
   ```

4. Before starting Virtuoso, tell it where the plugin is. `VC_NODE_PATH` and
   `VC_PYTHON` select other Node.js and Python executables;
   `VC_MAPPING_PATH` and `VC_CONFIG_PATH` move your personal mappings and
   settings, which default to `$VC_ROOT/personal/`.

   ```sh
   export VC_ROOT=/tools/virtuoso-to-canvas
   ```

5. Load the window in the CIW, or add the first line to your `.cdsinit` as
   `load("/tools/virtuoso-to-canvas/skill/virtuoso_canvas_init.il")`:

   ```lisp
   load("/tools/virtuoso-to-canvas/skill/virtuoso_canvas_ui.il")
   VCUIShow()
   ```

Hosts that cannot run Node.js 24 need only the SKILL exporter; see the second
way below.

To build and test from source, install Node.js 24 and Python 3, set
`CANVAS_MCP` to the pinned Canvas MCP package
(`analog-canvas-mcp-server-<v>.tgz`) and `ANALOG_CANVAS_HEADLESS` to its
`analog-canvas-headless-<v>.mjs`, then run `npm ci && npm run build && npm test`.
The build regenerates the symbol catalog and the captured built-in component
definitions from that MCP. Source artwork in schema 48 has been verified with
Canvas MCP 0.17.127 and 0.17.128.

## Use with Canvas

The converter writes a Project file at schema 48, which the Canvas editor
reads and upgrades on import. A Canvas MCP, if you have one, also checks the
result and writes it at Canvas's current version.

**From the Virtuoso window** (host with Node.js 24):

1. Open the schematic and click **Scan devices**. Map any device you want as a
   Canvas symbol with **Edit mapping...**. For an unmapped device the converter
   uses supported artwork and pin locations from its source master. It uses a
   box with named pins when the master lacks usable artwork.
2. Choose **Schematic to Canvas → Export schematic...**, pick a directory and
   file name, and click **Export project**. It writes `NAME.icproj.json` and
   `NAME.report.json`.
3. Click **Open Analog Canvas**, or open
   <https://analog-canvas.tokenzhang.com/editor> on any computer, and use
   **Import Project File...** with the `.icproj.json`. Set `VC_CANVAS_URL` to
   open another site's editor, such as the China region's.

**From a snapshot** (no Node.js on the host):

1. In the CIW, export a read-only snapshot of the saved schematic; the output
   directory must exist and the file must not:

   ```lisp
   load("/tools/virtuoso-to-canvas/skill/export_schematic.il")
   VCExportCell("library" "cell" "schematic" "/tmp/design.snapshot.json")
   ```

2. Copy the snapshot to your computer, which has this plugin and, ideally,
   your Canvas MCP installation, and convert it:

   ```sh
   cli="node virtuoso-to-canvas/dist/packages/cli/src/main.js"
   $cli prepare design.snapshot.json --out design-settings
   # edit design-settings/mappings.json, then keep the rules:
   $cli save-mappings design.snapshot.json --settings design-settings/mappings.json
   $cli convert design.snapshot.json --out design --canvas-mcp /path/to/analog-canvas-mcp-server-0.17.130.tgz
   ```

3. Import `design/project.icproj.json` in the Canvas editor.

A rule that binds `nmos` or `pmos` to a `model` reads its configured CDF
driver fields from stored instance properties by default. A mapping such as
`"fingers": "nf"` writes the Canvas field when `fingers` is stored on the
source instance, including an explicitly stored `1`. Missing driver values
leave the fields unset. The embedded snapshot retains the stored properties
and effective CDF values.

Set `parameterSource` to `"effective-cdf"` to use effective CDF values as a
fallback for missing stored properties. Rules without a MOS model use that
fallback by default. Set `"properties"` to read stored properties only.

Use `--scale auto` (or enter `auto` in the Virtuoso Scale field) to fit a
single drawing scale to the mapped symbols. The converter compares pin
spans in the snapshot with the native symbol pins and records each estimate
and their median in `report.json` under `scaleFit`. A numeric scale sets
Canvas units per Virtuoso schematic unit directly.

**Checking with Canvas.** With `--canvas-mcp` (or `CANVAS_MCP`), `convert`
opens the result in the Canvas MCP's local mode, places device labels as the
editor does, runs `verify`, `inspect` and `render`, and writes the Project at
Canvas's current version; `--preview` then adds Canvas's SVG. Pass the
package `.tgz` or its unpacked directory, and set `ANALOG_CANVAS_HEADLESS` to
the matching `analog-canvas-headless-<v>.mjs` unless it sits beside the
installation. To check a file exported on the host:

```sh
$cli check design.icproj.json --report design.report.json --out design-checked
```

Without a check, device names keep their scaled source offsets and the report
says the file was not checked by Canvas. ERC and visual errors fail the
conversion; their details are in `OUT.failed/validation.json`. Netlist findings that only matter for
simulation, such as a box having no subcircuit body or a transistor needing a
model, are listed in `report.json` without blocking the drawing. Canvas MCP
local mode changes between releases; a version other than the one this
release was tested with may report differently.

The default report's `fidelity.checks` records drawing, ERC, retained
connectivity and netlist outcomes separately. With a local MCP, the converter
reopens the delivered file and compares each net's terminal membership. The
scalar converter maps the configured implicit ground aliases `gnd!` and `0`
to Canvas global ground `0`. That identity survives omitted pin branches.
The report lists these source and target identities under `groundNetIdentities`
and records the MCP comparison under `validation.groundIdentityReadback`.
When retained pin figures on different source Nets share an exact position,
`convert` reports both pins, the Nets and the source coordinates. A fallback
box can still merge multiple figures of a single terminal on its own Net.
`fidelity.entries` links capture warnings, omitted pins and shapes, unmapped
parameters, box fallback and model diagnostics to the available source object.
For a mapped parameter it records both the captured value and the value in the
output file. A device multiplier with no mapping remains unresolved.

The converter draws one schematic level and keeps the source's names,
connectivity and parameters; it does not claim simulation equivalence.
[docs/配置参考.md](docs/配置参考.md) covers settings,
[docs/mapping-packages.zh-CN.md](docs/mapping-packages.zh-CN.md) mappings and
[docs/SKILL前端协议.md](docs/SKILL前端协议.md) the window's protocol.

# Native buses and instance arrays

## Choosing a Canvas MCP release

For the published 0.2.0 and 0.2.1 ZIPs, use Canvas MCP 0.17.135 and its matching headless bundle for `native-convert`. On MCP 0.17.162 and 0.17.163 these ZIPs fail with `NATIVE_SOURCE_UNSUPPORTED`. Retry from the original snapshot in a new output directory. Do not relabel the Project schema.

Canvas can read schema 89 on all three releases. During native conversion the plugin also edits the Project returned by `export_file`. The newer releases write schema 93. This source tree accepts that schema for native editing. Scalar `convert` does not exercise this step. Check the output report for warnings in either case.

## Source evidence

Both `convert` and `native-convert` retain the original Cell snapshot in the Project's copied source files. Each mapped occurrence records its Canvas instance ID, original array member, OA master library/cell/view and source-to-electrical-pin mapping. The snapshot includes captured CDF, parameters, symbols and coordinates, including source objects omitted from the drawing. Sharing the Project shares that source data. `bind-child` retains the evidence for each Cell and updates the identity of explicitly rebound callers. Edited Canvas connections and parameters remain authoritative.

A mapped logic symbol, an unmapped master's source artwork and a box call an external subcircuit. All instances of one OA master share its declaration. Its name comes from the mapping's `externalName`, then the CDF model name, then the OA cell name. When the simulators name different models, or two masters arrive at one name, conversion stops with `EXTERNAL_NAME_CONFLICT`; set `externalSimulator` or `externalName` on the device's rule. A box takes the CDF terminal order when it lists exactly the master's pins, else the master's pin order; the report's `representations` records `terminalOrderSource`. To include a real implementation, pass `--model-library FILE` to either conversion with a local Canvas MCP. The UTF-8 JSON file supplies the original library text and the subcircuits to bind. For example:

```json
{"language":"spice","entry":"cells.spi","files":[{"path":"cells.spi","text":".subckt demo IN OUT\nR1 IN OUT 1k\n.ends demo\n"}],"subcircuits":["demo"]}
```

Canvas checks the declared interfaces against the library and saves the implementation with the Project. A library supplied separately is necessary when the OA snapshot has only CDF and symbol information. The original foundry libraries are still required to place those masters in Virtuoso and to run their process models.

`VCExportSchematic` and `VCExportCell` capture ordered instance, pin, port and net members from the open OA Cell. The optional `nativeConnectivity` field also records the independent `signal.memInstTerms` and `signal.memTerms` backlinks. If the OA calls are unavailable the exporter appends a warning and retains the original snapshot fields. For an explicitly minimal snapshot call `VCExportSchematic(path cv nil)`.

Run `native-evidence SNAPSHOT --out NEW_DIRECTORY` to produce `members.json`, or call `readNativeConnectivity(snapshot)` in the SDK. Both compare widths, ordered net names, and the complete multiset of forward and reverse terminal memberships. The output gives source instance groups, scalar member names, each pin's signal and each port's signal and direction. A broadcast supply can legitimately appear several times. Arrays with multi-bit master pins need evidence disambiguating the two member dimensions. Older snapshots work with the existing scalar import commands and require a fresh OA export for native member evidence.

For a complete OA snapshot, run the automatic importer with the released local Canvas MCP:

```sh
node dist/packages/cli/src/main.js native-convert snapshot.json --out converted \
  --mappings mappings.json --canvas-mcp /tools/canvas/analog-canvas-mcp-server.tgz
```

The SDK entry point is `convertNativeSnapshot(snapshot, mappings, {runtime, canvas, scale})`. The CLI combines built-in and personal mappings by the same rules as `convert`. It reuses scalar symbol selection, placement and parameters. It creates one editable instance per OA member, a collapsed native array per group, formal Cell Pins and native wires directly from the source lines/paths. Mapped MOS devices use the Razavi textbook symbol with a dashed body connection, including supply nets. Set `presentation.bulkVisibility` to `hide-power-ground` in `--config FILE` to suppress supply body arms while retaining electrical membership. A Cell Pin that a source wire reaches keeps its marker's insertion point. One joined to its Net only by name stands on the free end of the nearest stub that carries its Net, with its lead along the stub, and replaces that stub's label; a stub touching a MOS body pin is not used, and a same-Net stub collinear across a gap of at most 0.5 OA units is joined to it. A pin with no such stub keeps its insertion point. `report.json` gives each port's `placement` (`stub` or `source`). A broadcast uses a scalar conductor. Distinct mixed or sliced lanes keep their OA ordering. The released MCP reopens the Project and checks every represented device endpoint, port member, direction, scalar net name and array order before the CLI writes the output directory.

`report.json` records source member IDs, symbol representation, parameter provenance, expected and resulting pin/wire/port coordinates, visible wire labels, drawing notes, and source drawing objects without a native mapping. Short free ends can move to meet the mapped symbol and remain visible. An orthogonal run keeps its alignment where its fixed contacts agree. Connected source labels follow the segment, and a free wire stub without a source label gets a bound signal name. Text notes preserve their wording and insertion point. Font, rotation and collision-free placement need separate review. Symbol models and simulation readiness are outside the connectivity check.

Use integer, contiguous, nonnegative array indices and a single location per top port. A vector master pin, such as a block's `D<7:0>`, stays one pin: its box or source artwork calls an external subcircuit whose terminal is a bus with the OA member order, and each member connects to its own Net. A mapped symbol, or an array of an instance with a vector master pin, needs scalar master pins. Each imported signal needs at least one retained device pin. A formal port spelling must agree with its internal scalar signal names. The importer identifies unsupported alias ports, partially repeated lanes, omitted pin mappings and fixed geometry that collapses at the chosen scale. `--scale NUMBER|auto` sets Canvas units per OA unit or estimates them from mapped pins. Capture all source labels with the current exporter for wire attachments.

`native-connectivity` takes a Canvas Project at schema 87, 88, 89 or 93 with placed devices and existing scalar nets. Its plan describes the array member order, signal names and wire geometry in the top Cell. The ordinary `convert` command still requires arrays to be expanded separately.

```sh
node dist/packages/cli/src/main.js native-connectivity scalar.icproj.json \
  --settings native-plan.json --out assembled --canvas-mcp /tools/canvas/analog-canvas-mcp-server.tgz
```

Set `ANALOG_CANVAS_HEADLESS` to the matching release bundle, as for `check`. The CLI reopens the result with the local Canvas MCP and checks scalar net identities, names and terminal memberships before writing `project.icproj.json` and `report.json` to a new directory. The SDK exports `convertNativeConnectivity(project, plan, canvas)` from the Canvas adapter.

For example, suppose pin `1` of each resistor in this array is already connected to `D<1>` and `D<0>` respectively. The scalar net IDs come from this Project. This plan adds one editable two-bit Cell Pin and one bus wire.

```json
{
  "version": 1,
  "documentId": "top",
  "arrays": [{
    "id": "loads", "prefix": "R7",
    "members": [{"instanceId": "load-high", "index": 1}, {"instanceId": "load-low", "index": 0}]
  }],
  "points": [
    {"kind": "port", "id": "data", "name": "D<1:0>", "direction": "input", "at": [0, 40], "nets": ["high", "low"]},
    {"kind": "array-pin", "id": "loads-in", "arrayId": "loads", "pin": "1"}
  ],
  "wires": [{"id": "data-bus", "from": "data", "to": "loads-in"}]
}
```

- Array members are distinct, existing instances with the same symbol and contiguous source indices in ascending or descending order. The operation renames their references using the prefix and index (`R71`, `R70` here), preserves their IDs and placements, and collapses the group around the first member. Choose a prefix that keeps references unique.
- A `port` point adds a formal Cell Pin. Provide scalar net IDs in the same order as their names in the signal expression. A mixed expression such as `D<1:0>,CLK` is valid when its three net names match. Existing interface ports remain present.
- An `array-pin` gets its physical connection point from the leader's Canvas symbol and its ordered nets from the individual members. A pin shared by every member gives one scalar contact, as used for a broadcast supply. Distinct member nets give a bus contact. A partially repeated sequence cannot be represented at this contact.
- A `bus-pin` takes `instanceId`, `pin` and the pin's ordered `members` (member IDs of a bus terminal on an external block). Each member must already have its own Net, and the point is a bus contact with those Nets in that order.
- A `junction` point takes `id`, `at` and `nets`. Two or more distinct net IDs define a bus junction. Wires can select a slice or change lane order using an explicit `nets` list. Both endpoints must expose every selected net. Optional `bends` are ordered Canvas coordinate pairs.

Every participating net needs an existing electrical anchor. The command retains the original device and wire geometry and adds the points and routes in the plan. It checks connectivity only. Source drawing fidelity and model availability require their own checks. [Plan schema](../schemas/NativeConnectivityPlan.schema.json)

## Bind a converted child Cell

Use `bind-child` when an external symbol in a parent schematic has a separately converted implementation. Each input can use schema 87, 88, 89 or 93. The local Canvas MCP writes the combined Project at its current schema. Use Canvas MCP 0.17.135 or newer to save artwork with pin name orientation. The command adds the child's reachable Cell hierarchy and component definitions, then links every caller of the selected external definitions to one native hierarchical block. All instances of one OA master share a definition, so selecting one of them rebinds them all.

```sh
node dist/packages/cli/src/main.js bind-child parent.icproj.json \
  --child leaf.icproj.json --settings binding.json --out assembled \
  --canvas-mcp /tools/canvas/analog-canvas-mcp-server.tgz
```

In `binding.json`, `{"version":1,"instanceIds":["load-instance-id"]}` selects an external definition through a caller in the parent top Cell. Set `parentDocumentId` to select callers in another Cell. Alternatively, list `externalDefinitionIds`. Each selected definition is replaced at every use, including unplaced array members. A converter can assign distinct external definition IDs to separate occurrences of a source master; select each of those IDs to share the child across all of them.

The child must declare the same case-sensitive pin names, directions, bus member names and formal parameters. Each caller's bus member endpoints, routes and No Connects move to the Cell Pin member of the same name. Its port order controls its generated subcircuit call. When the callers are drawn with the master's source artwork, the child Cell takes that artwork as its custom symbol, so every caller pin and wire stays where the source drew it; Canvas refuses pin and size edits on it until the Cell is set back to an automatic symbol. Otherwise Canvas draws its Cell block with the declared box layout where available. Callers drawn with different symbols, conflicting layouts, component definitions and Cell names or IDs produce errors. `report.json` gives `childSymbol` as `caller-artwork` or `cell-block`. Project-owned model sources are retained. Conflicting model implementations and sources that redeclare an imported Cell are rejected. Child simulation setups and copied schematic source files need separate handling. The parent and child input files remain available independently.

Binding gives each subcircuit caller an `X` Reference. For example, `I42` becomes `X42`. The report records the old and new References. A case-insensitive collision requires distinct source References. An existing parent experiment that uses a renamed Reference in a probe path or simulator text must be migrated first. The command reopens the output with the pinned local MCP and compares every Cell's formal interface, scalar net names and complete endpoint lists. It generates both SPICE and Spectre netlists. New export errors stop the binding. Existing source-model errors are reported with their original diagnostics and a warning status. Set `requireReadyNetlist: true` to require both exports to be ready. `report.json` lists the bound caller IDs and any moved pin landings and anchored bus junctions. The SDK exports `bindChildProject(parent, child, binding, canvas)`. [Binding schema](../schemas/HierarchyBinding.schema.json)

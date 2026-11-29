# Native buses and instance arrays

`VCExportSchematic` and `VCExportCell` capture ordered instance, pin, port and net members from the open OA Cell. The optional `nativeConnectivity` field also records the independent `signal.memInstTerms` and `signal.memTerms` backlinks. If the OA calls are unavailable the exporter appends a warning and retains the original snapshot fields. For an explicitly minimal snapshot call `VCExportSchematic(path cv nil)`.

Run `native-evidence SNAPSHOT --out NEW_DIRECTORY` to produce `members.json`, or call `readNativeConnectivity(snapshot)` in the SDK. Both compare widths, ordered net names, and the complete multiset of forward and reverse terminal memberships. The output gives source instance groups, scalar member names, each pin's signal and each port's signal and direction. A broadcast supply can legitimately appear several times. Arrays with multi-bit master pins need evidence disambiguating the two member dimensions. Older snapshots work with the existing scalar import commands and require a fresh OA export for native member evidence.

For a complete OA snapshot, run the automatic importer with the released local Canvas MCP:

```sh
node dist/packages/cli/src/main.js native-convert snapshot.json --out converted \
  --mappings mappings.json --canvas-mcp /tools/canvas/analog-canvas-mcp-server.tgz
```

The SDK entry point is `convertNativeSnapshot(snapshot, mappings, {runtime, canvas, scale})`. The CLI combines built-in and personal mappings by the same rules as `convert`. It reuses scalar symbol selection, placement and parameters. It creates one editable instance per OA member, a collapsed native array per group, formal Cell Pins and native wires directly from the source lines/paths. The source port marker's insertion point is authoritative when present. A broadcast uses a scalar conductor. Distinct mixed or sliced lanes keep their OA ordering. The released MCP reopens the Project and checks every represented device endpoint, port member, direction, scalar net name and array order before the CLI writes the output directory.

`report.json` records source member IDs, symbol representation, parameter provenance, expected and resulting pin/wire/port coordinates, visible wire labels, drawing notes, and source drawing objects without a native mapping. Short free ends can move to meet the mapped symbol and remain visible. An orthogonal run keeps its alignment where its fixed contacts agree. Connected source labels follow the segment, and a free wire stub without a source label gets a bound signal name. Text notes preserve their wording and insertion point. Font, rotation and collision-free placement need separate review. Symbol models and simulation readiness are outside the connectivity check.

Use integer, contiguous, nonnegative array indices, scalar master pins and a single location per top port. Each imported signal needs at least one retained device pin. A formal port spelling must agree with its internal scalar signal names. The importer identifies unsupported alias ports, partially repeated lanes, omitted pin mappings and fixed geometry that collapses at the chosen scale. `--scale NUMBER|auto` sets Canvas units per OA unit or estimates them from mapped pins. Capture all source labels with the current exporter for wire attachments.

`native-connectivity` takes a schema 87 Canvas Project with placed devices and existing scalar nets. Its plan describes the array member order, signal names and wire geometry in the top Cell. The ordinary `convert` command still requires arrays to be expanded separately.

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
- A `junction` point takes `id`, `at` and `nets`. Two or more distinct net IDs define a bus junction. Wires can select a slice or change lane order using an explicit `nets` list. Both endpoints must expose every selected net. Optional `bends` are ordered Canvas coordinate pairs.

Every participating net needs an existing electrical anchor. The command retains the original device and wire geometry and adds the points and routes in the plan. It checks connectivity only. Source drawing fidelity and model availability require their own checks. [Plan schema](../schemas/NativeConnectivityPlan.schema.json)

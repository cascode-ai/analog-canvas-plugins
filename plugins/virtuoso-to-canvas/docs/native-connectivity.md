# Native buses and instance arrays

`native-connectivity` takes a schema 87 Canvas Project with placed devices and existing scalar nets. Its plan describes the array member order, signal names and wire geometry in the top Cell. Obtain member order and signal identities from the source design. The Virtuoso snapshot exporter and the ordinary `convert` command still require arrays to be expanded separately.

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

# Canvas to Virtuoso

Import a Canvas Cell into an editable Cadence Virtuoso schematic using your target PDK's
device, pin and parameter map. Offline preparation creates a Bridge manifest and checks
the geometry plan. Native import uses the Bridge session and reads each installed Cell back.

## Install

On a connected machine, download the plugin ZIP and its `SHA256SUMS.txt` from the same
release, run `sha256sum -c SHA256SUMS.txt`, and transfer the verified ZIP to the Linux host.
The bundle includes the pinned Bridge and dependency wheels for x86-64 Linux
(manylinux2014-compatible, CPython 3.9 through 3.13). Using Python with venv and pip:

```sh
python3 -m zipfile -e canvas-to-virtuoso-0.2.0-rc.2.zip .
cd canvas-to-virtuoso
python3 -m venv .venv
.venv/bin/python -m pip install --no-index --find-links wheelhouse virtuoso-bridge==1.0.0
```

For native import, configure your Bridge connection and create the intended writable
output library with its technology attached. Supply a process map with the actual
masters, pin offsets and parameter names for that PDK.

## Use with Canvas

Choose **File › Export › Project File…** and save one `.icproj.json`.
Use Node 24 and the matching Canvas MCP and headless engine (0.17.167).
The plugin resolves the Project hierarchy internally, using document IDs for
child calls and terminal member IDs for bit connections. It checks mappings
before opening Virtuoso.

A call of a subcircuit, such as a standard cell, or of another Cell is placed on the
master the process map gives under `subcircuit:<name>`, with the pin offsets of that
master's terminals:

```json
"subcircuit:INVD1": {"library": "my_stdcells", "cell": "INVD1", "view": "symbol",
                     "pinOffsets": {"I": [-20, 0], "ZN": [20, 0], "VDD": [0, 20], "VSS": [0, -20]}}
```

Preparation maps an internal Net marker to a junction on its named Net. Each
formal pin remains a native pin when it shares a Canvas contact with another
pin on the same Net. A contact that carries several Nets must identify the
member for a scalar wire or contact.

Each child call's process-map entry targets the child's Cell in the configured
output library. Specify the intended symbol view and its expected pin offsets.
Native import saves and verifies each child, generates its symbol with overwrite
disabled, and checks the live formal pin offsets before importing its callers.
If a selected Cell depends on a child outside the selection, its symbol must
already exist with those offsets.

For a Project with embedded custom child symbols, generate their artwork, pins
and simulator terminal order in a fresh target library before importing the
schematics. Local Project export requires Node and the MCP's matching headless
bundle. Set `ANALOG_CANVAS_HEADLESS` to the absolute path of that bundle for
both Project commands. Use the grid and source-to-grid scale from your geometry mapping:

```sh
.venv/bin/python build_project_symbols.py design.icproj.json --canvas-mcp /path/to/package/bin/analog-canvas-mcp.mjs --library MY_TARGET --grid-unit 0.0625 --source-scale-in-grid-units 1 --out symbols
```

The command writes `create-project-symbols.il` and `read-project-symbols.il`.
Load the first in Virtuoso with the target library writable. It checks that
all child Cell names are unused before creating any of them. In a fresh
Virtuoso process, load the second and retain the CIW transcript. Repeat the
command with `--plan-only --readback-log path/to/CDS.log` to write
`symbols/child-pin-offsets.json`. Put these measured offsets in each child
entry of the process map, set its library to `MY_TARGET`, and set
`existingChildSymbols: true` on the process. Then run the Project prepare
and batch import commands below. The same option also accepts pre-existing
symbols with the expected offsets.

The compiler supports line and polygon artwork, scalar and ordered bus pins,
and child interfaces without formal parameters. It reports unsupported shapes.
### Prepare an editable Project

Use the Canvas MCP entry point from a package that supports EDA Source v3.
This command exports every Cell from the same copy of the Project and checks
any embedded Virtuoso occurrence evidence before using it.

```sh
.venv/bin/python prepare.py --project design.icproj.json --canvas-mcp /path/to/package/bin/analog-canvas-mcp.mjs --process-map process-map.json --process my_pdk --output bundle
.venv/bin/python import_batch.py --input bundle/schematic.json --process-map process-map.json --process my_pdk --env /secure/bridge.env --profile lab_a --output import-results
```

Use each MOS master's `parameterMap` to map Canvas parameter names to the
verified target CDF driver fields. Project MOS input names match map keys
case-insensitively. Target CDF field names keep their exact spelling. Leave `parameterOverrides` empty for those
masters. A field present on the Project instance is written even when its
value equals the master default. Clearing a field returns it to the target PDK
default. `preflight.json` lists the planned driver writes for each MOS.

Canvas parameter expressions are written to CDF without the enclosing SPICE
braces. The expression itself comes from the current Project.

The Project's embedded evidence can restore saved instance exceptions. For
an unchanged native master, its `storedCdfParameters` list may name stored CDF
strings to copy after callbacks. Entries covered by `parameterMap` take their
values from the current Project. Use `storedCdfParameterDrivers` on that master
to associate a saved CDF alias with its driver, for example `{"multi": "simM"}`.
The alias is eligible when the current Project value matches the captured
stored driver or when both leave that driver unset. Editing or clearing the
driver lets the target CDF produce the alias. Use the same process map for prepare
and import. Create child symbols from the current Project or use the automatic
symbol generation described above.

The adapter and workflow derive from Analog Canvas, © 2026 Zengchun Chen and Zhishuai
Zhang, and are licensed under [AGPL-3.0-only](LICENSE). The bundled
[Virtuoso Bridge revision](https://github.com/chenzc24/virtuoso-bridge-lite/tree/1ed2852fb91113d1833c91219732490e041c0976)
retains its MIT license in the wheel.

# Canvas to Aether

Convert a Canvas Cell into an Aether schematic. The workstation prepares a JSON plan. The licensed Aether host creates a fresh library, saves each selected Cell and reopens it for database readback. The supplied profile maps common analog devices to HES and analog library symbols.

## Install

Download `canvas-to-aether-<version>.zip` and `SHA256SUMS.txt` from the same release, check the digest, and copy the verified ZIP to the workstation and the licensed Aether host. The ZIP creates a `canvas-to-aether` folder; run the commands below from it. The converter uses only the Python 3.9+ standard library, so preparing from a saved eda-source file works offline.

```sh
sha256sum -c SHA256SUMS.txt
python3 -m zipfile -e canvas-to-aether-0.1.0-rc.1.zip .
cd canvas-to-aether
```

To open a Project directly, use Node.js 24 and a Canvas MCP release advertising `eda-source 1` in its `interfaces.json`. Set `CANVAS_MCP` to its extracted `package/bin/analog-canvas-mcp.mjs` and `ANALOG_CANVAS_HEADLESS` to the matching released headless bundle.

## Use with Canvas

Choose the Cell in Canvas and export its eda-source JSON. Prepare the import with one command:

```sh
python prepare.py --source ota.json --library demo_ota --output plan.json
```

With a compatible MCP, select a Cell directly by its document ID:

```sh
python prepare.py --project project.icproj.json --document ota-id --library demo_ota --output plan.json
```

Repeat `--source` for exported files, or repeat `--document` for Cells in the same Project. The output path must be new. Each target Cell name must start with a letter and contain only ASCII letters, digits and underscores. To rename a Cell, supply a profile with `"cellNames": {"document-id": "new_name"}`.

Copy the plan and the plugin to the licensed host. Start a Python environment that can import `pyAether` and see the configured technology, symbol libraries and graphical pin masters. Supply the absolute path of an existing library parent. Choose a new library name during preparation and a new results directory for each import.

```sh
python import_cells.py --plan plan.json --library-parent /work/aether/libs --results /work/aether/run1
```

In an existing Aether Python console, add the extracted plugin folder to `sys.path`, then call `from canvas_aether.import_plan import main` and `main(["--plan", "/work/plan.json", "--library-parent", "/work/aether/libs", "--results", "/work/aether/run1"])`. Both entry points import all Cells serially. Add `--cell ota` to select one. The native pass validates master pin positions before library creation, writes the configured parameters and reopens each saved schematic. The readback compares native master library and Cell, connectivity, placements, orientations, parameters, wire segments and graphical ports. A binding that cannot report the master identity fails readback. HES uses bidirectional native terminals.

Read `journal.jsonl` in the results directory for each save and readback. Only a final `complete` means all selected Cells passed. A failed or interrupted run can leave saved Cells. The reservation `.canvas-aether-<library>.lock` next to the library identifies the evidence directory. Inspect both before retrying with a fresh target.

## Configure a PDK

Copy [hes.json](hes.json), edit it, and pass `--profile process.json` to `prepare.py`. People and agents use the same JSON. Re-run preparation with a new output after filling a missing mapping. The program reports the Cell and device reference for unsupported devices, pins and parameter values. The supplied `hes.json` accepts only HES model names, so a design that names another PDK's models, such as SKY130, stops at preparation until your profile maps them.

| Field | Meaning |
| --- | --- |
| `technology`, `spacingFactor` | Native technology library and positive schematic spacing multiplier. |
| `devices` | Map keyed by device class (MOS uses `nmos` or `pmos`). A `class:sourceTarget` entry takes precedence. A named source model requires an explicit entry or inclusion in the rule’s `models` list. |
| `master`, `pins` | Target `library/cell` and an exact source terminal to native terminal map. |
| `pinOffsets`, `anchorPins`, `symbolBasis` | Integer native DBU offsets keyed by target pin, two source pins used for alignment, and native orientation at Canvas rotation zero. |
| `inputs` | Accepted source parameter names with a physical `quantity`, bounds (`positive`, `integer`, `min`, `max`), `default`, `optional`, or an exact string constraint `equals`. Unknown source fields stop preparation. |
| `outputs` | Ordered list of native parameter writes. Each names a `field` and a `source` or string `literal`. Numeric outputs support `scale`, `divideBy` and bounds. `write: false` checks a computed field; `check: false` writes a setup field. Both default to true. |

For example, the HES MOS rule writes `fingers` from `nf`, then requests total width `w`. It checks the PDK's computed `fw` against `w / nf`. A replacement symbol with different terminal names needs matching `pins` and `pinOffsets` entries. The current native adapter uses the Aether graphical conventions of the HES workflow. A new process needs its own symbol measurements and host verification. The source exporter determines which device classes are available to map. Preparation retains the source drawing omissions and diagnostics in the plan.

## Validation

Run `python -B -m unittest discover -s tests` from the plugin folder. The public five-MOS OTA and four-device RLC fixtures compare conversion against the legacy exporter at Canvas commit `7cf288b`, including parameter writes, readback expectations and wire endpoints. Run `python -B tests/released_export.py` with the released MCP variables set to exercise direct selection of a non-top Cell. Native HES acceptance requires a single-Cell import and a separate multi-Cell import in fresh libraries with complete journals.

The geometry, native write and readback code derives from the Analog Canvas EDA integration and retains its AGPL-3.0 license. See [LICENSE](LICENSE).

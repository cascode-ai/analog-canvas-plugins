# Netlist reader (template)

Prints the SPICE netlist of a Canvas Project file. It reads the file through the Canvas MCP in local mode, so it needs no browser, network or Canvas source.

This folder is the template for hosted plugins: CONTRIBUTING.md says how to copy it.

## Install

Unzip the release. Download `analog-canvas-mcp-server-<version>.tgz` and `analog-canvas-headless-<version>.mjs` from one [Canvas MCP release](https://github.com/cascode-ai/analog-canvas/releases), check both against its `SHA256SUMS.txt`, unpack the `.tgz`, and set:

- `CANVAS_MCP` to its `package/bin/analog-canvas-mcp.mjs`;
- `ANALOG_CANVAS_HEADLESS` to the `.mjs` bundle.

It runs with Python 3 and Node 24.

## Use with Canvas

Save a Project file from the Canvas editor, then:

```sh
python canvas_netlist.py my-circuit.icproj.json
```

The test reads `tests/divider.icproj.json`, a voltage divider that the pinned Canvas MCP drew from a SPICE netlist.

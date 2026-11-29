---
name: validate-canvas-registry
description: Validate the Analog Canvas plugin registry, regenerate the catalog, or diagnose a pinned Canvas check, weekly compatibility run, or release workflow failure.
---

# Validate the Canvas plugin registry

Use Node.js 24 and Python 3 from the repository root. Read [the check](../../../CONTRIBUTING.md#the-check) for its inputs and outputs.

## Pick the relevant checks

- **Catalog change.** Run `node --run build` to regenerate the marked README table from the manifests. Review that table diff and include it with the source change.
- **Plugin, template, schema or Canvas pin change.** Run `node --run check -- --base <base-commit>` with the PR or push comparison base. The check builds the template and changed hosted plugins. A pin change or a run of `node --run check` without a base checks all hosted plugins. This can write local outputs to `.canvas/`, `_site/` and `dist/`.
- **Registry logic or fixtures.** Run `node --run test` to exercise the registry and weekly behavior with fixture-backed GitHub calls. Add the pinned check when the change affects registry inputs, plugin builds or packaging.

For compatibility evidence, use the release pinned in [`canvas.lock.json`](../../../canvas.lock.json). The isolation runner provides `CANVAS_MCP` and `ANALOG_CANVAS_HEADLESS` from that release. For a check failure, use the failing rule name and the isolated build output to identify the manifest, build command or packaged path that needs fixing. A direct plugin test can help debug the failure. Rerun the isolated check to verify a fix.

## Investigate CI

Use the [registry workflow](../../../.github/workflows/registry.yml) for PR checks and hosted releases. For a weekly failure, read [the weekly workflow](../../../.github/workflows/weekly.yml) and inspect the run's logs and `dist/weekly.json` artifact. `node scripts/registry.mjs --weekly` tests the latest stable MCP release above the pin, or the pin when it is current. To replay an older run, use its `canvas` object as `canvas.lock.json` in a temporary checkout of the run's commit and run `node --run check`. Compare with the original pin to see if the failure is specific to the upgrade.

Preserve the workflow boundary between credentialed metadata reads, token-free plugin build steps and GitHub writes. For local validation of the write paths (`--release` and `--report`), use the fixture-backed tests. Keep live writes within the authorized workflows.

Report the command, comparison base when applicable, Canvas version and failed or skipped checks. Treat a network, release download or runtime failure as a limit on the validation evidence.

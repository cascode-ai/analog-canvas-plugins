---
name: maintain-canvas-plugin
description: Register, add, update, adopt, or archive a plugin in the Analog Canvas plugins repository. Use for plugin manifests, hosted plugin packaging, install instructions, and interface compatibility.
---

# Maintain a Canvas plugin

Read [the listing rules](../../../RULES.md), the relevant section of [CONTRIBUTING.md](../../../CONTRIBUTING.md) and the [manifest schema](../../../schema/canvas-plugin.schema.json). Use the owning manifest as the source for catalog text and the plugin's Canvas interface claims.

## Choose the change

- **Registered plugin.** Verify that the source repository is public and unarchived and has at least one GitHub Release. Check the install URL or command against the source repository's instructions. Keep only `canvas-plugin.json` in `plugins/<id>/`.
- **Hosted plugin.** Start a new plugin from [`template/`](../../../template/). For changes to an existing plugin, follow its README and manifest. Keep the build, tests and shipped files within the plugin boundary. Have the build include runtime dependencies needed for offline installation. Check that the package contents support the README's install and usage steps.
- **Adoption or archival.** Follow the eligibility and maintainer rules in [CONTRIBUTING.md](../../../CONTRIBUTING.md#adopt-a-plugin) and [RULES.md](../../../RULES.md). Preserve the id when moving a plugin between `plugins/` and `archive/`.

Set `worksWith` from the interfaces and versions the plugin actually uses. Use the pinned release's `interfaces.json` when it is available and verify actual usage with released Canvas artifacts. Requests for unpublished interfaces belong in the [Analog Canvas issue tracker](https://github.com/cascode-ai/analog-canvas/issues).

Decide whether a hosted change should ship a release. Merging a manifest version increase to `main` schedules a plugin Release. For an intended release, sync any package metadata that describes the same release and check the generated archive against the documented offline install.

Use [validate-canvas-registry](../validate-canvas-registry/SKILL.md) to regenerate affected listings and run the pinned check. Record the plugin id, compatibility evidence and release impact in the handoff.

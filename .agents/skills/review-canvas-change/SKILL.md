---
name: review-canvas-change
description: Review a branch, pull request, or working tree in the Analog Canvas plugins repository against its maintenance rules and requested behavior.
---

# Review a Canvas plugin repository change

Pin the review to the requested PR diff or comparison base. Use `git diff <base>...HEAD` for a committed branch comparison. For a working-tree review, inspect `git diff HEAD` for tracked edits and read in-scope untracked files from `git status --short`. Leave the Git index alone. Read the originating request and any accepted clarifications before reviewing requirements.

## Standards

Check the applicable contracts in [RULES.md](../../../RULES.md), [CONTRIBUTING.md](../../../CONTRIBUTING.md), the [manifest schema](../../../schema/canvas-plugin.schema.json) and the affected plugin's README. Focus on failures an existing check may miss.

- Follow the change through the published listing or the installed plugin. Check whether changes to a manifest, package or CLI preserve what its existing consumers use.
- For registry and workflow changes, trace the affected compatibility check, version plan, release or health report from input to output. Check who can run plugin code and which steps can write to GitHub.

## Requested behavior

Map the diff and validation evidence to the user request or linked issue. Look for missing behavior, unrelated changes and claims that the test results do not establish. For compatibility claims, identify the plugin entry point, fixture and Canvas release exercised. If the request or acceptance criteria are unavailable, report that evidence gap.

Report findings under the applicable heading, with severity, file and line, and the consequence for a caller or maintainer. State what was verified and which checks remain. Use [validate-canvas-registry](../validate-canvas-registry/SKILL.md) for targeted validation when it can resolve an uncertainty in the review.

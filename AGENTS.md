# Agent guide

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the plugin lifecycle and [RULES.md](RULES.md) for listing and compatibility rules. Check for more specific `AGENTS.md` files in the directories you change.

## Working on a change

- Start with `git status --short --branch`. Identify the intended change, the affected paths and the relevant contracts. Preserve unrelated edits and keep the diff focused. Use a separate branch or worktree when concurrent work overlaps.
- Follow existing entry points and test harnesses. Keep registry code in Node.js ESM and follow the hosted plugin's own language and runtime conventions when working inside it.
- Treat manifests, the published index and plugin install paths as public contracts. Preserve existing callers and inputs unless the task calls for a migration. Update the owning implementation, tests and contributor instructions together when a contract changes.
- Exercise changed behavior through the registry command or the plugin's documented entry point. Use fixtures for external services and the pinned, released Canvas artifacts for plugin compatibility checks.
- Keep each durable rule in its owning file and link to it from other guides. Update outdated text in place. Record change history and validation evidence in a commit or PR.

## Maintenance skills

Load the relevant skill from `.agents/skills/` for the task at hand.

| Task | Skill |
| --- | --- |
| Register, host, update, adopt or archive a plugin | [maintain-canvas-plugin](.agents/skills/maintain-canvas-plugin/SKILL.md) |
| Check the registry, regenerate the catalog or investigate CI | [validate-canvas-registry](.agents/skills/validate-canvas-registry/SKILL.md) |
| Review a diff against the repository rules and requested behavior | [review-canvas-change](.agents/skills/review-canvas-change/SKILL.md) |

## Language

- Use English for shared repository docs, agent instructions, plugin catalog metadata, new code identifiers and comments, commit messages, and PR titles and descriptions. Use a short imperative subject for commits. Default to English for new public issues.
- Match the user's language in conversation and the existing thread's language when replying on GitHub. Maintainer discussion and localized guides can use Simplified Chinese. Follow the existing document's language when editing it. Use `.zh-CN.md` for new Simplified Chinese translations.
- Keep product and EDA terminology consistent with the published interfaces. Preserve identifiers, schema keys, CLI flags and literal examples in translated prose.

## Completion

Choose validation from the actual diff. For documentation and skill changes, check links, examples and skill frontmatter as applicable. For behavior changes, use the relevant tests and the registry validation skill. In the handoff or PR, state what changed, the checks and their results, and any remaining compatibility or release impact.

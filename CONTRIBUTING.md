# Contributing

A plugin is a tool or content that runs outside Canvas and talks to Canvas only through its published interfaces. It is a plugin when all three answers are yes:

1. Does it run outside Canvas: in another EDA tool, in an Agent host, or on the user's machine?
2. Does it use only published interfaces and released Canvas artifacts, with no `@icm/*` import, no other Canvas source and no Canvas checkout?
3. Is it released on its own cadence, from its folder here or from its own repository?

Anything that changes Canvas itself, such as a format reader or writer, an MCP tool or an editor feature, goes to the [Canvas repository](https://github.com/cascode-ai/analog-canvas/issues) as a request or pull request. So does a request for an interface Canvas does not publish yet.

Each change is one pull request; contributors open it from a fork. [The check](#the-check) runs on every pull request.

## Register an existing repository

Your code, issues and releases stay in your repository, which must be public and have at least one Release. Add `plugins/<id>/canvas-plugin.json` with `source` and `install`; see [the manifest](#the-manifest).

## Make a hosted plugin

A hosted plugin keeps its code in its folder here, and its manifest has `version` and `build`; [the check](#the-check) lists what else the folder holds. CI does not yet build, test or release hosted plugins, so a plugin that needs releases now should register its own repository.

## Adopt a plugin

To adopt a plugin whose maintainers left, open a pull request that adds your login to its `maintainers`. `archive/` holds unlisted, unbuilt plugins waiting for a maintainer; to adopt one of those, also move its folder to `plugins/` and make it pass the check.

## Request a plugin

Open a [plugin request](https://github.com/cascode-ai/analog-canvas-plugins/issues/new?template=request-plugin.yml). [Open requests](https://github.com/cascode-ai/analog-canvas-plugins/labels/help%20wanted) wait for anyone to pick them up; say so on the issue before you start.

## The manifest

`canvas-plugin.json` sits in each plugin folder. A manifest with `source` registers a plugin; one without it describes a hosted plugin. [`schema/canvas-plugin.schema.json`](schema/canvas-plugin.schema.json) gives the exact formats.

| Field | Applies to | Meaning |
|---|---|---|
| `id` | all | The folder name: lowercase words joined by hyphens. First come, unique. |
| `name`, `description` | all | Display name and one sentence. |
| `kind` | all | `eda` (runs inside another EDA tool), `agent` (Skill or MCP server) or `tool` (command-line tool or script). |
| `runsIn` | all | Free text, such as "Cadence Virtuoso IC6.1.8". |
| `worksWith` | all | Interface key → version: `project-file`, `rnl`, `agent-api` or `eda-source`. SPICE and Spectre netlists need no key. |
| `maintainers` | all | GitHub logins mentioned on issues about the plugin. A registered entry may leave it empty. |
| `version` | hosted | Semantic version. |
| `build` | hosted | `runtime` (`python` or `node`), an optional `build` command, a `test` command, and the `files` to ship. |
| `source`, `install` | registered | The public GitHub repository, and a URL or one install command. |

## The check

Pull requests run `node --run check`, which names the file and the rule for each problem. Run it locally with Node 24; `node --run build` also regenerates the README table and writes `_site/index.json`, the list each merge publishes.

The check requires that:

- `plugins/` and `archive/` hold only folders, and each `plugins/` folder has a `canvas-plugin.json` that matches the schema;
- each `id` equals its folder name and is used by no other folder in `plugins/` or `archive/`;
- a registered folder holds only its manifest;
- a hosted folder has a `README.md` with "Install" and "Use with Canvas" headings, and a `LICENSE`;
- no file is over 1 MB and no file is a symbolic link;
- no file in `plugins/` refers to `@icm/*` or fetches Canvas source: git dependencies on, clones of, raw files from or source archives of the Canvas repository. Release assets are released artifacts and pass.

## Merging

`chenzc24` and `Arcadia-1` are the core maintainers. Their own pull requests merge once the checks pass. Everyone else's pull requests are reviewed and merged by a core maintainer. Plugin maintainers are listed in their manifests, not in CODEOWNERS, and hold no repository permission.

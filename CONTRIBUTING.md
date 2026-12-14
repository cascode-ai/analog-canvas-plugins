# Contributing

A plugin is a tool or content that runs outside Canvas and talks to Canvas only through its published interfaces. It is a plugin when all three answers are yes:

1. Does it run outside Canvas: in another EDA tool, in an Agent host, or on the user's machine?
2. Does it use only published interfaces and released Canvas artifacts, with no `@icm/*` import, no other Canvas source and no Canvas checkout?
3. Is it released on its own cadence, from its folder here or from its own repository?

Anything that changes Canvas itself, such as a format reader or writer, an MCP tool or an editor feature, goes to the [Canvas repository](https://github.com/cascode-ai/analog-canvas/issues) as a request or pull request. So does a request for an interface Canvas does not publish yet.

Each change is one pull request; contributors open it from a fork. [The check](#the-check) runs on every pull request.

See [AGENTS.md](AGENTS.md) for language conventions and repository maintenance skills.

## Register an existing repository

Your code, issues and releases stay in your repository, which must be public and have at least one Release. Add `plugins/<id>/canvas-plugin.json` with `source` and `install`; see [the manifest](#the-manifest).

## Copy the template

A hosted plugin keeps its code in its folder here. Copy [`template/`](template/) to `plugins/<id>/`, set `id` to `<id>` and `maintainers` to your login, then replace its code, test and sample; [the check](#the-check) lists what the folder must hold.

CI builds each changed hosted plugin alone in an empty directory, with Node 24, Python 3 and the Canvas MCP release that [`canvas.lock.json`](canvas.lock.json) pins: `CANVAS_MCP` names the `package/bin/analog-canvas-mcp.mjs` of that release's MCP package and `ANALOG_CANVAS_HEADLESS` its headless bundle. Nothing else from this repository or from Canvas is there. `build` runs first and vendors what the plugin needs, such as Python wheels or bundled Node code, so the archive installs on an offline host; then `test` runs.

A merge that raises `version` releases the plugin as the tag `<id>-v<version>`: a Release holding `<id>-<version>.zip` (the `files`, with the manifest, README and LICENSE) and `SHA256SUMS.txt`. A version such as `0.2.0-rc.1` makes a pre-release, which the index never shows as the latest.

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

Pull requests run `node --run check -- --base <base commit>`, which names the file and the rule for each problem. Locally, `node --run check` runs it with Node 24 and Python 3, downloading the pinned Canvas into `.canvas/`; `node --run build` also regenerates the README table and writes `_site/index.json`, the list each merge publishes.

The check requires that:

- `plugins/` and `archive/` hold only folders, and each `plugins/` folder has a `canvas-plugin.json` that matches the schema;
- each `id` equals its folder name and is used by no other folder in `plugins/` or `archive/`;
- a registered folder holds only its manifest;
- a hosted folder has a `README.md` with "Install" and "Use with Canvas" headings, and a `LICENSE`;
- no file is over 1 MB and no file is a symbolic link;
- no file in `plugins/` or `template/` refers to `@icm/*` or fetches Canvas source: git dependencies on, clones of, raw files from or source archives of the Canvas repository. Release assets are released artifacts and pass;
- a changed `version` is above the version at the base and above every version already released;
- the pinned Canvas assets match `canvas.lock.json` before any plugin is built;
- `template/` and each changed hosted plugin build and test in isolation, and their `files` exist after the build.

### Offline archive preflight

Use Node.js and Python 3 (`python` on Windows, `python3` elsewhere) to check a local hosted archive without installing or running it. Keep the artifacts and both JSON records outside Git.

```sh
node scripts/preflight.mjs ZIP CANDIDATE.json REVIEW.json REVIEW_SHA256 POLICY [PATCH]
```

- Obtain the current review SHA-256 independently from the maintainer. Never derive the trusted value from the bundle under test. All digests are lowercase hex over exact file bytes.
- The review contains only `schemaVersion` (1), `candidateSha256` (the candidate JSON), `policySha256` (the policy document), `notices` and `holds`. The last two are maps from plugin-relative paths to SHA-256. Include `LICENSE` and all required third-party notices. List every unresolved asset under `holds`.
- The candidate records `plugin`, `version`, `sourceRevision` (full Git SHA), `zip` (archive filename), `sha256` (ZIP), `memberCount`, `members` (all file paths below the plugin ID mapped to SHA-256) and `licenses` (same map as `notices`). Omit download URLs and approval fields. Supply PATCH only for a recorded `sourcePatch` with `path` (filename) and `sha256`. Each optional `heldPaths` entry must have a `candidate` digest matching its review hold.

Exit 1 (`INVALID`) means stop and investigate the inputs. Exit 2 (`HOLD`) means the bytes match but decisions remain open. Exit 0 (`TECHNICAL_PASS`) confirms consistency with a review containing no holds. Every result has `approved: false`. The check cannot establish authority, notice completeness, review freshness or build provenance independently. Obtain a new review for any change. See [the synthetic examples](scripts/test/preflight.test.mjs).

## The weekly check

Every Monday, and whenever a core maintainer starts it, the Weekly workflow runs `node scripts/registry.mjs --weekly`, which builds and tests every hosted plugin against the newest Canvas MCP release, then `--report`:

- When a Canvas MCP release is newer than the pin, it opens or updates the one pull request, from the branch `canvas-upgrade`, that pins it in `canvas.lock.json` and lists each plugin's result against it. It starts `check` on that branch, since a pull request opened by the workflow starts no workflow itself. The pull request merges once `check` passes. Where GitHub does not let the workflow open pull requests, as the cascode-ai organization does today, it keeps the branch and one issue that links to opening the pull request by hand, and the next run takes the pull request over and closes that issue.
- Each registered plugin's `source` must be public, not archived, and have a Release.
- Each plugin's `worksWith` is compared with the `interfaces.json` that the pinned release publishes: a version is supported from its `oldestRead` up to its `writes`. A release without `interfaces.json` leaves `worksWith` unchecked.
- Each failing plugin keeps one issue, which mentions its maintainers; the first run that finds no problem closes it. After 60 days open, the index marks the plugin `"status": "needs-maintainer"`, and its failing build no longer blocks a Canvas upgrade. Anyone may then [adopt it](#adopt-a-plugin), and a core maintainer may move it to `archive/`.
- It reports when Canvas's committed copy of the index, `config/plugins-index.json` in the Canvas repository, is older than the current index.

### Audit the scheduled run locally

From a checkout with the expected hosted plugins, use Node 24 and an authenticated GitHub CLI. Run the following command from the repository root with a new output directory. It reads scheduled runs and downloads the latest scheduled artifact without running plugin code or changing GitHub.

```sh
node scripts/audit-weekly.mjs --github weekly-evidence
```

Keep the evidence outside commits. To replay it offline, run `node scripts/audit-weekly.mjs weekly-evidence/history.json weekly-evidence`. Append an ISO timestamp such as `2026-12-13T06:00:00Z` to evaluate freshness at that time. If a download fails, check artifact retention and access before drawing conclusions about individual plugins.

The audit exits nonzero if the most recent scheduled run predates the latest cron slot, the workflow did not succeed, the artifact is missing or incomplete (including the MCP version and checksum manifest digest), or any hosted plugin failed. It prints the latest scheduled rows even when stale. A manual run can demonstrate recovery separately. An overdue result alone cannot tell whether a run was delayed, deleted or never started.

If a slot is missing, check for a queued run and verify the workflow is active. Ask a core maintainer to investigate and run Weekly manually if needed. Compare each failed row with its existing health issue and reproduce it using the recorded MCP release. Verify the next scheduled artifact before closing a scheduling investigation.

## Merging

`chenzc24` and `Arcadia-1` are the core maintainers. Their own pull requests merge once the checks pass. Everyone else's pull requests are reviewed and merged by a core maintainer. Plugin maintainers are listed in their manifests, not in CODEOWNERS, and hold no repository permission.

# Sharing a development machine

When several worktrees build or test at once, [rigsem](https://github.com/AAyberkU/rigsem)
can queue local commands until their resource estimates fit. It learns from
earlier runs of the same kind. Only commands launched through `rigsem run`
join the queue. This tool is optional for contributors. CI runs the original commands.

## Set up once per user

Follow the [upstream installation guide](https://github.com/AAyberkU/rigsem#install).
Open a new terminal and run `rigsem doctor`. Use the same user account and
default database across worktrees. Separate `RIGSEM_HOME` directories create
independent queues.

Use `rigsem config path` to locate the user configuration. For example, on a
32 GiB laptop, merge these keys into the matching sections to leave about
6 GiB for interactive use when admitting new jobs.

```toml
[ram]
margin_percent = 20.0

[queue]
idle_admit_s = 0
dedupe = false
```

Run `rigsem doctor` again. With this [configuration](https://github.com/AAyberkU/rigsem/blob/main/docs/CONFIG.md),
low available memory can keep a job waiting indefinitely. Identical commands
still run independently. A job can exceed its estimate after it starts.

## Run a check

From the plugins repository, run [the registry check](../CONTRIBUTING.md#the-check)
first so the template test can use the pinned Canvas release. Then preview
the reservation and run the registry tests.

```sh
rigsem plan --kind canvas-registry-tests -- node --run test
rigsem run --kind canvas-registry-tests -- node --run test
```

In an [Analog Canvas checkout](https://github.com/cascode-ai/analog-canvas),
choose checks using the [test guide](https://github.com/cascode-ai/analog-canvas/blob/main/docs/testing/README.md).
Wrap the outer command once. For example, when a typecheck is due, give
the first run an estimate.

```sh
rigsem run --kind canvas-typecheck --ram 8G -- pnpm typecheck
```

Keep a stable kind across worktrees. Give focused and full suites distinct
kinds so each learns from comparable runs.
On Windows, scheduled processes run at below-normal priority. Compare
elapsed time including the queue when deciding which checks to schedule.

## Use with agents

For Codex, adapt the [upstream instructions](https://github.com/AAyberkU/rigsem/blob/main/docs/AGENTS-SNIPPET.md)
in your [user instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md).
Scope them to your Canvas checkouts. For Claude Code, see the
[upstream plugin](https://github.com/AAyberkU/rigsem#install).
Check `rigsem status` from another terminal during a run to verify participation.

If a job waits, keep the original invocation open and read its reason with
`rigsem status`. Check previous peaks with `rigsem history canvas-typecheck`.
Free memory by letting other work finish. Use the command's final exit
code for the result. The repository's validation requirements still apply.

To opt out, remove the scheduling instructions or disable the agent hook,
let running jobs finish and run the original commands directly. To uninstall,
remove rigsem through the installation method you used. For a standalone
binary, remove the executable and its dedicated PATH entry.

# Pi Subagents

A pi extension that gives the parent agent one tool to delegate tasks to
short-lived in-process subagents. Each child is a normal pi session with its
own context window and runs until the delegated task finishes.

Based heavily on https://github.com/earendil-works/pi/tree/v1.10.0/packages/coding-agent/examples/extensions/subagent, except subagents run in the same process.

## Tools

- `subagent`: delegate one task or a group of tasks to child sessions and
  return their final output. Modes:
  - Single: `{ task, name?, cwd? }` runs one task.
  - Parallel: `{ tasks: [{ task, name?, cwd? }, ...] }` runs up to 8 tasks,
    with 4 running concurrently.
  - Chain: `{ chain: [{ task, name?, cwd? }, ...] }` runs steps sequentially.
    Each step's task can contain `{previous}` to receive the prior step's final
    output.

Specify exactly one mode. `name` is an optional display label and defaults to
`subagent` for single mode and `subagent-<n>` for parallel and chain items.
`cwd` is optional and resolves relative to the parent working directory. You
do not need to define an agent; every child inherits the parent session's
model, thinking level, tools, extensions, and settings.

The tool call waits for the child tasks to finish. Parallel tasks return their
outputs separately, capped at 50 KB per task. Single and chain output is
truncated to the model output limits, with the full result preserved in tool
details. Cancelling the tool call aborts the child tasks.

## Behavior

- Subagents run in the parent pi process using the SDK `createAgentSession()`.
- Child sessions use an in-memory `SessionManager`, so a child leaves no
  session file behind. A child session is disposed when its task returns.
- The child model runtime copies every registered provider and native provider
  from the parent model registry before refreshing without network access.
- Child sessions are marked with a custom entry and exclude the `subagent`
  tool so a child cannot spawn recursive subagents.
- Child extension dialogs such as permission approvals are forwarded to the
  parent UI. Dialog requests are serialized across subagents. Child status and
  editor mutations are suppressed so a child cannot overwrite the parent TUI.
- When the parent session shuts down or the tool call is cancelled, active
  child sessions are aborted and disposed.
- The tool streams progress updates while single, parallel, and chain tasks run,
  and renders collapsed and expanded results with tasks, tool calls, final
  output, and usage statistics.

## Permissions

The permissions extension keeps one active permission state per process, so
in-process child sessions use the same mode and group levels as the root
session. The subagent extension does not copy permission entries, poll the
parent branch, or replay `/permissions` commands.

A child permission extension receives the parent UI context and mode when it is
bound, so `ask` decisions prompt the user in the parent TUI. Approval prompts
include the subagent session name. If the parent has no UI, the permissions
extension keeps its fail-closed denial behavior.

## Install

Add the package source to pi:

```sh
pi install git:github.com/masonh22/pi-subagents
```

## Development

Run the tests:

```sh
npm test
```

Run the checks:

```sh
./check.sh
```

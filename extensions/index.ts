/**
 * Subagent tool: delegate tasks to short-lived in-process subagents with
 * isolated context. Supports single, parallel, and chain modes.
 *
 * Subagents run in the same process.
 */

import * as os from "node:os";
import type { Message } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  formatReadLineRange,
  getMarkdownTheme,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  CHILD_MARKER_TYPE,
  emptyUsage,
  getFinalOutput,
  runSingleAgent,
  type SingleResult,
  type UsageStats,
} from "./runner.ts";
import { createSerialQueue, type SerialQueue } from "./ui.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;

interface SubagentDetails {
  mode: "single" | "parallel" | "chain";
  results: SingleResult[];
  isError: boolean;
}

type DisplayItem =
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; args: Record<string, unknown> };

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens?: number;
    turns?: number;
  },
  model?: string,
): string {
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`in:${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`out:${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`cacheRead:${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`cacheWrite:${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens && usage.contextTokens > 0) {
    parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  }
  if (model) parts.push(model);
  return parts.join(" ");
}

function formatToolCall(
  toolName: string,
  args: Record<string, unknown>,
  themeFg: (color: any, text: string) => string,
): string {
  const shortenPath = (p: string) => {
    const home = os.homedir();
    return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
  };

  switch (toolName) {
    case "bash": {
      const command = (args.command as string) || "...";
      const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
      return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
    }
    case "read": {
      const rawPath = (args.file_path || args.path || "...") as string;
      const filePath = shortenPath(rawPath);
      const lineRange = formatReadLineRange(args.offset, args.limit);
      let text = themeFg("accent", filePath);
      if (lineRange) {
        text += themeFg("warning", lineRange);
      }
      return themeFg("muted", "read ") + text;
    }
    case "write": {
      const rawPath = (args.file_path || args.path || "...") as string;
      const filePath = shortenPath(rawPath);
      const content = (args.content || "") as string;
      const lines = content.split("\n").length;
      let text = themeFg("muted", "write ") + themeFg("accent", filePath);
      if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
      return text;
    }
    case "edit": {
      const rawPath = (args.file_path || args.path || "...") as string;
      return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
    }
    case "ls": {
      const rawPath = (args.path || ".") as string;
      return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
    }
    case "find": {
      const pattern = (args.pattern || "*") as string;
      const rawPath = (args.path || ".") as string;
      return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
    }
    case "grep": {
      const pattern = (args.pattern || "") as string;
      const rawPath = (args.path || ".") as string;
      return (
        themeFg("muted", "grep ") +
        themeFg("accent", `/${pattern}/`) +
        themeFg("dim", ` in ${shortenPath(rawPath)}`)
      );
    }
    default: {
      const argsStr = JSON.stringify(args);
      const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
      return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
    }
  }
}

function isFailedResult(result: SingleResult): boolean {
  return result.status === "failed" || result.status === "aborted";
}

function getFailureEvidence(result: SingleResult): string {
  const evidence: string[] = [];
  const seen = new Set<string>();
  const add = (label: string, value: string | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    evidence.push(`${label}: ${text}`);
  };

  add("Error", result.errorMessage);
  add("Assistant output", getFinalOutput(result.messages));
  return evidence.join("\n\n") || "(no output)";
}

function getFailureSummary(result: SingleResult): string {
  return result.errorMessage?.trim() || getFinalOutput(result.messages) || "(no output)";
}

function getResultOutput(result: SingleResult): string {
  return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
  const byteLength = Buffer.byteLength(output, "utf8");
  if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

  let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
  while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

function truncateModelOutput(output: string): string {
  const initial = truncateHead(output);
  if (!initial.truncated) return output;

  const body = truncateHead(output, {
    maxLines: DEFAULT_MAX_LINES - 2,
    maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
  });
  const omittedBytes = initial.totalBytes - body.outputBytes;
  const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
  return body.content ? `${body.content}\n\n${notice}` : notice;
}

function getDisplayItems(messages: readonly Message[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type === "text") items.push({ type: "text", text: part.text });
        else if (part.type === "toolCall") {
          items.push({ type: "toolCall", name: part.name, args: part.arguments as Record<string, unknown> });
        }
      }
    }
  }
  return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: TOut[] = new Array(items.length);
  let nextIndex = 0;
  const workers = new Array(limit).fill(null).map(async () => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

const TaskItem = Type.Object({
  name: Type.Optional(
    Type.String({ description: "Display name for the subagent. Defaults to subagent-<n>." }),
  ),
  task: Type.String({ description: "Task to delegate to the subagent" }),
  cwd: Type.Optional(Type.String({ description: "Working directory for the subagent" })),
});

const SubagentParams = Type.Object({
  task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
  name: Type.Optional(
    Type.String({ description: "Display name for the subagent (for single mode). Defaults to subagent." }),
  ),
  tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {name, task, cwd} for parallel execution" })),
  chain: Type.Optional(Type.Array(TaskItem, { description: "Array of {name, task, cwd} for sequential execution" })),
  cwd: Type.Optional(Type.String({ description: "Working directory for the subagent (single mode)" })),
});

function resolveName(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}

function isChildSession(ctx: ExtensionContext): boolean {
  return ctx.sessionManager
    .getBranch()
    .some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === CHILD_MARKER_TYPE,
    );
}

function registerTool(
  pi: ExtensionAPI,
  dialogQueue: SerialQueue,
  getSessionSignal: () => AbortSignal | undefined,
): void {
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: [
      "Delegate tasks to subagents with isolated context.",
      "Modes: single (task), parallel (tasks array), chain (sequential with {previous} placeholder).",
    ].join(" "),
    promptSnippet: "Delegate tasks to subagents with isolated context",
    promptGuidelines: [
      "Use subagent to delegate a self-contained task to a subagent. Use tasks for parallel work or chain to pass the previous output into the next task with {previous}.",
    ],
    parameters: SubagentParams,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const sessionSignal = getSessionSignal();
      const combinedSignal = sessionSignal
        ? AbortSignal.any([signal, sessionSignal])
        : signal;

      const hasChain = (params.chain?.length ?? 0) > 0;
      const hasTasks = (params.tasks?.length ?? 0) > 0;
      const hasSingle = typeof params.task === "string" && params.task.length > 0;
      const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

      const makeDetails =
        (mode: "single" | "parallel" | "chain", forceError = false) =>
        (results: SingleResult[]): SubagentDetails => ({
          mode,
          results,
          isError: forceError || results.some(isFailedResult),
        });

      if (modeCount !== 1) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Invalid parameters. Provide exactly one mode: task, tasks, or chain.",
            },
          ],
          details: makeDetails("single", true)([]),
        };
      }

      if (params.chain && params.chain.length > 0) {
        const results: SingleResult[] = [];
        let previousOutput = "";

        for (let i = 0; i < params.chain.length; i++) {
          const step = params.chain[i];
          const stepName = resolveName(step.name, `subagent-${i + 1}`);
          const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

          const result = await runSingleAgent({
            parentCtx: ctx,
            dialogQueue,
            name: stepName,
            task: taskWithContext,
            ...(step.cwd !== undefined ? { cwd: step.cwd } : {}),
            step: i + 1,
            signal: combinedSignal,
            onUpdate: onUpdate
              ? (current) => {
                  onUpdate({
                    content: [
                      {
                        type: "text",
                        text: getFinalOutput(current.messages) || "(running...)",
                      },
                    ],
                    details: makeDetails("chain")([...results, current]),
                  });
                }
              : undefined,
          });
          results.push(result);

          if (isFailedResult(result)) {
            const errorMsg = getResultOutput(result);
            return {
              content: [
                {
                  type: "text" as const,
                  text: truncateModelOutput(`Chain stopped at step ${i + 1} (${stepName}): ${errorMsg}`),
                },
              ],
              details: makeDetails("chain")(results),
            };
          }
          previousOutput = getFinalOutput(result.messages);
        }
        return {
          content: [
            {
              type: "text" as const,
              text: truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)"),
            },
          ],
          details: makeDetails("chain")(results),
        };
      }

      if (params.tasks && params.tasks.length > 0) {
        if (params.tasks.length > MAX_PARALLEL_TASKS) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
              },
            ],
            details: makeDetails("parallel", true)([]),
          };
        }

        const allResults: SingleResult[] = new Array(params.tasks.length);
        for (let i = 0; i < params.tasks.length; i++) {
          allResults[i] = {
            name: resolveName(params.tasks[i].name, `subagent-${i + 1}`),
            task: params.tasks[i].task,
            status: "pending",
            messages: [],
            usage: emptyUsage(),
          };
        }

        const emitParallelUpdate = () => {
          if (!onUpdate) return;
          const running = allResults.filter((result) => result.status === "running").length;
          const pending = allResults.filter((result) => result.status === "pending").length;
          const done = allResults.length - running - pending;
          onUpdate({
            content: [
              {
                type: "text" as const,
                text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
              },
            ],
            details: makeDetails("parallel")([...allResults]),
          });
        };

        const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
          const result = await runSingleAgent({
            parentCtx: ctx,
            dialogQueue,
            name: resolveName(t.name, `subagent-${index + 1}`),
            task: t.task,
            ...(t.cwd !== undefined ? { cwd: t.cwd } : {}),
            signal: combinedSignal,
            onUpdate: (current) => {
              allResults[index] = current;
              emitParallelUpdate();
            },
          });
          allResults[index] = result;
          emitParallelUpdate();
          return result;
        });

        const successCount = results.filter((r) => !isFailedResult(r)).length;
        const summaries = results.map((r) => {
          const output = truncateParallelOutput(getResultOutput(r));
          const status =
            isFailedResult(r) && r.stopReason && r.stopReason !== "end"
              ? `${r.status} (${r.stopReason})`
              : r.status;
          return `### [${r.name}] ${status}\n\n${output}`;
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
            },
          ],
          details: makeDetails("parallel")(results),
        };
      }

      if (typeof params.task === "string" && params.task.length > 0) {
        const singleName = resolveName(params.name, "subagent");
        const result = await runSingleAgent({
          parentCtx: ctx,
          dialogQueue,
          name: singleName,
          task: params.task,
          ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
          signal: combinedSignal,
          onUpdate: onUpdate
            ? (current) => {
                onUpdate({
                  content: [
                    {
                      type: "text",
                      text: getFinalOutput(current.messages) || "(running...)",
                    },
                  ],
                  details: makeDetails("single")([current]),
                });
              }
            : undefined,
        });
        if (isFailedResult(result)) {
          const errorMsg = getResultOutput(result);
          return {
            content: [
              {
                type: "text" as const,
                text: truncateModelOutput(`Subagent ${result.stopReason || result.status}: ${errorMsg}`),
              },
            ],
            details: makeDetails("single")([result]),
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)"),
            },
          ],
          details: makeDetails("single")([result]),
        };
      }

      return {
        content: [{ type: "text" as const, text: "Invalid parameters. Provide exactly one mode: task, tasks, or chain." }],
        details: makeDetails("single", true)([]),
      };
    },

    renderCall(args, theme, _context) {
      if (args.chain && args.chain.length > 0) {
        let text =
          theme.fg("toolTitle", theme.bold("subagent ")) +
          theme.fg("accent", `chain (${args.chain.length} steps)`);
        for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
          const step = args.chain[i];
          const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
          const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
          text +=
            "\n  " +
            theme.fg("muted", `${i + 1}.`) +
            " " +
            theme.fg("accent", resolveName(step.name, `subagent-${i + 1}`)) +
            theme.fg("dim", ` ${preview}`);
        }
        if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
        return new Text(text, 0, 0);
      }
      if (args.tasks && args.tasks.length > 0) {
        let text =
          theme.fg("toolTitle", theme.bold("subagent ")) +
          theme.fg("accent", `parallel (${args.tasks.length} tasks)`);
        for (let i = 0; i < Math.min(args.tasks.length, 3); i++) {
          const t = args.tasks[i];
          const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
          text += `\n  ${theme.fg("accent", resolveName(t.name, `subagent-${i + 1}`))}${theme.fg("dim", ` ${preview}`)}`;
        }
        if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
        return new Text(text, 0, 0);
      }
      const name = resolveName(args.name, "subagent");
      const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
      let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", name);
      text += `\n  ${theme.fg("dim", preview)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme, _context) {
      const details = result.details as SubagentDetails | undefined;
      if (!details || details.results.length === 0) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
      }

      const mdTheme = getMarkdownTheme();

      const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
        const toShow = limit ? items.slice(-limit) : items;
        const skipped = limit && items.length > limit ? items.length - limit : 0;
        let text = "";
        if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
        for (const item of toShow) {
          if (item.type === "text") {
            const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
            text += `${theme.fg("toolOutput", preview)}\n`;
          } else {
            text += `${theme.fg("muted", "-> ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
          }
        }
        return text.trimEnd();
      };

      const resultIcon = (child: SingleResult): string => {
        if (child.status === "pending" || child.status === "running") {
          return theme.fg("warning", "[...]");
        }
        if (isFailedResult(child)) return theme.fg("error", "[x]");
        return theme.fg("success", "[ok]");
      };

      if (details.mode === "single" && details.results.length === 1) {
        const r = details.results[0];
        const isError = isFailedResult(r);
        const isRunning = r.status === "pending" || r.status === "running";
        const icon = resultIcon(r);
        const displayItems = getDisplayItems(r.messages);
        const finalOutput = getFinalOutput(r.messages);

        if (expanded) {
          const container = new Container();
          let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.name))}`;
          if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
          else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
          container.addChild(new Text(header, 0, 0));
          if (isError && r.errorMessage) {
            container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
          }
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "--- Task ---"), 0, 0));
          container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "--- Output ---"), 0, 0));
          if (displayItems.length === 0 && !finalOutput) {
            container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
          } else {
            for (const item of displayItems) {
              if (item.type === "toolCall") {
                container.addChild(
                  new Text(
                    theme.fg("muted", "-> ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
                    0,
                    0,
                  ),
                );
              }
            }
            if (finalOutput) {
              container.addChild(new Spacer(1));
              container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
            }
          }
          const usageStr = formatUsageStats(r.usage, r.model);
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
          }
          return container;
        }

        let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.name))}`;
        if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
        else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
        if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
        else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
        else {
          text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
          if (displayItems.length > COLLAPSED_ITEM_COUNT) {
            text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
          }
        }
        const usageStr = formatUsageStats(r.usage, r.model);
        if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
        return new Text(text, 0, 0);
      }

      const aggregateUsage = (results: SingleResult[]): UsageStats => {
        const total: UsageStats = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          contextTokens: 0,
          turns: 0,
        };
        for (const result of results) {
          total.input += result.usage.input;
          total.output += result.usage.output;
          total.cacheRead += result.usage.cacheRead;
          total.cacheWrite += result.usage.cacheWrite;
          total.cost += result.usage.cost;
          total.turns += result.usage.turns;
        }
        return total;
      };

      if (details.mode === "chain") {
        const successCount = details.results.filter((result) => result.status === "completed").length;
        const hasActive = details.results.some(
          (result) => result.status === "pending" || result.status === "running",
        );
        let icon = theme.fg("error", "[x]");
        if (hasActive) icon = theme.fg("warning", "[...]");
        else if (successCount === details.results.length) icon = theme.fg("success", "[ok]");

        if (expanded) {
          const container = new Container();
          container.addChild(
            new Text(
              icon +
                " " +
                theme.fg("toolTitle", theme.bold("chain ")) +
                theme.fg("accent", `${successCount}/${details.results.length} steps`),
              0,
              0,
            ),
          );

          for (const r of details.results) {
            const rIcon = resultIcon(r);
            const displayItems = getDisplayItems(r.messages);
            const finalOutput = getFinalOutput(r.messages);

            container.addChild(new Spacer(1));
            container.addChild(
              new Text(
                `${theme.fg("muted", `--- Step ${r.step}: `) + theme.fg("accent", r.name)} ${rIcon}`,
                0,
                0,
              ),
            );
            container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
            if (isFailedResult(r) && r.errorMessage) {
              container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
            }

            for (const item of displayItems) {
              if (item.type === "toolCall") {
                container.addChild(
                  new Text(
                    theme.fg("muted", "-> ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
                    0,
                    0,
                  ),
                );
              }
            }

            if (finalOutput) {
              container.addChild(new Spacer(1));
              container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
            }

            const stepUsage = formatUsageStats(r.usage, r.model);
            if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
          }

          const usageStr = formatUsageStats(aggregateUsage(details.results));
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
          }
          return container;
        }

        let text =
          icon +
          " " +
          theme.fg("toolTitle", theme.bold("chain ")) +
          theme.fg("accent", `${successCount}/${details.results.length} steps`);
        for (const r of details.results) {
          const rIcon = resultIcon(r);
          const displayItems = getDisplayItems(r.messages);
          text += `\n\n${theme.fg("muted", `--- Step ${r.step}: `)}${theme.fg("accent", r.name)} ${rIcon}`;
          if (displayItems.length === 0) {
            const failed = isFailedResult(r);
            const summary = failed ? getFailureSummary(r) : "(no output)";
            text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
          } else {
            text += `\n${renderDisplayItems(displayItems, 5)}`;
          }
        }
        const usageStr = formatUsageStats(aggregateUsage(details.results));
        if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
        text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        return new Text(text, 0, 0);
      }

      if (details.mode === "parallel") {
        const running = details.results.filter((result) => result.status === "running").length;
        const pending = details.results.filter((result) => result.status === "pending").length;
        const successCount = details.results.filter((result) => result.status === "completed").length;
        const failCount = details.results.filter(isFailedResult).length;
        const isRunning = running > 0 || pending > 0;
        let icon = theme.fg("success", "[ok]");
        if (isRunning) icon = theme.fg("warning", "[...]");
        else if (failCount > 0) icon = theme.fg("warning", "[~]");
        const status = isRunning
          ? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
          : `${successCount}/${details.results.length} tasks`;

        if (expanded && !isRunning) {
          const container = new Container();
          container.addChild(
            new Text(
              `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
              0,
              0,
            ),
          );

          for (const r of details.results) {
            const rIcon = resultIcon(r);
            const displayItems = getDisplayItems(r.messages);
            const finalOutput = getFinalOutput(r.messages);

            container.addChild(new Spacer(1));
            container.addChild(
              new Text(`${theme.fg("muted", "--- ") + theme.fg("accent", r.name)} ${rIcon}`, 0, 0),
            );
            container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
            if (isFailedResult(r) && r.errorMessage) {
              container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
            }

            for (const item of displayItems) {
              if (item.type === "toolCall") {
                container.addChild(
                  new Text(
                    theme.fg("muted", "-> ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
                    0,
                    0,
                  ),
                );
              }
            }

            if (finalOutput) {
              container.addChild(new Spacer(1));
              container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
            }

            const taskUsage = formatUsageStats(r.usage, r.model);
            if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
          }

          const usageStr = formatUsageStats(aggregateUsage(details.results));
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
          }
          return container;
        }

        let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
        for (const r of details.results) {
          const rIcon = resultIcon(r);
          const displayItems = getDisplayItems(r.messages);
          text += `\n\n${theme.fg("muted", "--- ")}${theme.fg("accent", r.name)} ${rIcon}`;
          if (displayItems.length === 0) {
            const failed = isFailedResult(r);
            let summary = "(no output)";
            if (r.status === "pending") summary = "(pending...)";
            else if (r.status === "running") summary = "(running...)";
            else if (failed) summary = getFailureSummary(r);
            text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
          } else {
            text += `\n${renderDisplayItems(displayItems, 5)}`;
          }
        }
        if (!isRunning) {
          const usageStr = formatUsageStats(aggregateUsage(details.results));
          if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
        }
        if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
        return new Text(text, 0, 0);
      }

      const text = result.content[0];
      return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
    },
  });
}

export default function subagentsExtension(pi: ExtensionAPI): void {
  const dialogQueue = createSerialQueue();
  let sessionController: AbortController | undefined;
  let toolRegistered = false;

  pi.on("session_start", (_event, ctx) => {
    if (isChildSession(ctx)) {
      return;
    }
    sessionController?.abort();
    sessionController = new AbortController();
    if (!toolRegistered) {
      registerTool(pi, dialogQueue, () => sessionController?.signal);
      toolRegistered = true;
    }
  });

  pi.on("session_shutdown", () => {
    sessionController?.abort();
    sessionController = undefined;
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "subagent") {
      return;
    }
    const details = event.details as { isError?: boolean } | undefined;
    if (details?.isError) {
      return { isError: true };
    }
  });
}

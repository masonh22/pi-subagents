/**
 * Runs one short-lived in-process child AgentSession for a single task.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createSubagentUIContext, type SerialQueue } from "./ui.ts";

export const CHILD_MARKER_TYPE = "pi-subagents-child";
export const SUBAGENT_TOOL_NAMES = ["subagent"];

export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

export interface SingleResult {
  name: string;
  task: string;
  status: ChildStatus;
  messages: Message[];
  usage: UsageStats;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  step?: number;
}

export interface RunSingleAgentOptions {
  parentCtx: ExtensionContext;
  dialogQueue: SerialQueue;
  name: string;
  task: string;
  cwd?: string;
  step?: number;
  signal?: AbortSignal;
  onUpdate?: (result: SingleResult) => void;
}

export function emptyUsage(): UsageStats {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  };
}

function createUnstartedResult(
  name: string,
  task: string,
  step: number | undefined,
  status: "aborted" | "failed",
  errorMessage?: string,
): SingleResult {
  return {
    name,
    task,
    status,
    messages: [],
    usage: emptyUsage(),
    errorMessage,
    step,
  };
}

export async function runSingleAgent(options: RunSingleAgentOptions): Promise<SingleResult> {
  const { parentCtx, task, signal } = options;
  const childCwd = options.cwd ? path.resolve(parentCtx.cwd, options.cwd) : parentCtx.cwd;

  if (signal?.aborted) {
    return createUnstartedResult(
      options.name,
      task,
      options.step,
      "aborted",
      "Subagent was aborted before starting",
    );
  }
  if (!isDirectory(childCwd)) {
    return createUnstartedResult(
      options.name,
      task,
      options.step,
      "failed",
      `Subagent working directory does not exist: ${childCwd}`,
    );
  }

  const currentResult: SingleResult = {
    name: options.name,
    task,
    status: "running",
    messages: [],
    usage: emptyUsage(),
    step: options.step,
  };
  options.onUpdate?.(currentResult);

  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let unsubscribe = (): void => {};
  const onAbort = (): void => {
    if (session) {
      void session.abort();
    }
  };

  try {
    const sessionManager = SessionManager.inMemory(childCwd);
    sessionManager.appendCustomEntry(CHILD_MARKER_TYPE, {
      name: options.name,
      parentSessionId: parentCtx.sessionManager.getSessionId(),
      createdAt: new Date().toISOString(),
    });
    sessionManager.appendSessionInfo(`subagent: ${options.name}`);

    const modelRuntime = await createChildModelRuntime(parentCtx);
    if (signal?.aborted) {
      return createUnstartedResult(
        options.name,
        task,
        options.step,
        "aborted",
        "Subagent was aborted before starting",
      );
    }

    const created = await createAgentSession({
      cwd: childCwd,
      agentDir: getAgentDir(),
      sessionManager,
      modelRuntime,
      excludeTools: SUBAGENT_TOOL_NAMES,
      ...(parentCtx.model ? { model: parentCtx.model } : {}),
      ...(parentCtx.thinkingLevel ? { thinkingLevel: parentCtx.thinkingLevel } : {}),
    });
    session = created.session;

    if (signal?.aborted) {
      return createUnstartedResult(
        options.name,
        task,
        options.step,
        "aborted",
        "Subagent was aborted before starting",
      );
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    const uiContext = parentCtx.hasUI
      ? createSubagentUIContext(parentCtx.ui, `subagent ${options.name}`, options.dialogQueue)
      : undefined;
    await session.bindExtensions({
      mode: parentCtx.mode,
      ...(uiContext ? { uiContext } : {}),
      onError: (error) => {
        currentResult.errorMessage = `${error.event}: ${error.error}`;
      },
    });

    if (signal?.aborted) {
      currentResult.status = "aborted";
      currentResult.errorMessage ||= "Subagent was aborted before starting";
      return currentResult;
    }

    unsubscribe = session.subscribe((event) => {
      if (event.type !== "message_end") {
        return;
      }
      const eventMessage = event.message;
      if (
        eventMessage.role !== "user" &&
        eventMessage.role !== "assistant" &&
        eventMessage.role !== "toolResult"
      ) {
        return;
      }
      const message = eventMessage as Message;
      currentResult.messages.push(message);
      if (message.role === "assistant") {
        currentResult.usage.turns++;
        currentResult.usage.input += message.usage.input;
        currentResult.usage.output += message.usage.output;
        currentResult.usage.cacheRead += message.usage.cacheRead;
        currentResult.usage.cacheWrite += message.usage.cacheWrite;
        currentResult.usage.cost += message.usage.cost.total;
        currentResult.usage.contextTokens = message.usage.totalTokens;
        if (!currentResult.model) {
          currentResult.model = message.model;
        }
        currentResult.stopReason = message.stopReason;
        currentResult.errorMessage = message.errorMessage;
      }
      options.onUpdate?.(currentResult);
    });

    await session.prompt(`Task: ${task}`, { expandPromptTemplates: false });

    if (signal?.aborted) {
      currentResult.status = "aborted";
      currentResult.errorMessage ||= "Subagent was aborted";
    } else if (currentResult.stopReason === "aborted") {
      currentResult.status = "aborted";
      currentResult.errorMessage ||= "Subagent was aborted";
    } else if (currentResult.stopReason === "error") {
      currentResult.status = "failed";
      currentResult.errorMessage ||= "Assistant request failed";
    } else {
      currentResult.status = "completed";
    }
    return currentResult;
  } catch (error) {
    if (signal?.aborted) {
      currentResult.status = "aborted";
      currentResult.errorMessage ||= "Subagent was aborted";
    } else {
      currentResult.status = "failed";
      currentResult.errorMessage = formatError(error);
    }
    return currentResult;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      unsubscribe();
    } catch {
      // Ignore listener cleanup errors.
    }
    if (session) {
      try {
        session.dispose();
      } catch {
        // Ignore disposal errors.
      }
    }
  }
}

async function createChildModelRuntime(parentCtx: ExtensionContext): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create();
  const parentRegistry = parentCtx.modelRegistry;
  for (const providerId of parentRegistry.getRegisteredProviderIds()) {
    const native = parentRegistry.getRegisteredNativeProvider(providerId);
    if (native) {
      modelRuntime.registerNativeProvider(native);
      continue;
    }
    const config = parentRegistry.getRegisteredProviderConfig(providerId);
    if (config) {
      modelRuntime.registerProvider(providerId, config);
    }
  }
  await modelRuntime.refresh({ allowNetwork: false });
  return modelRuntime;
}

export function getFinalOutput(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text") {
          return part.text;
        }
      }
    }
  }
  return "";
}

function isDirectory(value: string): boolean {
  try {
    return fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

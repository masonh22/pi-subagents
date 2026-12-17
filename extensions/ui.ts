/**
 * Forward child extension UI requests to the parent session's UI.
 *
 * Dialogs are serialized so parallel subagents cannot open competing dialogs.
 * Status and editor mutations from child sessions are suppressed so a child
 * cannot overwrite the parent TUI state.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export interface SerialQueue {
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const result = tail.then(task, task);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

export function createSubagentUIContext(
  base: ExtensionUIContext,
  label: string,
  queue: SerialQueue,
): ExtensionUIContext {
  const prefix = (title: string): string => `[${label}] ${title}`;
  const overrides: Record<string, unknown> = {
    select: (title: string, options: string[], opts?: unknown) =>
      queue.run(() => base.select(prefix(title), options, opts as never)),
    confirm: (title: string, message: string, opts?: unknown) =>
      queue.run(() => base.confirm(prefix(title), message, opts as never)),
    input: (title: string, placeholder?: string, opts?: unknown) =>
      queue.run(() => base.input(prefix(title), placeholder, opts as never)),
    editor: (title: string, prefill?: string) =>
      queue.run(() => base.editor(prefix(title), prefill)),
    custom: (factory: unknown, options?: unknown) =>
      queue.run(() => base.custom(factory as never, options as never)),
    notify: (message: string, type?: "info" | "warning" | "error") => {
      if (type === "warning" || type === "error") {
        base.notify(`[${label}] ${message}`, type);
      }
    },
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    setToolsExpanded: () => {},
    getToolsExpanded: () => false,
  };

  return new Proxy(base, {
    get(target, property, receiver) {
      if (typeof property === "string" && Object.hasOwn(overrides, property)) {
        return overrides[property];
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ExtensionUIContext;
}

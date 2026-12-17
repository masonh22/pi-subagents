import test from "node:test";
import assert from "node:assert/strict";
import { createSerialQueue, createSubagentUIContext } from "../extensions/ui.ts";

test("serial queue runs tasks in order one at a time", async () => {
  const queue = createSerialQueue();
  const order: string[] = [];
  let releaseFirst: () => void = () => {};
  const first = queue.run(
    () =>
      new Promise<string>((resolve) => {
        order.push("first-start");
        releaseFirst = () => {
          order.push("first-end");
          resolve("one");
        };
      }),
  );
  const second = queue.run(async () => {
    order.push("second");
    return "two";
  });

  await Promise.resolve();
  assert.deepEqual(order, ["first-start"]);
  releaseFirst();
  assert.equal(await first, "one");
  assert.equal(await second, "two");
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
});

test("forwards dialogs with label and suppresses status changes", async () => {
  const calls: unknown[] = [];
  const notices: unknown[] = [];
  const base = {
    select: async (title: string, options: string[]) => {
      calls.push(["select", title, options]);
      return options[0];
    },
    confirm: async (title: string, message: string) => {
      calls.push(["confirm", title, message]);
      return true;
    },
    input: async (title: string) => {
      calls.push(["input", title]);
      return "reply";
    },
    editor: async (title: string) => {
      calls.push(["editor", title]);
      return "text";
    },
    custom: async (factory: unknown) => {
      calls.push(["custom", factory]);
      return "custom-result";
    },
    notify: (message: string) => {
      notices.push(message);
    },
    setStatus: () => {
      throw new Error("child must not change parent status");
    },
    setWidget: () => {
      throw new Error("child must not change parent widget");
    },
    getToolsExpanded: () => true,
    theme: { name: "test" },
  };

  const ui = createSubagentUIContext(base as never, "subagent worker", createSerialQueue());
  assert.equal(await ui.select("Allow bash?", ["Allow", "Deny"]), "Allow");
  assert.equal(await ui.confirm("Allow bash?", "rm -rf"), true);
  assert.equal(await ui.input("Reason?"), "reply");
  assert.equal(await ui.editor("Edit"), "text");
  assert.equal(await ui.custom((() => {}) as never), "custom-result");
  ui.setStatus("permissions", "mode: write");
  ui.setWidget("x", ["y"]);
  ui.notify("mode changed", "info");
  ui.notify("bad config", "warning");

  assert.deepEqual(calls, [
    ["select", "[subagent worker] Allow bash?", ["Allow", "Deny"]],
    ["confirm", "[subagent worker] Allow bash?", "rm -rf"],
    ["input", "[subagent worker] Reason?"],
    ["editor", "[subagent worker] Edit"],
    ["custom", calls[4][1]],
  ]);
  assert.deepEqual(notices, ["[subagent worker] bad config"]);
  assert.equal(ui.getEditorText(), "");
  assert.equal(ui.getToolsExpanded(), false);
  assert.deepEqual(ui.theme, { name: "test" });
});

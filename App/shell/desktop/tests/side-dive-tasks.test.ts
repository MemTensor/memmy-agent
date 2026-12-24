import { describe, expect, it } from "vitest";
import { AppEventQueue } from "../src/main/side-dive/app-events.js";
import { isInput } from "../src/main/side-dive/contract.js";
import { parsePlan } from "../src/main/side-dive/model.js";
import { parseTaskCommand, SessionTasks, taskStep, type TaskStep } from "../src/main/side-dive/tasks.js";

const task = (action: TaskStep["action"], taskID: number): TaskStep => ({ op: "task", action, taskID });

describe("task commands", () => {
  it.each(["activate", "dismiss", "finish"] as const)("decodes computer.task.%s", (action) => {
    const command = { type: "computer.task." + action, task_id: 21 };
    const step = parseTaskCommand(command);
    expect(step).toEqual(task(action, 21));
    expect(isInput(step)).toBe(false);
    expect(parsePlan(JSON.stringify(command)).steps).toEqual([step]);
    expect(parsePlan(JSON.stringify(step)).steps).toEqual([step]);
  });

  it("keeps task numbers separate from command IDs and requires release before task management", () => {
    const queue = new AppEventQueue();
    const command = { type: "computer.task.activate", task_id: 2 };
    const ready = { op: "ready", command_id: "12", command };
    expect(
      queue.accept({
        type: "computer.commands",
        batch_seq: 1,
        updates: [ready, ready, { ...ready, command_id: "13" }],
      }),
    ).toMatchObject([
      { id: "12", plan: { steps: [task("activate", 2)] } },
      { id: "13", plan: { steps: [task("activate", 2)] } },
    ]);
    expect(() =>
      parsePlan(
        JSON.stringify({
          steps: [task("finish", 2), { op: "click", index: "1" }],
        }),
      ),
    ).toThrow("format");
    queue.submit({ type: "computer.hold", key: "shift" });
    expect(() => queue.submit(command)).toThrow();
  });

  it.each([undefined, null, 0, -1, "3", 0.1, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects a nonpositive or unsafe ID %s on both channels",
    (task_id) => {
      expect(() => parseTaskCommand({ type: "computer.task.activate", task_id })).toThrow();
      expect(taskStep.safeParse({ op: "task", action: "activate", taskID: task_id }).success).toBe(false);
    },
  );

  it("does not accept unrelated commands, voice aliases or embedded input", () => {
    const command = { type: "computer.task.finish", task_id: 8 };
    for (const invalid of [
      { ...command, type: "computer.task.stop" },
      { ...command, type: "computer.task.queue" },
      { ...command, type: "computer.click" },
      { ...command, command: { op: "click", index: "1" } },
      { ...command, submission_id: "another" },
      { ...command, success: true },
      { type: "computer.task.activate", voice_alias: 1 },
    ])
      expect(() => parseTaskCommand(invalid)).toThrow();
  });
});

describe("session task state", () => {
  it("links one ID to each submission and promotes only the first queued task", () => {
    const tasks = new SessionTasks();
    expect(() => tasks.submit("  ")).toThrow();
    expect(["a", "b", "a", "c"].map((id) => tasks.submit(id))).toEqual([1, 2, 1, 3]);
    expect(tasks.snapshot()).toEqual([
      { id: 1, state: "active", hidden: false },
      { id: 2, state: "queued", hidden: false },
      { id: 3, state: "queued", hidden: false },
    ]);
    tasks.pause("a");
    tasks.complete("a");
    expect(tasks.submit("a")).toBe(1);
    expect(tasks.snapshot().map((item) => item.state)).toEqual(["paused", "active", "queued"]);
    tasks.complete("b");
    tasks.pause("b");
    expect(tasks.snapshot().map((item) => item.state)).toEqual(["paused", "done", "active"]);
    expect(tasks.apply(task("dismiss", 3), "a").ok).toBe(false);
    expect(tasks.apply(task("dismiss", 3), "b").ok).toBe(false);
    expect(tasks.apply(task("activate", 1), "unknown").ok).toBe(false);
    expect(tasks.apply(task("activate", 90), "c").ok).toBe(false);
  });

  it("keeps a dismissed ID reserved and never reopens a task by resubmitting it", () => {
    const tasks = new SessionTasks();
    const id = tasks.submit("first");
    tasks.submit("second");
    expect(tasks.apply(task("dismiss", id), "first")).toMatchObject({ ok: true, taskID: id });
    tasks.complete("first");
    expect(tasks.submit("first")).toBe(id);
    expect(tasks.apply(task("activate", id), "second").ok).toBe(false);
    expect(tasks.snapshot()).toEqual([{ id: 2, state: "active", hidden: false }]);
    expect(tasks.submit("third")).toBe(3);
    tasks.clear();
    expect(tasks.snapshot()).toEqual([]);
    expect(tasks.submit("new")).toBe(1);
    expect(tasks.apply(task("dismiss", id), "first").ok).toBe(false);
    expect(tasks.snapshot()).toEqual([{ id: 1, state: "active", hidden: false }]);
  });

  it("requires host confirmation even after an explicit activation", () => {
    const tasks = new SessionTasks();
    const id = tasks.submit("one");
    const finish = task("finish", id);
    expect(tasks.apply(finish, "one")).toMatchObject({
      ok: false,
      feedback: expect.stringContaining("unacknowledged"),
    });
    expect(tasks.apply(task("activate", id), "one").ok).toBe(true);
    expect(tasks.apply(finish, "one")).toMatchObject({
      ok: false,
      feedback: expect.stringContaining("no confirmed result"),
    });
    expect(tasks.snapshot()[0].state).toBe("active");
    tasks.complete("one");
    expect(tasks.apply(finish, "one").ok).toBe(true);
    expect(tasks.apply(task("activate", id), "one").ok).toBe(false);
    expect(tasks.snapshot()[0].state).toBe("done");
  });

  it("does not promote a third task while another task remains active", () => {
    const tasks = new SessionTasks();
    tasks.submit("first");
    const next = tasks.submit("next");
    tasks.submit("last");
    expect(tasks.apply(task("activate", next), "next").ok).toBe(true);
    tasks.complete("first");
    expect(tasks.snapshot().map((item) => item.state)).toEqual(["done", "active", "queued"]);
    tasks.pause("last");
    tasks.complete("next");
    expect(tasks.snapshot().map((item) => item.state)).toEqual(["done", "done", "paused"]);
  });
});

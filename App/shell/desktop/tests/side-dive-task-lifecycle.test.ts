import { describe, expect, it } from "vitest";
import { SessionTasks, type TaskStep } from "../src/main/side-dive/tasks.js";
import { beforeInput } from "../src/main/side-dive/context.js";
import { confirmed, feedbackHistory } from "../src/main/side-dive/feedback.js";
import type { View } from "../src/main/side-dive/contract.js";

const step = (action: TaskStep["action"], taskID: number): TaskStep => ({ op: "task", action, taskID });
const states = (tasks: SessionTasks) => tasks.snapshot().map(({ state }) => state);

describe("task ownership during steering", () => {
  it("reserves the active slot while typing and resumes only the interrupted submission", () => {
    const tasks = new SessionTasks();
    const current = tasks.submit("first");
    tasks.interrupt("first");
    tasks.interrupt("first");
    const pending = tasks.submit("pending");
    tasks.complete("first");
    tasks.complete("pending");
    expect(tasks.resume("pending")).toBe(false);
    expect(tasks.apply(step("dismiss", current), "pending").ok).toBe(false);
    expect(tasks.apply(step("dismiss", pending), "first").ok).toBe(false);
    expect(states(tasks)).toEqual(["paused", "queued"]);
    expect(tasks.resume("first")).toBe(true);
    expect(tasks.resume("first")).toBe(false);
    expect(states(tasks)).toEqual(["active", "queued"]);
    tasks.complete("first");
    expect(states(tasks)).toEqual(["done", "active"]);
  });

  it("uses a new request for replacement instructions and ignores the abandoned continuation", () => {
    const tasks = new SessionTasks();
    tasks.submit("initial");
    tasks.interrupt("initial");
    tasks.pause("initial");
    const id = tasks.submit("replacement");
    expect(tasks.resume("initial")).toBe(false);
    tasks.complete("initial");
    expect(tasks.apply(step("dismiss", id), "initial").ok).toBe(false);
    expect(states(tasks)).toEqual(["paused", "active"]);
    tasks.clear();
    tasks.submit("new owner");
    expect(tasks.resume("replacement")).toBe(false);
    expect(tasks.apply(step("dismiss", 1), "initial").ok).toBe(false);
    expect(states(tasks)).toEqual(["active"]);
  });

  it.each(["complete", "pause", "dismiss"] as const)("retires only the current submission on %s", (ending) => {
    const tasks = new SessionTasks();
    const prior = tasks.submit("prior");
    tasks.pause("prior");
    const current = tasks.submit("current");
    const next = tasks.submit("next");
    tasks.submit("later");
    expect(tasks.apply(step("activate", prior), "current").ok).toBe(true);
    expect(tasks.apply(step("activate", prior), "current").ok).toBe(true);
    expect(states(tasks)).toEqual(["active", "active", "queued", "queued"]);
    expect(tasks.apply(step("dismiss", current), "prior").ok).toBe(false);
    expect(tasks.apply(step("dismiss", prior), "prior").ok).toBe(false);
    tasks.pause("prior");
    tasks.complete("prior");
    tasks.interrupt("prior");
    expect(tasks.resume("prior")).toBe(false);
    expect(tasks.apply(step("finish", prior), "current").ok).toBe(false);
    tasks.interrupt("current");
    expect(states(tasks)).toEqual(["paused", "paused", "queued", "queued"]);
    expect(tasks.resume("current")).toBe(true);
    if (ending === "dismiss") expect(tasks.apply(step("dismiss", current), "current").ok).toBe(true);
    else tasks[ending]("current");
    expect(tasks.snapshot().find((task) => task.id === prior)?.state).toBe("paused");
    expect(tasks.snapshot().find((task) => task.id === next)?.state).toBe("active");
    expect(states(tasks).at(-1)).toBe("queued");
    tasks.complete("prior");
    expect(tasks.apply(step("finish", prior), "next").ok).toBe(false);
    expect(tasks.apply(step("dismiss", next), "prior").ok).toBe(false);
    expect(tasks.apply(step("dismiss", next), "current").ok).toBe(false);
  });

  it("does not release a selected task to another active submission or resurrect it after dismissal", () => {
    const tasks = new SessionTasks();
    const old = tasks.submit("old");
    tasks.pause("old");
    tasks.submit("focus");
    const other = tasks.submit("other");
    tasks.apply(step("activate", other), "other");
    tasks.apply(step("activate", old), "focus");
    expect(tasks.apply(step("activate", old), "other").ok).toBe(false);
    expect(tasks.apply(step("dismiss", old), "other").ok).toBe(false);
    expect(tasks.apply(step("dismiss", old), "focus").ok).toBe(true);
    tasks.pause("focus");
    expect(tasks.submit("old")).toBe(old);
    expect(tasks.snapshot().some((v) => v.id === old)).toBe(false);
    expect(tasks.apply(step("dismiss", other), "old").ok).toBe(false);
  });
});

const view: View = {
  app: "source",
  pid: 1,
  window: 2,
  rect: [0, 0, 100, 60],
  imageSize: [100, 60],
  text: "1 button Preview",
  image: "old-picture",
  elements: { "1": [0, 0, 30, 20] },
  observation: "origin",
};

describe("task evidence boundaries", () => {

  it.each([false, true])("does not relabel an old result in a resumed task (continuation=%s)", (continuing) => {
    const a = beforeInput(view, "old");
    const b = beforeInput(view, "new");
    const input = { op: "click", index: "1" } as const;
    const receipt = { dispatch: "sent" } as const;
    const old = confirmed(1, input, view, 11, receipt, "old-id", ["old-down", "old-up"], a);
    const fresh = confirmed(2, input, view, 12, receipt, "new-id", undefined, b);
    expect(feedbackHistory([old], "new", a, continuing)).toEqual([]);
    expect(feedbackHistory([old], undefined, a, continuing)).toEqual([]);
    const history = feedbackHistory([old, fresh], "new", b, continuing);
    expect(history).toEqual(feedbackHistory([fresh], "new", b, continuing));
    expect(JSON.stringify(history)).not.toMatch(/old-down|old-up|old-id/);
  });
});

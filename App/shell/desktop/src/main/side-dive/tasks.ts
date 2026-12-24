import { z } from "zod";

const identifier = z.number().int().safe().positive();
export const taskStep = z
  .object({
    op: z.literal("task"),
    action: z.enum(["activate", "dismiss", "finish"]),
    taskID: identifier,
  })
  .strict();
export type TaskStep = z.infer<typeof taskStep>;
const taskCommand = z
  .object({
    type: z.enum(["computer.task.activate", "computer.task.dismiss", "computer.task.finish"]),
    task_id: identifier,
  })
  .strict();

export function parseTaskCommand(value: unknown): TaskStep {
  const { type, task_id } = taskCommand.parse(value);
  return taskStep.parse({ op: "task", action: type.slice("computer.task.".length), taskID: task_id });
}

type Task = {
  id: number;
  state: "active" | "queued" | "paused" | "done";
  acknowledged: boolean;
  // Old submissions keep their idempotency record, never their authority.
  owner: string;
  // A fresh request can refer to a paused task without reopening the old
  // submission. Its callbacks and completion belong only to its own ID.
  activeBy?: number;
  interrupted?: boolean;
};
export type TaskFeedback = { ok: boolean; taskID: number; feedback: string };

// A session owns its numbering and submission links. A task has no executable
// content, permission, input ledger, or callback that could restart an old run.
export class SessionTasks {
  private nextID = 1;
  private readonly submissions = new Map<string, number>();
  private readonly items = new Map<number, Task>();

  // Read-only forecast. Only submit() allocates an ID.
  get nextTaskID() { return this.nextID; }

  submit(submissionID: string, continuation?: number): number {
    if (!submissionID.trim()) throw Error("Expected a submission ID");
    const registered = this.submissions.get(submissionID);
    if (registered !== undefined) return registered;
    const prior = continuation != null ? this.items.get(continuation) : undefined;
    // Only the host can bind a fresh submission to the suspended task.
    // A model's task.activate command deliberately cannot do this.
    if (prior?.state === "paused" && !prior.activeBy && !this.hasActive()) {
      prior.owner = submissionID;
      prior.state = "active";
      prior.interrupted = prior.acknowledged = false;
      this.submissions.set(submissionID, prior.id);
      return prior.id;
    }
    if (!Number.isSafeInteger(this.nextID)) throw Error("No more task IDs are available");
    const id = this.nextID++;
    const state = this.hasActive() ? "queued" : "active";
    this.items.set(id, { id, state, acknowledged: false, owner: submissionID });
    this.submissions.set(submissionID, id);
    return id;
  }

  snapshot() {
    return Array.from(this.items.values(), (task) => ({
      id: task.id,
      state: this.interrupted(task) ? "paused" as const : task.state,
      hidden: false,
    }));
  }

  // While the user is composing, the current run still occupies its place.
  // A terminal pause, replacement, or dismissal cannot be undone this way.
  interrupt(submissionID: string) {
    const task = this.lookup(submissionID);
    if (task?.state === "active") task.interrupted = true;
  }

  resume(submissionID: string) {
    const task = this.lookup(submissionID);
    if (task?.state !== "active" || !task.interrupted) return false;
    task.interrupted = false;
    return true;
  }

  apply(step: TaskStep, submissionID: string): TaskFeedback {
    const { taskID, action } = taskStep.parse(step);
    const source = this.lookup(submissionID);
    const task = this.items.get(taskID);
    const result = (ok: boolean, feedback: string) => ({ ok, taskID, feedback });
    if (!source || source.interrupted || source.state === "paused" || (source !== task && source.state !== "active"))
      return result(false, "This submission is no longer active.");
    if (!task) return result(false, `Task ${taskID} is not open.`);
    if (task.activeBy != null && task.activeBy !== source.id)
      return result(false, `Task ${taskID} belongs to another active submission.`);
    if (action === "finish") {
      // Only the host can attest to the result. A task command cannot turn
      // a pending dispatch, an annotation or its own receipt into success.
      if (task.state === "done") return result(true, `Task ${taskID} already has a confirmed result.`);
      if (!task.acknowledged) return result(false, `Task ${taskID} still has an unacknowledged submission.`);
      return result(false, `Task ${taskID} has no confirmed result. Check the outcome before reporting it.`);
    }
    if (task.state === "done") return result(false, `Task ${taskID} is not open.`);
    if (action === "dismiss") {
      // Keep the ID reservation. Duplicate delivery of the submission must
      // never recreate a dismissed task or attach it to another request.
      this.items.delete(taskID);
      this.release(taskID);
      this.promote();
      return result(true, `Task ${taskID} dismissed.`);
    }
    if (task.state === "paused") task.activeBy = source.id;
    task.state = "active";
    task.acknowledged = true;
    return result(true, `Task ${taskID} active. No input was dispatched.`);
  }

  pause(submissionID: string) {
    this.stop(submissionID, "paused");
    return this.lookup(submissionID)?.state === "paused";
  }

  complete(submissionID: string) {
    this.stop(submissionID, "done");
  }

  // A task cancelled while the session stays open cannot be resumed.
  // Keep its ID reserved while the read-only journal still references it.
  cancelAll() {
    this.submissions.clear();
    this.items.clear();
  }

  clear() {
    this.cancelAll();
    this.nextID = 1;
  }

  private lookup(submissionID: string) {
    const id = this.submissions.get(submissionID);
    const task = id === undefined ? undefined : this.items.get(id);
    return task?.owner === submissionID && task.activeBy == null ? task : undefined;
  }

  private interrupted(task: Task) {
    return task.activeBy == null ? task.interrupted : this.items.get(task.activeBy)?.interrupted;
  }

  private release(id: number) {
    for (const task of this.items.values()) {
      if (task.activeBy !== id) continue;
      // The host attested only to the new request. Keep the older task
      // paused until a separate, explicit decision about that task.
      task.state = "paused";
      task.activeBy = undefined;
    }
  }

  private stop(submissionID: string, state: "paused" | "done") {
    const task = this.lookup(submissionID);
    if (!task || (task.state !== "active" && task.state !== "queued")) return;
    if (state === "done" && (task.interrupted || task.state === "queued")) return;
    task.state = state;
    task.interrupted = false;
    task.acknowledged = true;
    this.release(task.id);
    this.promote();
  }

  private hasActive() {
    for (const task of this.items.values()) if (task.state === "active") return true;
    return false;
  }

  // Promotion is bookkeeping only. The host still owns the current submission.
  private promote() {
    if (this.hasActive()) return;
    for (const task of this.items.values()) {
      if (task.state !== "queued") continue;
      task.state = "active";
      return;
    }
  }
}

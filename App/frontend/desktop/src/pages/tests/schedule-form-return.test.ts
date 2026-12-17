import { describe, expect, it } from "vitest";
import { emptyEnterpriseScheduleDraft } from "../enterprise-schedule-model.js";
import {
  SCHEDULE_FORM_RETURN_KEY,
  clearScheduleFormReturn,
  readScheduleFormReturn,
  rememberScheduleFormReturn,
  type ScheduleFormReturn
} from "../schedule-form-return.js";

describe("schedule form return", () => {
  it("round-trips the unsaved create or edit draft without touching other session keys", () => {
    const storage = new MemoryStorage();
    storage.setItem("memmy.currentRoute", "/scheduled-tasks");
    const snapshot: ScheduleFormReturn = {
      editingId: "job-1",
      draft: {
        ...emptyEnterpriseScheduleDraft({ instanceId: "sales", engineId: "openclaw" }),
        name: "晨会简报",
        prompt: "汇总昨天的销售",
        frequencyMode: "interval",
        frequency: "interval",
        intervalHours: 720,
        attachments: [{ reference: "file-1", name: "notes.txt", mime: "text/plain", bytes: 12 }],
        pushIm: false,
        pushChannel: null
      }
    };

    rememberScheduleFormReturn(snapshot, storage);

    expect(readScheduleFormReturn(storage)).toEqual(snapshot);
    expect(storage.getItem("memmy.currentRoute")).toBe("/scheduled-tasks");
    clearScheduleFormReturn(storage);
    expect(readScheduleFormReturn(storage)).toBeNull();
    expect(storage.getItem("memmy.currentRoute")).toBe("/scheduled-tasks");
  });

  it.each(["every", "cron", "at"] as const)("keeps unsaved %s rules when returning from IM settings", (kind) => {
    const storage = new MemoryStorage();
    const snapshot: ScheduleFormReturn = { editingId: "job-tool", draft: { ...emptyEnterpriseScheduleDraft(), frequencyMode: "custom", customFrequency: kind, frequency: kind,
      customExpression: '{"rule":{"kind":"every","everySeconds":37},"maxRuns":11,"timeZone":"America/New_York"}', maxRuns: 11, everySeconds: 37, cronExpression: "*/7 * * * *", at: "2026-10-30T01:02:03.456Z", timeZone: "America/New_York" } };
    rememberScheduleFormReturn(snapshot, storage);
    expect(readScheduleFormReturn(storage)).toEqual(snapshot);
  });

  it("retains the original edit version and never restores another account's draft", () => {
    const storage = new MemoryStorage();
    const snapshot = { owner: "a", editingId: "job", editingVersion: 7, draft: emptyEnterpriseScheduleDraft() };
    rememberScheduleFormReturn(snapshot, storage);
    expect(readScheduleFormReturn(storage, "a")).toEqual(snapshot);
    expect(readScheduleFormReturn(storage, "b")).toBeNull();
    expect(storage.getItem(SCHEDULE_FORM_RETURN_KEY)).toBeNull();
  });

  it("drops a corrupt snapshot so the schedule list can open", () => {
    const storage = new MemoryStorage();
    storage.setItem(SCHEDULE_FORM_RETURN_KEY, "{");
    expect(readScheduleFormReturn(storage)).toBeNull();
    expect(storage.getItem(SCHEDULE_FORM_RETURN_KEY)).toBeNull();

    storage.setItem(SCHEDULE_FORM_RETURN_KEY, JSON.stringify({ editingId: "", draft: { name: "x" } }));
    expect(readScheduleFormReturn(storage)).toBeNull();
    expect(storage.getItem(SCHEDULE_FORM_RETURN_KEY)).toBeNull();
  });

  it("ignores storage failures", () => {
    const storage = new MemoryStorage();
    storage.setItem = () => {
      throw new Error("quota");
    };
    expect(() => rememberScheduleFormReturn({
      editingId: null,
      draft: emptyEnterpriseScheduleDraft()
    }, storage)).not.toThrow();

    storage.getItem = () => {
      throw new Error("blocked");
    };
    expect(readScheduleFormReturn(storage)).toBeNull();
  });
});

class MemoryStorage implements Storage {
  readonly #values = new Map<string, string>();
  get length(): number { return this.#values.size; }
  clear(): void { this.#values.clear(); }
  getItem(key: string): string | null { return this.#values.get(key) ?? null; }
  key(index: number): string | null { return [...this.#values.keys()][index] ?? null; }
  removeItem(key: string): void { this.#values.delete(key); }
  setItem(key: string, value: string): void { this.#values.set(key, value); }
}

/**
 * Pure helpers for the board's text: the task summary has to recognise the notification turns an Agent
 * writes into a session.
 */
import { describe, expect, it } from "vitest";
import { readableSummary } from "../collab-board-text.js";

describe("readableSummary", () => {
  it("keeps a normal question as it is", () => {
    expect(readableSummary("日志里还有 Codex login 的记录，怎么清掉")).toBe("日志里还有 Codex login 的记录，怎么清掉");
    expect(readableSummary("  云端还没升级  ")).toBe("云端还没升级");
  });

  it("drops the notification turns Cursor and Codex append to a session", () => {
    // Old records have the cloud storing the last turn as the summary, so the desktop no longer shows those
    // tags to members.
    expect(readableSummary("<timestamp>Friday, Oct 30, 2026, 12:08 PM (UTC+8)</timestamp> <task>finished</task>")).toBe("");
    expect(readableSummary("  <system_notification>任务已完成</system_notification>")).toBe("");
    expect(readableSummary("<TASK>finished</TASK>")).toBe("");
  });

  it("returns an empty string for an empty summary", () => {
    expect(readableSummary("")).toBe("");
    expect(readableSummary("   ")).toBe("");
  });
});

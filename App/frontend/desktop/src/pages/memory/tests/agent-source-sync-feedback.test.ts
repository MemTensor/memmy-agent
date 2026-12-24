import { expect, it } from "vitest";
import { formatMessage, messageCatalogs, type ResolvedLanguage } from "../../../i18n/messages.js";
import type { AgentSourceScanErrorTranslator } from "../../agent-source-scan-error.js";
import type { ScanResult } from "@memmy/local-api-contracts";
import { appActions } from "../../../state/app-actions.js";
import { appReducer, createInitialAppState } from "../../../state/app-reducer.js";
import { updateSkillIssues } from "../../../state/skill-sync-issues.js";
import { describeSkillWarning, describeSync, describeSyncResult } from "../../agent-source-sync-feedback.js";

const translator =
  (lang: ResolvedLanguage): AgentSourceScanErrorTranslator =>
  (key, values) =>
    formatMessage(messageCatalogs[lang][key], values);
const zh = translator("zh-CN");
const en = translator("en-US");
const progress = { jobId: "a", sourceId: "codex", current: 5727, total: 5727 };
const skills = {
  checked: 420,
  imported: 390,
  created: 390,
  updated: 0,
  unchanged: 0,
  skipped: 0,
  format: 30,
  restricted: 0,
  unknown: 0,
  failed: 0
};
const source = {
  sourceId: "codex",
  emittedMessages: 5727,
  discoveredConversations: 156,
  skipped: 0,
  skills,
  errors: [],
  errorCount: 30,
  conversationErrorCount: 0
};

it("changes counts and percentages with the real stage and the active source", () => {
  const stage = (phase: Parameters<typeof describeSync>[0] & object) => describeSync(phase, [], zh);
  expect(stage({ ...progress, phase: "scan", current: 156 })).toMatchObject({
    step: 1,
    percent: null,
    body: "Codex · 已发现 156 个对话"
  });
  expect(stage({ ...progress, phase: "add" })).toMatchObject({
    step: 2,
    percent: 100,
    body: "Codex · 已处理 5,727/5,727 条消息"
  });
  expect(stage({ ...progress, phase: "saving_messages" })).toMatchObject({
    percent: 100,
    title: "正在保存对话处理任务（第 2/4 步）"
  });
  expect(stage({ ...progress, phase: "finding_skills", current: 126 })).toMatchObject({
    percent: null,
    body: "Codex · 已发现 126 个技能"
  });
  expect(stage({ ...progress, phase: "skills", current: 0, total: 0 }).body).not.toContain("0/0");
  expect(describeSync({ ...progress, phase: "skills", current: 328, total: 420 }, [], en)).toMatchObject({
    step: 3,
    title: "Syncing skills (step 3 of 4)",
    body: "Codex · Processed 328 of 420 skills",
    percent: 78
  });
  expect(stage({ ...progress, phase: "finalizing", sourceId: "all" })).toMatchObject({
    percent: null,
    step: 4,
    body: "全部 Agent · 正在保存同步结果"
  });
});

it("adds the delay message only to active progress and keeps the original percentage", () => {
  const active = { ...progress, phase: "skills" as const, current: 328, total: 420 };
  expect(describeSync(active, sources, en, false, true)).toMatchObject({
    percent: 78, body: "Codex · Processed 328 of 420 skills · Still processing in the background"
  });
  expect(describeSync({ ...active, phase: "finding_skills", current: 0, total: 0 }, sources, zh, false, true))
    .toMatchObject({ percent: null, body: "Codex · 正在检查技能目录 · 后台持续处理中" });
  expect(describeSync({ ...active, phase: "stopped" }, sources, zh, false, true).body).not.toContain("后台");
  expect(describeSync(active, sources, zh, true, true).body).not.toContain("后台");
  expect(describeSync(null, sources, zh, false, true).body).not.toContain("后台");
});

const sources = [
  { sourceId: "codex", displayName: "Codex" },
  { sourceId: "cursor", displayName: "Cursor" },
  { sourceId: "workbuddy", displayName: "WorkBuddy" },
  { sourceId: "deepseek_harness", displayName: "DeepSeek Harness" }
];
const outcome = (sourceId: string, issues: Partial<NonNullable<ScanResult["skills"]>> = {}): ScanResult => ({
  ...source, sourceId, emittedMessages: 0, errorCount: 0,
  skills: { ...skills, format: 0, ...issues }
});
const read = { failed: 2, reason: "read" as const };
const busy = { failed: 3, reason: "busy" as const };
const completion = (sequence: number, results: ScanResult[]) => ({
  jobId: "job-" + sequence, sourceId: "all", succeeded: false, version: { generation: 1, sequence }, results
});

it.each(["A", "B", "C", "AB", "AC", "BC", "ABC"])("combines %s into one bilingual warning without losing raw counts", types => {
  const failures = { read: types.includes("B") ? 2 : 0, write: types.includes("C") ? 3 : 0 };
  const raw = outcome("codex", { format: types.includes("A") ? 4 : 0, failures, failed: failures.read + failures.write });
  const scan = completion(1, [raw, raw]);
  const issues = updateSkillIssues([], scan);
  expect(issues).toHaveLength(1);
  expect(issues[0]?.skills).toEqual(raw.skills);
  const texts = [describeSkillWarning(issues, sources, zh, scan), describeSkillWarning(issues, sources, en, scan)];
  expect(texts).toEqual(types.includes("C") ? [
    "对话已同步。Codex 的技能同步未完成，请稍后重试。",
    "Conversations synced. Skill sync didn’t finish for Codex — please try again later."
  ] : types.includes("A") ? [
    "对话已同步。Codex 的部分技能文件存在异常，未能同步。",
    "Conversations synced. Some skill files for Codex contain errors and couldn’t be synced."
  ] : [
    "对话已同步。Codex 的部分技能文件访问异常，未能同步。",
    "Conversations synced. Some skill files for Codex couldn’t be accessed and weren’t synced."
  ]);
});

it("orders operational failures first, retains all sources and recomputes the banner after each valid result", () => {
  let state = createInitialAppState();
  const finish = (sequence: number, results: ScanResult[]) => {
    state = appReducer(state, appActions.agentSourceScanCompleted(completion(sequence, results)));
    return describeSkillWarning(state.agentSources.skillIssues, sources, zh, state.agentSources.scanFeedback);
  };
  const mixed = [source, outcome("cursor", read), outcome("workbuddy", busy), outcome("deepseek_harness", { failed: 1, failures: { history: 1 } })];
  expect(finish(1, mixed.reverse())).toBe("对话已同步。WorkBuddy、DeepSeek Harness 等 4 个 Agent 的技能同步未完成，请稍后重试。");
  expect(describeSkillWarning(state.agentSources.skillIssues, sources, en, state.agentSources.scanFeedback)).toBe(
    "Conversations synced. Skill sync didn’t finish for 4 agents, including WorkBuddy and DeepSeek Harness — please try again later."
  );
  expect(finish(2, [outcome("workbuddy")])).toBe("DeepSeek Harness、Codex 等 3 个 Agent 的技能同步未完成，请稍后重试。");
  expect(finish(3, [outcome("deepseek_harness")])).toBe("Codex 和 Cursor 的部分技能文件存在异常，未能同步。");
  expect(finish(4, [outcome("codex", { restricted: 4 })])).toBe("Cursor 的部分技能文件访问异常，未能同步。");
  expect(finish(5, [outcome("cursor")])).toBeNull();
});

it("keeps the file issue when only the write problem is resolved and ignores incomplete, cancelled and late results", () => {
  let state = createInitialAppState();
  const finish = (sequence: number, results: ScanResult[]) => appActions.agentSourceScanCompleted(completion(sequence, results));
  state = appReducer(state, finish(1, [outcome("codex", { unknown: 4, ...busy })]));
  state = appReducer(state, appActions.agentSourceScanStarted("codex"));
  state = appReducer(state, appActions.agentSourceScanProgressReceived({ ...progress, jobId: "job-2", phase: "skills", version: { generation: 1, sequence: 2 } }));
  expect(state.agentSources.scanFeedback).toBeNull();
  state = appReducer(state, finish(3, [{ ...source, skills: undefined }]));
  state = appReducer(state, appActions.agentSourceScanCompleted({ ...completion(4, [outcome("codex")]), status: "cancelled" }));
  expect(state.agentSources.skillIssues[0]?.skills).toMatchObject({ unknown: 4, failed: 3 });
  state = appReducer(state, finish(5, [outcome("codex", { unknown: 1 })]));
  state = appReducer(state, finish(1, [outcome("codex")]));
  expect(state.agentSources.skillIssues[0]?.skills).toMatchObject({ unknown: 1, failed: 0 });
  expect(describeSkillWarning(state.agentSources.skillIssues, sources, zh, state.agentSources.scanFeedback)).toContain("文件存在异常");
});

it("dismisses all affected sources until a fresh failure and respects explicit removal and confirmed data clears", () => {
  const first = completion(1, [source, outcome("cursor", read), outcome("workbuddy", busy)]);
  let state = appReducer(createInitialAppState(), appActions.agentSourceScanCompleted(first));
  state = appReducer(state, { type: "agentSources/skillIssuesDismissed" });
  state = appReducer(state, appActions.agentSourceScanCompleted({ ...first, version: { generation: 1, sequence: 2 } }));
  state = appReducer(state, appActions.agentSourceScanCompletionExpired(first.jobId));
  state = appReducer(state, appActions.agentSourcesLoaded([], { generation: 0, revision: 0 }));
  state = appReducer(state, appActions.agentSourceScanCompleted(completion(3, [outcome("deepseek_harness")])));
  expect(describeSkillWarning(state.agentSources.skillIssues, sources, zh, state.agentSources.scanFeedback)).toBeNull();
  expect(state.agentSources.skillIssues).toHaveLength(3);
  state = appReducer(state, appActions.agentSourceScanCompleted(completion(4, [outcome("cursor", { failed: 1, reason: "catalog" })])));
  expect(describeSkillWarning(state.agentSources.skillIssues, sources, zh, state.agentSources.scanFeedback)).toBe("对话已同步。Cursor 的技能同步未完成，请稍后重试。");
  state = appReducer(state, { type: "agentSources/sourceRemoved", sourceId: "cursor" });
  expect(state.agentSources.skillIssues.map(issue => issue.sourceId)).toEqual(["codex", "workbuddy"]);
  for (const succeeded of [false, true]) {
    state = appReducer(state, appActions.agentSourceClearStarted(state.agentSources.scanStamp!.version!));
    state = appReducer(state, appActions.agentSourceClearFinished(succeeded));
    state = appReducer(state, appActions.agentSourceScanStateSynchronized(state.agentSources.scanStateSyncGeneration,
      { active: false, progress: null, version: { generation: 1, sequence: succeeded ? 6 : 5 }, status: "idle" }, []));
    expect(state.agentSources.skillIssues).toHaveLength(succeeded ? 0 : 2);
  }
});

it("keeps conversation failures out of the sync result banner and ignores policy restrictions", () => {
  const scan = completion(1, [outcome("codex", { restricted: 5 })]);
  expect(updateSkillIssues([], scan)).toEqual([]);
  expect(describeSyncResult(scan, sources, en)).toBeNull();
  expect(describeSyncResult({ ...scan, succeeded: true }, sources, en)?.tone).toBe("success");
  const mixed = completion(2, [{ ...source, conversationErrorCount: 2 }]);
  expect(describeSyncResult(mixed, sources, zh)).toBeNull();
  expect(describeSkillWarning(updateSkillIssues([], mixed), sources, zh, mixed)).toBeNull();
});

it("filters conversation failures before ranking and counting visible skill issues in both languages", () => {
  const mixed = completion(1, [
    { ...outcome("codex", busy), emittedMessages: 8, conversationErrorCount: 1 },
    outcome("cursor", read), outcome("workbuddy", { format: 1 }), outcome("deepseek_harness", read)
  ]);
  const issues = updateSkillIssues([], mixed);
  expect(describeSkillWarning(issues, sources, zh, mixed)).toBe("Cursor、WorkBuddy 等 3 个 Agent 的部分技能文件存在异常，未能同步。");
  expect(describeSkillWarning(issues, sources, en, mixed)).toBe(
    "Some skill files for 3 agents, including Cursor and WorkBuddy, contain errors and couldn’t be synced."
  );
  expect(issues).toHaveLength(4);
});

it("does not claim conversation success for pending, cancelled or historical feedback", () => {
  const scan = completion(1, [outcome("cursor", read)]);
  const issues = updateSkillIssues([], scan);
  const text = "Some skill files for Cursor couldn’t be accessed and weren’t synced.";
  for (const feedback of [null, { ...scan, status: "cancelled" as const }, completion(2, [outcome("codex")])]) {
    expect(describeSkillWarning(issues, sources, en, feedback)).toBe(text);
  }
  expect(describeSkillWarning(issues, sources, en, scan)).toBe("Conversations synced. " + text);
});

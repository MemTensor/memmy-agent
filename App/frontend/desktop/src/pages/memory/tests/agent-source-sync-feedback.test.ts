import { expect, it } from "vitest";
import { formatMessage, messageCatalogs, type ResolvedLanguage } from "../../../i18n/messages.js";
import type { AgentSourceScanErrorTranslator } from "../../agent-source-scan-error.js";
import { canRetrySource, describeSync, describeSyncResult } from "../../agent-source-sync-feedback.js";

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

it("keeps invalid files, explicit policy restrictions and unknown permissions distinct", () => {
  const completion = { sourceId: "codex", jobId: "one", succeeded: false, results: [source] };
  expect(describeSyncResult(completion, [], zh).lines).toEqual([
    "Codex 同步完成，部分技能格式异常，无法导入。",
    "已处理 5,727 条消息。420 个技能中，390 个已同步，30 个格式异常。"
  ]);
  expect(describeSyncResult(completion, [], en).lines[1]).toContain("390 of 420 skills synced");
  const restricted = { ...source, skills: { ...skills, format: 0, unknown: 10, restricted: 20 } };
  expect(canRetrySource(restricted)).toBe(false);
  const result = describeSyncResult({ ...completion, results: [restricted] }, [], zh);
  expect(result.lines.join("")).not.toContain("格式");
  expect(result.lines).toHaveLength(2);
});

it("uses full counts after truncation and never reports a global error as success", () => {
  const first = { ...source, errorCount: 0, skills: { ...skills, format: 0 } };
  const failed = {
    ...first,
    sourceId: "deepseek_harness",
    emittedMessages: 0,
    errorCount: 12,
    skills: { ...first.skills, failed: 12, reason: "busy" as const }
  };
  const scan = { jobId: "job", sourceId: "all", succeeded: false, results: [first, failed] };
  expect(describeSyncResult(scan, [], zh).lines.join("")).toBe(
    "数据库繁忙，DeepSeek Harness 的 12 个技能未能保存。其他 1 个 Agent 已同步完成。"
  );
  expect(describeSyncResult({ ...scan, results: [first] }, [], en).tone).toBe("warning");
  expect(describeSyncResult({ ...scan, results: [first], succeeded: true }, [], en).tone).toBe("success");
});

it("keeps multiple failure reasons for one source separate", () => {
  const mixed = { ...source, skills: { ...skills, format: 0, failed: 5, failures: { read: 2, busy: 3 } } };
  const feedback = describeSyncResult(
    { jobId: "mixed", sourceId: "codex", succeeded: false, results: [mixed] },
    [],
    zh
  );
  expect(feedback.lines).toEqual(["Codex 有 2 处技能文件或目录无法读取。", "数据库繁忙，Codex 的 3 个技能未能保存。"]);
});

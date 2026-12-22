import { expect, it } from "vitest";
import {
  changedBy,
  cleanTitle,
  completeDisplay,
  displayInput,
  extractedDisplay,
  inspectDisplay,
  needsDisplayRefresh
} from "../../src/algorithm/skill-presentation.js";
import { localizeGuide } from "../../src/algorithm/skill-display.js";

it("accepts independent titles only and reads optional bilingual frontmatter without replacing identity", () => {
  for (const title of [
    "Overview",
    "use-a-long-internal-machine-identifier",
    "An unfinished title…",
    "Instructions",
    "1. Copy the document",
    "a".repeat(49)
  ])
    expect(cleanTitle(title, "en-US")).toBe("");
  expect(cleanTitle("**批量登记缺陷** — 周报", "zh-CN")).toBe("批量登记缺陷");
  const data = displayInput(
    [
      "---",
      "name: save-report",
      "displayTitle:",
      "  zh-CN: 保存工作报告",
      "  en-US: Save Work Reports",
      "displayDescription:",
      "  zh-CN: 保存整理后的工作报告。",
      "  en-US: Save a completed work report.",
      "---",
      "# Overview",
      "Details."
    ].join("\n")
  );
  expect(data.name).toBe("save-report");
  expect(completeDisplay(data.native)).toBe(true);
  expect(extractedDisplay(data).displayTitle["zh-CN"]).toBe("保存工作报告");
  expect(displayInput("## Instructions\n\nFirst useful paragraph.\n\nOther.").description).toBe(
    "First useful paragraph."
  );
  expect(displayInput("---\nname: teapot\ndisable-model-invocation: true\n---\n# Short title\nNotes").hash).toBe(
    displayInput("---\nname: teapot\n---\n# Short title\nNotes").hash
  );
});
it("ignores cosmetic, path and parameter changes while counting cumulative edits against one baseline", () => {
  const before = displayInput("# Export\n\nSave /tmp/a.csv with --rows 44.").baseline;
  const after = displayInput("# Export\n\n**Save** /var/new/new.csv with --rows 7!").baseline;
  expect(needsDisplayRefresh(before, after)).toBe(false);
  expect(needsDisplayRefresh(before, { ...after, title: "Delete documents" })).toBe(true);
  for (const n of [100, 500, 50000]) {
    const k = Math.max(20, Math.ceil(n * 0.15)),
      base = { ...before, body: "字".repeat(n) };
    for (const count of [1, k - 1, k])
      expect(needsDisplayRefresh(base, { ...base, body: "改".repeat(count) + "字".repeat(n - count) })).toBe(
        count >= k
      );
  }
  expect(localizeGuide("**When to use**\n保留 ./cmd --help\n**Procedure**", "zh")).toContain(
    "**适用场景**\n保留 ./cmd --help\n**操作步骤**"
  );
});
it("matches exact Unicode Levenshtein thresholds on 10,000 reproducible cases", () => {
  let seed = 1729;
  function random(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  }
  const sample = () => Array.from({ length: random(22) }, () => ["中", "A", "😀", "文"][random(4)]!);
  for (let i = 0; i < 10000; i++) {
    const a = sample(),
      b = sample(),
      k = 1 + random(15);
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (const [r, x] of a.entries()) {
      const row = [r + 1];
      for (const [j, y] of b.entries()) row.push(Math.min(row[j]! + 1, prev[j + 1]! + 1, prev[j]! + Number(x !== y)));
      prev = row;
    }
    if (changedBy(a.join(""), b.join(""), k) !== prev[b.length]! >= k)
      throw new Error(JSON.stringify({ a, b, k, prev }));
  }
});

it("uses external prose as input only, without publishing a trigger or placeholder", () => {
  for (const bad of [
    "Use this skill when creating reports.",
    "常见查询包括写报告。",
    "用户可能会问：如何做？",
    "当用户编写报告时触发。",
    "整理 <response-annotations> 标签。",
    "1. Copy. 2. Paste.",
    "暂无描述",
    "No description",
    "Draft a report…"
  ]) {
    const data = displayInput("---\nname: reports\ndescription: '" + bad + "'\n---\n# Report");
    expect(data.description).toBe(bad);
    expect(extractedDisplay(data).displayDescription).toEqual({});
  }
  const purpose = "检查定时任务的触发条件并定位漏执行原因。";
  const data = displayInput(
    "---\nname: reports\ndescription: Use this skill when running tasks.\n---\n# Report\n\n" + purpose
  );
  expect(extractedDisplay(data).displayDescription).toEqual({});
  expect(extractedDisplay(displayInput("# Overview")).displayDescription).toEqual({});
});

it("distinguishes reasons without logging a rejected value or erasing its good title", () => {
  const result = inspectDisplay({
    displayTitle: { "zh-CN": "技能接入中", "en-US": "Draft Reports" },
    displayDescription: { "zh-CN": 45, "en-US": "Draft Reports" }
  });
  expect(result.copy).toEqual({ displayTitle: { "en-US": "Draft Reports" }, displayDescription: {} });
  expect(result.issues.map((x) => x.reason)).toEqual(["placeholder", "type", "same_as_title"]);
  const bad = inspectDisplay({
    displayTitle: { "en-US": "标题" },
    displayDescription: { "zh-CN": " ", "en-US": "A".repeat(601) }
  });
  expect(bad.issues.map((x) => x.reason)).toEqual(["missing", "empty", "language", "length"]);
  expect(JSON.stringify(result.issues)).not.toContain("Draft Reports");
});

it.each(["title", "description", "triggerContext"] as const)("compares cumulative edits at the %s threshold", (field) => {
  for (const size of [3, 11, 50]) {
    const before = { title: "", description: "", triggerContext: "", body: "", [field]: "字".repeat(size) };
    const minimum = Math.max(2, Math.ceil(size * 0.3));
    const edit = (n: number) => ({ ...before, [field]: "改".repeat(n) + "字".repeat(size - n) });
    expect(needsDisplayRefresh(before, edit(minimum - 1))).toBe(false);
    expect(needsDisplayRefresh(edit(minimum - 1), edit(minimum))).toBe(false);
    expect(needsDisplayRefresh(before, edit(minimum))).toBe(true);
  }
});

import { describe, expect, it } from "vitest";
import { datePlan, dateSignal } from "../src/service/retrieval/side-dive-date.js";
import { attachmentName } from "../src/service/retrieval/side-dive-passages.js";
import { makeField } from "../src/service/retrieval/side-dive-fields.js";

const now = new Date(2026, 11, 27, 0, 1);
const day = { year: 2026, month: 12, day: 24 };
const name = "1224-青岚交付方案.txt";
const header = "# Files mentioned by the user: ## " + name + ": /Users/sample/1201/" + name;
const doc = (text: string, created = new Date(2026, 11, 27)) =>
  ({ fields: makeField("userText", text), createdAt: created.toISOString() });

describe("SideDive calendar hints", () => {
  it.each(["本周四", "这周四", "周四", "星期四", "2026-12-24", "2026/12/24", "2026年12月24日",
    "12 月 24 日", "12月24号", "12.24", "20261224", "261224", "1224", "周四 2026-12-24"])(
    "unifies %s without changing the question", token => {
      const plan = datePlan("青岚交接 " + token, now)!;
      expect(plan).toMatchObject({ subject: "青岚交接", target: day, conflict: false });
      expect(plan.keywords).toEqual(expect.arrayContaining(["1224", "261224", "20261224", "12月24日"]));
      expect(dateSignal(plan, doc(header + " ## My request: 青岚交接。"))).toMatchObject({ source: "attachment" });
    });

  it("separates local calendar arithmetic, past weekdays, year rollover and month precision", () => {
    const friday = new Date(2027, 0, 1, 0, 5);
    expect(datePlan("昨天 交接", friday)?.target).toEqual({ year: 2026, month: 12, day: 31 });
    expect(datePlan("上周五 交接", friday)?.target).toEqual({ year: 2026, month: 12, day: 25 });
    expect(datePlan("周日 交接", friday)?.target).toEqual({ year: 2026, month: 12, day: 27 });
    expect(datePlan("本周日 交接", friday)?.target).toEqual({ year: 2027, month: 1, day: 3 });
    expect(datePlan("12月24号 交接", friday)?.target).toEqual(day);
    expect(datePlan("2月29日 交接", friday)?.target).toEqual({ year: 2024, month: 2, day: 29 });
    const month = datePlan("上个月（2026-12） 交接", friday)!;
    expect(month.target).toEqual({ year: 2026, month: 12 });
    expect(dateSignal(month, doc("2026-12-01 交接")).source).toBe("body");
    expect(dateSignal(month, doc("2025-12-01 交接")).source).toBe("none");
  });

  it("keeps the local relative day if the model's explicit conversion is wrong", () => {
    expect(datePlan("青岚 交付编号 2026-12-24", now)?.target).toEqual(day);
    expect(datePlan("昨天 2026-12-25 交接", now)).toMatchObject({ subject: "交接", conflict: true,
      target: { year: 2026, month: 12, day: 26 } });
    expect(datePlan("上周五（2026-12-18，2026-12）交接", now)).toMatchObject({ conflict: false, target: { day: 18 } });
  });

  it.each(["最近", "前段时间", "昨天和今天", "下周四", "2026-02-29", "12月32日",
    "12月24日和12月25日", "代号 1224", "订单号 A1224", "花了 1224 元", "费用 12.24", "v1.12.24"])(
    "does not invent a day for %s", query => expect(datePlan(query, now)).toBeUndefined());

  it("ranks date evidence without letting creation time, directory names or amounts override an event", () => {
    const plan = datePlan("青岚 2026-12-24", now)!;
    const target = new Date(2026, 11, 24, 23, 50);
    const dated = dateSignal(plan, doc("青岚 2026年12月24日开会，12月28日截止。"));
    const created = dateSignal(plan, doc("青岚交接记录", target));
    expect(dated).toMatchObject({ source: "body", conflict: true, exclude: false });
    expect(created.source).toBe("created");
    expect(dated.weight).toBeGreaterThan(created.weight);
    expect(dateSignal(plan, doc("2025/12/24开会", target)).weight).toBeLessThan(0);
    expect(dateSignal(plan, doc("花了 1224 元。")).weight).toBe(0);
    expect(dateSignal(plan, doc(header.replaceAll(name, "材料.txt").replace("1201", "1224") + " ## My request: 青岚")).source).toBe("none");
    expect(dateSignal(datePlan("青岚 周四", now)!, doc("12月24日开会")).weight)
      .toBeLessThan(dateSignal(plan, doc("12月24日开会")).weight);
    expect(dateSignal(datePlan("昨天 交接", now)!, doc("12月24日开会，12月28日截止")).exclude).toBe(false);
  });

  it("never interprets a directory or multiple Codex attachments as one file name", () => {
    expect(attachmentName(header + " ## My request: 青岚")).toBe(name);
    expect(attachmentName(header + " ## 另一份.txt: /tmp/另一份.txt ## My request: 青岚")).toBeUndefined();
    expect(attachmentName(header.replace(name, "a/b.txt") + " ## My request: 青岚")).toBeUndefined();
    expect(attachmentName(header.replace("/Users/sample/1201/", "C:\\Documents\\") + " ## My request: 青岚")).toBe(name);
    expect(attachmentName("青岚 /Users/example/file.txt")).toBeUndefined();
  });
});

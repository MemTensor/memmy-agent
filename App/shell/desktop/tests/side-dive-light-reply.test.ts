// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplyView, readingTime } from "../src/preload/side-dive-reply.js";
import { type ReplyZone } from "../src/main/side-dive/reply-placement.js";

describe("continuous light reply", () => {
  let host: HTMLDivElement;
  let reply: ReplyView;
  const dismiss = vi.fn(), expanded = vi.fn();
  const area = { x: 0, y: 25, width: 1200, height: 705 };
  const show = (text: string, id: number, anchor?: ReplyZone["anchor"], stream = 1) =>
    reply.show({ text, id, stream, en: false, pending: true, zone: { area, anchor } }, dismiss);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(performance.now()), 10));
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    host = document.createElement("div");
    document.body.append(host);
    reply = new ReplyView(host, expanded);
    vi.spyOn(host, "getBoundingClientRect").mockImplementation(() => {
      const text = reply.message.textContent ?? "";
      return new DOMRect(0, 0, text.length > 8 ? 354 : 136, 40 + 24 * Math.min(10, text.split("\n").length));
    });
  });
  afterEach(() => {
    reply.clear();
    host.remove();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it("renders the first three immediately, expands in under one second and then starts reading time", () => {
    const text = "这是一条持续展开的回答。\n".repeat(8);
    show(text, 1);
    expect(reply.message.textContent).toBe("这是一");
    expect(host.classList.contains("reply-light")).toBe(true);
    vi.advanceTimersByTime(400);
    expect(reply.message.textContent!.length).toBeGreaterThan(3);
    expect(expanded).not.toHaveBeenCalled();
    vi.advanceTimersByTime(420);
    expect(expanded).toHaveBeenCalledWith(1);
    expect(reply.message.textContent).toBe(text);
    reply.hit(10, 10);
    vi.advanceTimersByTime(readingTime(text) - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledWith(true);
  });
  it("premeasures a short, long, short sequence once per update with no rebound, even across streams", () => {
    show("短", 1, { x: 1150, y: 720 });
    expect(reply.footprint).toMatchObject({ x: 1052, y: 654 });
    show("一条长回答\n第二条回答\n第三条回答", 2, { x: 46, y: 174 }, 2);
    const locked = { x: 834, y: 606 };
    expect(reply.footprint).toMatchObject(locked);
    vi.advanceTimersByTime(1000);
    expect(host.getBoundingClientRect).toHaveBeenCalledTimes(2);
    expect(host.style.left).toBe("834px");
    show("短", 3, { x: 10, y: 12 }, 3);
    expect(reply.footprint).toMatchObject(locked);
    reply.suspend();
    vi.advanceTimersByTime(8000);
    expect(dismiss).not.toHaveBeenCalled();
    show("短", 3, { x: 10, y: 12 }, 3);
    expect(reply.footprint).toMatchObject(locked);
    reply.clear();
    show("下一张", 4, { x: 46, y: 174 });
    expect(reply.footprint).toMatchObject({ x: 46, y: 174 });
  });
  it("preempts obsolete progress, keeps independent facts and never replays superseded animation frames", () => {
    let text = "";
    for (let i = 1; i <= 8; i++) {
      text += (text ? "\n" : "") + "独立事实第" + i + "条的补充说明";
      show(text, i);
      expect(reply.message.textContent).toMatch(/独立事$/);
      vi.advanceTimersByTime(65);
    }
    show(text + "\n正在寻找下一项", 9);
    show(text + "\n最终确认的答案", 10);
    expect(reply.message.textContent).toBe(text + "\n最终确");
    vi.advanceTimersByTime(900);
    expect(reply.message.textContent).toBe(text + "\n最终确认的答案");
    expect(expanded.mock.calls).toEqual([[10]]);
    expect(dismiss).not.toHaveBeenCalled();
  });
  it("does not replay an identical progress message promoted to a formal answer", () => {
    const text = "收到后不应从头重播的完整答复";
    show(text, 1);
    vi.advanceTimersByTime(1000);
    reply.show({ text, id: 2, stream: 1, zone: { area }, en: false }, dismiss);
    expect(reply.message.textContent).toBe(text);
    expect(expanded.mock.calls).toEqual([[1], [2]]);
  });
  it("can suspend during expansion and close before the next frame", () => {
    const text = "abc😀".repeat(70);
    show(text, 1);
    vi.advanceTimersByTime(140);
    const first = reply.message.textContent!;
    reply.suspend();
    vi.advanceTimersByTime(10000);
    expect(reply.message.textContent).toBe(first);
    expect(reply.updateVisible(1)).toBe(false);
    show(text, 1);
    vi.advanceTimersByTime(1000);
    expect(reply.message.textContent).toBe(text);
    show("明天会议的第一次演示", 2);
    host.querySelector<HTMLButtonElement>(".reply-close")!.click();
    reply.clear();
    vi.advanceTimersByTime(10000);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(expanded.mock.calls).toEqual([[1]]);
    expect(reply.message.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not clip very long messages and respects reduced motion", () => {
    const text = "过长的内容".repeat(1000);
    show(text, 1);
    expect(reply.message.textContent).toBe(text);
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    show("这是一条完整消息", 2);
    expect(reply.message.textContent).toBe("这是一条完整消息");
    expect(expanded.mock.calls).toEqual([[1], [2]]);
  });
});

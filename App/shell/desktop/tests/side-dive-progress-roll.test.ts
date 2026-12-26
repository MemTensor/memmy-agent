// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplyView } from "../src/preload/side-dive-reply.js";

describe("two-line memory progress", () => {
  let host: HTMLDivElement;
  let reply: ReplyView;
  const dismiss = vi.fn(), painted = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) =>
      setTimeout(() => frame(performance.now()), 10));
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    host = document.createElement("div");
    document.body.append(host);
    reply = new ReplyView(host, painted);
    reply.message.style.lineHeight = "30px";
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function(this: HTMLElement) {
      return (this.textContent ?? "").split("\n").length * 30;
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
  const show = (text: string, id: number) => reply.show({ text, id, en: false, voiceTurn: 4, pending: true, rolling: true }, dismiss);
  it("reports a queued addition only after it scrolls into view", () => {
    const range = document.createRange();
    const start = vi.spyOn(range, "setStart");
    vi.spyOn(document, "createRange").mockReturnValue(range);
    vi.spyOn(reply.message, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 286, 60));
    const bounds = vi.spyOn(range, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 62, 20, 24));
    show("甲\n乙", 1);
    show("甲\n乙\n丙", 2);
    expect(reply.updateVisible(1)).toBe(false);
    expect(reply.updateVisible(2)).toBe(false);
    expect(start).toHaveBeenCalledWith(expect.anything(), 4);
    vi.advanceTimersByTime(2450);
    bounds.mockReturnValue(new DOMRect(0, 32, 20, 24));
    expect(reply.updateVisible(2)).toBe(true);
    reply.suspend();
    expect(reply.updateVisible(2)).toBe(false);
  });
  it("expands down, fades only while moving, advances under hover and stops on the final two lines", () => {
    show("甲", 1);
    const el = reply.message;
    expect(el.style.height).toBe("30px");
    show("甲\n乙", 2);
    vi.advanceTimersByTime(120);
    expect(el.style.height).toBe("45px");
    vi.advanceTimersByTime(120);
    expect(el.style.height).toBe("60px");
    show("甲\n乙\n丙", 3);
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 420, 113));
    reply.hit(10, 10);
    const content = el.firstElementChild as HTMLElement;
    vi.advanceTimersByTime(2000);
    expect(el.style.maskImage).toBe("none");
    expect(content.style.transform).toBe("translateY(0px)");
    vi.advanceTimersByTime(200);
    expect(el.style.maskImage).toContain("10px");
    expect(content.style.transform).toBe("translateY(-15px)");
    show("甲\n乙\n丙\n丁", 4);
    vi.advanceTimersByTime(200);
    expect(el.style.maskImage).toBe("none");
    expect(content.style.transform).toBe("translateY(-30px)");
    vi.advanceTimersByTime(2400);
    expect(content.style.transform).toBe("translateY(-60px)");
    expect(painted).toHaveBeenLastCalledWith(4, 2, 4);
    vi.advanceTimersByTime(10000);
    expect(el.style.maskImage).toBe("none");
    expect(dismiss).toHaveBeenCalledWith(true);
  });
  it("keeps the visible lines and hands off to a formal answer on the next shift", () => {
    reply.show({ id: 1, en: false, rolling: true, stream: 1, text: "甲\n乙\n过期" }, dismiss);
    vi.advanceTimersByTime(149);
    reply.show({ id: 2, en: false, rolling: true, stream: 2, text: "答案" }, dismiss);
    expect(reply.message.textContent).toBe("甲\n乙\n答案");
    vi.advanceTimersByTime(2251);
    expect(painted).toHaveBeenLastCalledWith(2, 1, 3);
    reply.suspend();
    vi.advanceTimersByTime(9000);
    expect(dismiss).not.toHaveBeenCalled();
    reply.show({ id: 2, en: false, rolling: true, stream: 2, text: "答案" }, dismiss);
    vi.advanceTimersByTime(4100);
    expect(dismiss).toHaveBeenCalledWith(true);
  });
  it("rolls a long formal message through its last dwell even while hovered", () => {
    const text = Array.from({ length: 20 }, () => "一二三四五六七八九十").join("\n");
    reply.show({ id: 1, en: false, rolling: true, stream: 1, text }, dismiss);
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 420, 113));
    reply.hit(10, 10);
    vi.advanceTimersByTime(45_000);
    expect(painted).toHaveBeenLastCalledWith(1, 18, 20);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(11_000);
    expect(dismiss).toHaveBeenCalledWith(true);
  });
  it("lets a final reply preempt a shift even when the text matches, with normal reading time", () => {
    const text = "甲\n乙\n丙";
    show(text, 1);
    vi.advanceTimersByTime(2200);
    reply.show({ text, id: 2, en: false }, dismiss);
    expect(reply.message.textContent).toBe(text);
    expect(reply.message.style.height).toBe("");
    expect(reply.message.classList.contains("reply-rolling")).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(painted).not.toHaveBeenCalled();
  });
  it("cancels a pending animation on correction or dismissal and never rolls an ordinary reply", () => {
    show("甲\n乙\n丙", 1);
    vi.advanceTimersByTime(2100);
    reply.clear();
    reply.show({ text: "新的内容", id: 2, voiceTurn: 5, pending: true, en: false }, dismiss);
    vi.advanceTimersByTime(30_000);
    expect(reply.message.textContent).toBe("新的内容");
    expect(reply.message.style.height).toBe("");
    expect(painted).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readingTime, ReplyView } from "../src/preload/side-dive-reply.js";

const short = { id: 1, en: false, text: "听得见，我在。" };
const dismiss = vi.fn();
let view: ReplyView;

beforeEach(() => {
  vi.useFakeTimers();
  dismiss.mockClear();
  view = new ReplyView(document.createElement("div"));
  document.body.append(view.host);
  view.host.getBoundingClientRect = () => new DOMRect(10, 20, 264, 83);
  view.host.querySelector("button")!.getBoundingClientRect = () => new DOMRect(250, 14, 36, 36);
});
afterEach(() => {
  view.clear();
  view.host.remove();
  vi.useRealTimers();
});

it("budgets time after the final text, with a floor for short replies and a ceiling for long ones", () => {
  expect(readingTime(short.text)).toBe(6000);
  expect(readingTime("新的报价单里，三千元的差价来自增加的一年维护费。")).toBeGreaterThan(6000);
  expect(readingTime("The new quote includes one extra year of maintenance and support.")).toBeGreaterThan(6000);
  expect(readingTime("テスト".repeat(500))).toBe(120000);
  view.show({ ...short, pending: true }, dismiss);
  vi.advanceTimersByTime(150_000);
  view.show(short, dismiss);
  vi.advanceTimersByTime(5999);
  expect(dismiss).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(dismiss).toHaveBeenCalledOnce();
});

it("reveals the close button over the reply and its overhang, then hides it on leave or reuse", () => {
  view.show(short, dismiss);
  const close = view.host.querySelector<HTMLButtonElement>(".reply-close")!;
  expect(close.title).toBe("收起这条回复");
  expect(close.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(close.classList.contains("visible")).toBe(false);
  expect(view.hit(90, 55)).toBe(false);
  expect(close.classList.contains("visible")).toBe(true);
  expect(view.hit(269, 18)).toBe(true);
  expect(close.classList.contains("visible")).toBe(true);
  expect(view.hit(0, 0)).toBe(false);
  expect(close.classList.contains("visible")).toBe(false);
  view.hit(90, 55);
  view.clear();
  view.show({ ...short, en: true }, dismiss);
  expect(close.classList.contains("visible")).toBe(false);
  expect(close.title).toBe("Dismiss this reply");
  expect(close.getAttribute("aria-label")).toBe(close.title);
  expect(view.hit(269, 18)).toBe(true);
  close.click();
  expect(dismiss).toHaveBeenCalledOnce();
});

it("enables the rod only for scrolling and keeps the overlay interactive during a drag", () => {
  const rod = view.host.querySelector<HTMLElement>(".reply-rod")!;
  const track = rod.querySelector<HTMLElement>(".reply-rod-track")!;
  const thumb = rod.querySelector<HTMLElement>(".reply-rod-thumb")!;
  vi.spyOn(view.message, "clientHeight", "get").mockReturnValue(100);
  vi.spyOn(view.message, "scrollHeight", "get").mockImplementation(() =>
    view.message.textContent === short.text ? 60 : 300);
  vi.spyOn(track, "clientHeight", "get").mockReturnValue(150);
  vi.spyOn(thumb, "offsetHeight", "get").mockReturnValue(50);
  rod.getBoundingClientRect = () => new DOMRect(262, 31, 24, 170);
  track.getBoundingClientRect = () => new DOMRect(272, 41, 4, 150);
  thumb.getBoundingClientRect = () => new DOMRect(270, 41, 8, 50);
  let captured: number | undefined;
  vi.spyOn(rod, "hasPointerCapture").mockImplementation((id) => captured === id);
  vi.spyOn(rod, "setPointerCapture").mockImplementation((id) => { captured = id; });
  vi.spyOn(rod, "releasePointerCapture").mockImplementation(() => { captured = undefined; });

  view.show(short, dismiss);
  expect(rod.hidden).toBe(true);
  expect(view.host.classList.contains("reply-long")).toBe(false);
  expect(view.hit(280, 60)).toBe(false);

  view.show({ ...short, id: 2, text: "长回复。".repeat(90) }, dismiss);
  expect(rod.hidden).toBe(false);
  expect(view.host.classList.contains("reply-long")).toBe(true);
  expect(rod.getAttribute("aria-controls")).toBe(view.message.id);
  expect(view.hit(280, 60)).toBe(true);
  rod.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientY: 66 }));
  expect(view.hit(300, 116)).toBe(true);
  rod.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientY: 116 }));
  expect(view.message.scrollTop).toBe(100);
  expect(rod.getAttribute("aria-valuenow")).toBe("50");

  view.show({ ...short, id: 3 }, dismiss);
  expect(view.message.scrollTop).toBe(0);
  expect(captured).toBeUndefined();
  expect(rod.hidden).toBe(true);
  expect(view.host.classList.contains("reply-long")).toBe(false);
  expect(view.hit(300, 116)).toBe(false);
});

it("pauses on hover, resumes with grace, and extends time after scrolling", () => {
  for (const scroll of [false, true]) {
    dismiss.mockClear();
    view.show(short, dismiss);
    vi.advanceTimersByTime(5500);
    expect(view.hit(90, 55)).toBe(false);
    if (scroll) view.message.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(150_000);
    expect(view.hit(280, 20)).toBe(true);
    expect(view.hit(0, 0)).toBe(false);
    vi.advanceTimersByTime((scroll ? 6000 : 3000) - 1);
    expect(dismiss).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(dismiss).toHaveBeenCalledOnce();
    view.clear();
  }
});

it("does not replenish elapsed time on every mouse move or repaint", () => {
  view.show(short, dismiss);
  vi.advanceTimersByTime(1000);
  view.hit(20, 80);
  vi.advanceTimersByTime(2000);
  view.hit(22, 81);
  view.show({ ...short }, dismiss);
  view.hit(0, 0);
  vi.advanceTimersByTime(4999);
  expect(dismiss).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(dismiss).toHaveBeenCalledOnce();
});

it("keeps a question until an explicit close and cancels obsolete callbacks", () => {
  view.show(short, dismiss);
  vi.advanceTimersByTime(5000);
  const next = vi.fn();
  view.show({ ...short, id: 2, keepOpen: true, text: "要打开哪一份？" }, next);
  vi.advanceTimersByTime(150_000);
  expect(next).not.toHaveBeenCalled();
  const close = view.host.querySelector("button")!;
  expect(close.getAttribute("aria-label")).toBe("收起这条回复");
  close.click();
  close.click();
  expect(next).toHaveBeenCalledOnce();
  view.show({ ...short, id: 3 }, dismiss);
  view.clear();
  vi.advanceTimersByTime(150_000);
  expect(dismiss).not.toHaveBeenCalled();
});

it("starts a new timer for a repeated sentence and allows early close", () => {
  view.show(short, dismiss);
  vi.advanceTimersByTime(5500);
  const next = vi.fn();
  view.show({ ...short, id: 2, en: true }, next);
  vi.advanceTimersByTime(5500);
  expect(next).not.toHaveBeenCalled();
  view.host.querySelector("button")!.click();
  vi.advanceTimersByTime(10_000);
  expect(next).toHaveBeenCalledOnce();
  expect(dismiss).not.toHaveBeenCalled();
});

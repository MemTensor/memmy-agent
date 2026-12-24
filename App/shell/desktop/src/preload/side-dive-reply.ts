import { svg } from "../main/side-dive/canvas-svg.js";

// Count CJK characters and words separately so English and Chinese replies
// get comparable reading time. Leave time to notice the overlay first.
export function readingTime(text: string) {
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
  const chars = text.match(cjk)?.length ?? 0;
  const words = text.replace(cjk, " ").match(/[\p{L}\p{M}\p{N}]+/gu)?.length ?? 0;
  const breaks = text.match(/[。！？.!?\n]/gu)?.length ?? 0;
  return Math.min(120_000, Math.max(6_000, 3_000 + chars * 230 + words * 380 + breaks * 300));
}

type Reply = { id: number; text: string; en: boolean; pending?: boolean; keepOpen?: boolean; voiceTurn?: number };

export class ReplyView {
  readonly message = document.createElement("div");
  private readonly close = document.createElement("button");
  private current?: Reply;
  private dismiss?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = 0;
  private remaining = 0;
  private reading = false;

  constructor(readonly host: HTMLElement) {
    host.classList.add("memmy-reply");
    const name = document.createElement("span");
    name.className = "reply-name";
    name.setAttribute("aria-hidden", "true");
    const portrait = svg("svg", { class: "reply-portrait", viewBox: "0 30 455 352", "aria-hidden": "true" });
    portrait.append(svg("use", { href: "#memmy-reader" }));
    this.message.className = "reply-message";
    this.close.className = "reply-close";
    const cross = svg("svg", { viewBox: "0 0 16 16", "aria-hidden": "true" });
    cross.append(svg("path", {
      d: "M3 3l10 10M13 3L3 13", stroke: "currentColor", "stroke-width": 2.4, "stroke-linecap": "round",
    }));
    this.close.append(cross);
    this.close.addEventListener("click", () => this.finish());
    this.message.addEventListener("scroll", () => {
      if (this.reading) this.remaining = Math.max(6_000, this.remaining);
    });
    host.append(name, portrait, this.message, this.close);
  }

  show(reply: Reply, dismiss: () => void) {
    const old = this.current;
    this.current = reply;
    this.dismiss = dismiss;
    this.close.title = reply.en ? "Dismiss this reply" : "收起这条回复";
    this.close.setAttribute("aria-label", this.close.title);
    if (old && old.id === reply.id && old.text === reply.text && old.voiceTurn === reply.voiceTurn &&
        old.pending === reply.pending && old.keepOpen === reply.keepOpen && (this.timer || this.reading)) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (reply.pending) this.host.setAttribute("aria-busy", "true");
    const newTurn = reply.voiceTurn !== old?.voiceTurn;
    if (reply.text !== old?.text || newTurn) this.message.textContent = reply.text;
    if (!old || newTurn || !reply.text.startsWith(old.text) || (!old.pending && old.id !== reply.id))
      this.message.scrollTop = 0;
    if (!reply.pending) this.host.setAttribute("aria-busy", "false");
    this.remaining = readingTime(reply.text);
    this.resume();
  }

  private resume() {
    if (!this.current || this.reading || this.current.pending || this.current.keepOpen) return;
    this.deadline = performance.now() + this.remaining;
    this.timer = setTimeout(() => this.finish(), this.remaining);
  }

  private finish() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const dismiss = this.dismiss;
    this.dismiss = undefined;
    dismiss?.();
  }

  // Electron forwards mouse moves even while the overlay is click-through.
  // Hover pauses the clock without taking clicks from the underlying app.
  hit(x: number, y: number) {
    if (!this.current) return false;
    const inside = (element: HTMLElement) => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      return x >= left && x < right && y >= top && y < bottom;
    };
    const button = inside(this.close);
    const reading = button || inside(this.host);
    if (reading !== this.reading) {
      this.reading = reading;
      this.close.classList.toggle("visible", reading);
      if (!reading) this.resume();
      else if (this.timer != null) {
        this.remaining = Math.max(3_000, this.deadline - performance.now());
        clearTimeout(this.timer);
        this.timer = undefined;
      }
    }
    return button || (reading && this.message.scrollHeight > this.message.clientHeight && inside(this.message));
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dismiss = undefined;
    this.current = undefined;
    this.reading = false;
    this.close.classList.remove("visible");
    this.message.textContent = "";
    this.host.setAttribute("aria-busy", "false");
  }
}

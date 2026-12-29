import type { ReplyZone } from "../main/side-dive/reply-placement.js";
import { LightReply } from "./side-dive-light-reply.js";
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

type Reply = { stream?: number; zone?: ReplyZone; id: number; text: string; en: boolean; pending?: boolean; keepOpen?: boolean; voiceTurn?: number };

let nextMessageId = 0;

export class ReplyView {
  readonly message = document.createElement("div");
  private readonly close = document.createElement("button");
  private readonly rod = document.createElement("div");
  private readonly track = document.createElement("div");
  private readonly thumb = document.createElement("div");
  private light?: LightReply;
  get footprint() { return this.light?.footprint; }
  private readonly resize = new ResizeObserver(() => { if (!this.light) this.layout(); });
  private drag?: { pointerId: number; grabOffset: number };
  private current?: Reply;
  private dismiss?: (automatic?: boolean) => void;
  private suspended = false;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = 0;
  private remaining = 0;
  private reading = false;

  constructor(readonly host: HTMLElement, private onExpanded?: (id: number) => void) {
    host.classList.add("memmy-reply");
    const name = document.createElement("span");
    name.className = "reply-name";
    name.setAttribute("aria-hidden", "true");
    const portrait = svg("svg", { class: "reply-portrait", viewBox: "0 30 455 352", "aria-hidden": "true" });
    portrait.append(svg("use", { href: "#memmy-reader" }));
    this.message.className = "reply-message";
    this.message.id = `side-dive-reply-message-${++nextMessageId}`;
    this.close.className = "reply-close";
    const cross = svg("svg", { viewBox: "0 0 16 16", "aria-hidden": "true" });
    cross.append(svg("path", {
      d: "M3 3l10 10M13 3L3 13", stroke: "currentColor", "stroke-width": 2.4, "stroke-linecap": "round",
    }));
    this.close.append(cross);
    this.close.addEventListener("click", () => this.finish());
    this.rod.className = "reply-rod";
    this.rod.hidden = true;
    this.rod.tabIndex = 0;
    this.rod.setAttribute("role", "scrollbar");
    this.rod.setAttribute("aria-controls", this.message.id);
    this.rod.setAttribute("aria-orientation", "vertical");
    this.rod.setAttribute("aria-valuemin", "0");
    this.rod.setAttribute("aria-valuemax", "100");
    this.track.className = "reply-rod-track";
    this.track.setAttribute("aria-hidden", "true");
    this.thumb.className = "reply-rod-thumb";
    this.track.append(this.thumb);
    this.rod.append(this.track);
    this.rod.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || this.dragging) return;
      const { top, bottom, height } = this.thumb.getBoundingClientRect();
      const onThumb = event.clientY >= top && event.clientY < bottom;
      this.rod.setPointerCapture(event.pointerId);
      this.drag = { pointerId: event.pointerId, grabOffset: onThumb ? event.clientY - top : height / 2 };
      this.rod.classList.add("dragging");
      if (!onThumb) this.dragTo(event.clientY, this.drag.grabOffset);
      event.preventDefault();
    });
    this.rod.addEventListener("pointermove", (event) => {
      if (this.drag?.pointerId === event.pointerId) this.dragTo(event.clientY, this.drag.grabOffset);
    });
    this.rod.addEventListener("lostpointercapture", (event) => {
      if (this.drag?.pointerId === event.pointerId) this.stopDrag();
    });
    this.rod.addEventListener("wheel", (event) => {
      if (event.ctrlKey || !event.deltaY) return;
      let scale = 1;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) scale = this.lineHeight;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) scale = this.message.clientHeight;
      this.message.scrollTop += event.deltaY * scale;
      event.preventDefault();
    }, { passive: false });
    this.rod.addEventListener("keydown", (event) => {
      const line = this.lineHeight;
      const page = this.message.clientHeight - line;
      switch (event.key) {
        case "ArrowUp": this.message.scrollTop -= line; break;
        case "ArrowDown": this.message.scrollTop += line; break;
        case "PageUp": this.message.scrollTop -= page; break;
        case "PageDown": this.message.scrollTop += page; break;
        case "Home": this.message.scrollTop = 0; break;
        case "End": this.message.scrollTop = this.maxScroll; break;
        default: return;
      }
      event.preventDefault();
    });
    this.message.addEventListener("scroll", () => {
      this.updateThumb();
      if (this.reading) this.remaining = Math.max(6_000, this.remaining);
    });
    host.append(name, portrait, this.message, this.rod, this.close);
  }

  show(reply: Reply, dismiss: (automatic?: boolean) => void) {
    const old = this.current;
    this.current = reply;
    this.dismiss = dismiss;
    this.close.title = reply.en ? "Dismiss this reply" : "收起这条回复";
    this.close.setAttribute("aria-label", this.close.title);
    this.rod.setAttribute("aria-label", reply.en ? "Scroll reply" : "滚动回复");
    const resumeSame = this.suspended && old?.id === reply.id;
    this.suspended = false;
    if (!resumeSame && old && old.id === reply.id && old.text === reply.text && old.voiceTurn === reply.voiceTurn &&
        old.pending === reply.pending && old.keepOpen === reply.keepOpen && (this.timer || this.reading || this.light)) {
      if (reply.zone) this.light?.reflow(reply.zone);
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    if (reply.pending) this.host.setAttribute("aria-busy", "true");
    const newTurn = reply.voiceTurn !== old?.voiceTurn;
    if (this.light && !reply.zone) {
      this.light.close();
      this.light = undefined;
    }
    if (reply.zone) {
      this.host.setAttribute("aria-busy", String(!!reply.pending));
      if (!this.light) {
        this.stopDrag();
        this.reading = false;
        this.host.classList.remove("reply-long");
        this.rod.hidden = true;
        this.light = new LightReply(this.host, this.message);
      }
      if (!resumeSame) this.remaining = readingTime(reply.text);
      this.light.show(reply.zone, reply.text, !!old && reply.stream === old.stream, resumeSame, () => {
        this.onExpanded?.(reply.id);
        this.resume();
      });
      return;
    }
    const resetScroll = !old || newTurn || !reply.text.startsWith(old.text) || (!old.pending && old.id !== reply.id);
    const scrollTop = resetScroll ? 0 : this.message.scrollTop;
    if (resetScroll) this.stopDrag();
    if (old?.zone || reply.text !== old?.text || newTurn) this.message.textContent = reply.text;
    this.layout(scrollTop);
    if (!old) this.resize.observe(this.message);
    if (!reply.pending) this.host.setAttribute("aria-busy", "false");
    this.remaining = readingTime(reply.text);
    this.resume();
  }

  updateVisible(id: number) {
    return this.current?.id === id && !this.suspended && (!this.light || this.light.additionVisible());
  }

  private get maxScroll() {
    return this.message.scrollHeight - this.message.clientHeight;
  }

  private get lineHeight() {
    return parseFloat(getComputedStyle(this.message).lineHeight);
  }

  private get dragging() {
    return this.drag != null && this.rod.hasPointerCapture(this.drag.pointerId);
  }

  private layout(scrollTop = this.message.scrollTop) {
    if (!this.current || !this.host.isConnected) return;
    // Measure against the original card so widening never flips the layout back.
    this.host.classList.remove("reply-long");
    this.host.classList.toggle("reply-long", this.maxScroll > 0);
    this.message.scrollTop = scrollTop;
    const scrollable = this.maxScroll > 0;
    this.message.style.pointerEvents = scrollable ? "auto" : "";
    if (scrollable) this.message.tabIndex = 0;
    else this.message.removeAttribute("tabindex");
    this.rod.hidden = !scrollable;
    if (!scrollable) this.stopDrag();
    this.updateThumb();
  }

  private updateThumb() {
    if (this.rod.hidden || this.maxScroll <= 0) return;
    const length = this.track.clientHeight;
    const height = Math.min(length, Math.max(26, length * this.message.clientHeight / this.message.scrollHeight));
    const progress = this.message.scrollTop / this.maxScroll;
    this.thumb.style.height = height + "px";
    this.thumb.style.top = (length - height) * progress + "px";
    this.rod.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
  }

  private dragTo(y: number, grabOffset: number) {
    const travel = this.track.clientHeight - this.thumb.offsetHeight;
    if (travel <= 0) return;
    const ratio = (y - this.track.getBoundingClientRect().top - grabOffset) / travel;
    this.message.scrollTop = Math.max(0, Math.min(1, ratio)) * this.maxScroll;
    this.updateThumb();
  }

  private stopDrag() {
    const drag = this.drag;
    this.drag = undefined;
    this.rod.classList.remove("dragging");
    if (drag && this.rod.hasPointerCapture(drag.pointerId)) this.rod.releasePointerCapture(drag.pointerId);
  }

  suspend() {
    if (!this.light || this.suspended) return;
    this.suspended = true;
    if (this.timer != null) this.remaining = Math.max(0, this.deadline - performance.now());
    clearTimeout(this.timer);
    this.timer = undefined;
    this.light.suspend();
  }

  private resume() {
    if (!this.current || this.suspended || (!this.light && (this.reading || this.current.pending || this.current.keepOpen))) return;
    this.deadline = performance.now() + this.remaining;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.finish(true);
    }, this.remaining);
  }

  private finish(automatic = false) {
    this.light?.suspend();
    clearTimeout(this.timer);
    this.timer = undefined;
    const dismiss = this.dismiss;
    this.dismiss = undefined;
    if (automatic && this.light) dismiss?.(true);
    else dismiss?.();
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
    const rod = this.dragging || (!this.rod.hidden && inside(this.rod));
    const reading = button || rod || inside(this.host);
    if (this.light) {
      this.close.classList.toggle("visible", reading);
      return button || (reading && this.maxScroll > 0 && inside(this.message));
    }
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
    return button || rod || (reading && this.maxScroll > 0 && inside(this.message));
  }

  clear() {
    this.suspended = false;
    this.light?.close();
    this.light = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dismiss = undefined;
    this.current = undefined;
    this.reading = false;
    this.resize.disconnect();
    this.stopDrag();
    this.close.classList.remove("visible");
    this.host.classList.remove("reply-long");
    this.rod.hidden = true;
    this.message.textContent = "";
    this.message.style.pointerEvents = "";
    this.message.removeAttribute("tabindex");
    this.host.setAttribute("aria-busy", "false");
  }
}

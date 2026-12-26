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

type Reply = { stream?: number; retain?: number; id: number; rolling?: boolean; text: string; en: boolean; pending?: boolean; keepOpen?: boolean; voiceTurn?: number };

const rollDwellMs = 1700;
const rollShiftMs = 500;
const rollEdgePx = 11;
const rollLinePx = 24;

// Use Chromium's measured lines, including soft wraps in Chinese and long
// English words. Only the inner text moves. No frames run while at rest.
class ProgressRoll {
  private readonly content = document.createElement("div");
  private top = 0;
  private count = 0;
  private height = rollLinePx;
  private wait?: ReturnType<typeof setTimeout>;
  private frame?: number;
  private due = 0;
  private stream?: number;
  private prefix = "";
  private addedAt = 0;
  private pausedAt?: number;
  get moving() { return this.frame != null || this.top + 2 < this.count; }

  constructor(private viewport: HTMLElement, private painted: (line: number, lines: number) => void) {
    viewport.classList.add("reply-rolling");
    viewport.replaceChildren(this.content);
    viewport.scrollTop = 0;
  }

  // Only the renderer knows the true word wrapping. Trim unread progress
  // on a priority change without discarding lines already in the viewport.
  private readEnd(text: string) {
    if (this.top + 2 >= this.count) return text.length;
    let left = 0, right = text.length;
    const max = this.height * (this.top + 2);
    while (left < right) {
      const mid = Math.ceil((left + right) / 2);
      this.content.textContent = text.slice(0, mid);
      if (this.content.scrollHeight <= max + 1) left = mid;
      else right = mid - 1;
    }
    return left && /[\uD800-\uDBFF]/u.test(text[left - 1]!) ? left - 1 : left;
  }

  update(reply: Reply) {
    const before = this.content.textContent ?? "";
    if (this.stream !== reply.stream && before) {
      const end = Math.max(this.readEnd(before), this.prefix.length + (reply.retain ?? 0));
      this.prefix = before.slice(0, end).trimEnd() + "\n";
      this.cancel();
      this.paint(0, false);
    }
    this.stream = reply.stream;
    const next = this.prefix + reply.text;
    if (before !== next) {
      // A new IPC payload can append text below two older lines. Only
      // report the addition after its first character enters the viewport.
      const from = next.startsWith(before) ? before.length : this.prefix.length;
      this.addedAt = from + (next.slice(from).match(/^\s*/u)?.[0].length ?? 0);
    }
    if (this.content.textContent !== next) this.content.textContent = next;
    if (this.pausedAt != null) {
      this.due += performance.now() - this.pausedAt;
      this.pausedAt = undefined;
    }
    this.measure();
    if (this.frame == null) this.schedule();
  }

  additionVisible() {
    const node = this.content.firstChild;
    if (this.pausedAt != null || !node || this.addedAt >= (node.textContent?.length ?? 0)) return false;
    const selection = document.createRange();
    selection.setStart(node, this.addedAt);
    const size = (node.textContent!.codePointAt(this.addedAt) ?? 0) > 0xffff ? 2 : 1;
    selection.setEnd(node, this.addedAt + size);
    const bounds = selection.getBoundingClientRect();
    const view = this.viewport.getBoundingClientRect();
    return bounds.height > 0 && bounds.bottom <= view.bottom + 1 && bounds.top >= view.top - 1;
  }

  suspend() {
    this.pausedAt ??= performance.now();
    this.cancel();
    this.paint(0, false);
  }

  measure() {
    if (this.pausedAt != null) return;
    const height = parseFloat(getComputedStyle(this.viewport).lineHeight) || rollLinePx;
    const count = Math.max(1, Math.round(this.content.scrollHeight / height));
    if (count === this.count && height === this.height) return;
    const expand = this.count === 1 && count >= 2;
    if (count < this.count || height !== this.height) this.cancel();
    this.height = height;
    this.top = Math.min(this.top, Math.max(0, count - 2));
    this.count = count;
    if (this.frame != null) return;
    if (expand) return this.animate(true);
    this.paint(0, false);
    if (!this.due) this.due = performance.now() + rollDwellMs;
    this.schedule();
  }

  private schedule() {
    if (this.top + 2 >= this.count || this.wait != null) return;
    this.wait = setTimeout(() => {
      this.wait = undefined;
      this.animate(false);
    }, Math.max(0, this.due - performance.now()));
  }

  private animate(expand: boolean) {
    const start = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - start) / (expand ? 240 : rollShiftMs));
      if (t < 1) {
        this.paint(t * t * (3 - 2 * t), expand);
        this.frame = requestAnimationFrame(step);
        return;
      }
      if (!expand) this.top++;
      this.frame = undefined;
      this.paint(0, false);
      this.due = performance.now() + rollDwellMs;
      this.painted(this.top, this.count);
      this.schedule();
    };
    step();
  }

  private paint(amount: number, expand: boolean) {
    const h = this.height;
    const offset = expand ? 0 : amount;
    const rim = Math.min(rollEdgePx, offset * h, (1 - offset) * h);
    const style = this.viewport.style;
    style.height = (expand ? 1 + amount : Math.min(2, this.count)) * h + "px";
    this.content.style.transform = "translateY(" + -(this.top + offset) * h + "px)";
    style.webkitMaskImage = style.maskImage = rim > 0
      ? "linear-gradient(transparent,black " + rim + "px,black calc(100% - " + rim + "px),transparent)" : "none";
    // The middle line stays fully opaque throughout the transition.
    const edge = (this.top + 1) * h;
    const mask = expand ? "linear-gradient(black " + h + "px,rgba(0,0,0," + Math.max(0, (amount - .4) / .6) + ") 0)"
      : offset ? "linear-gradient(rgba(0,0,0," + (1 - offset) + ") " + edge + "px,black 0 " +
        (edge + h) + "px,rgba(0,0,0," + offset + ") 0)" : "none";
    this.content.style.webkitMaskImage = this.content.style.maskImage = mask;
  }

  private cancel() {
    clearTimeout(this.wait);
    if (this.frame != null) cancelAnimationFrame(this.frame);
    this.wait = this.frame = undefined;
  }

  close() {
    this.cancel();
    this.viewport.classList.remove("reply-rolling");
    this.viewport.style.height = "";
    this.viewport.style.webkitMaskImage = this.viewport.style.maskImage = "";
    this.content.remove();
  }
}

let nextMessageId = 0;

export class ReplyView {
  readonly message = document.createElement("div");
  private readonly close = document.createElement("button");
  private readonly rod = document.createElement("div");
  private readonly track = document.createElement("div");
  private readonly thumb = document.createElement("div");
  private roll?: ProgressRoll;
  private readonly resize = new ResizeObserver(() => this.roll ? this.roll.measure() : this.layout());
  private drag?: { pointerId: number; grabOffset: number };
  private current?: Reply;
  private dismiss?: (automatic?: boolean) => void;
  private suspended = false;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = 0;
  private remaining = 0;
  private reading = false;

  constructor(readonly host: HTMLElement, private onRoll?: (id: number, line: number, lines: number) => void) {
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
        old.pending === reply.pending && old.keepOpen === reply.keepOpen && (this.timer || this.reading)) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (reply.pending) this.host.setAttribute("aria-busy", "true");
    const newTurn = reply.voiceTurn !== old?.voiceTurn;
    if (this.roll && !reply.rolling) {
      this.roll.close();
      this.roll = undefined;
    }
    if (reply.rolling) {
      this.host.setAttribute("aria-busy", String(!!reply.pending));
      if (!this.roll) {
        this.stopDrag();
        this.host.classList.remove("reply-long");
        this.rod.hidden = true;
        this.message.removeAttribute("tabindex");
        this.message.style.pointerEvents = "none";
        this.roll = new ProgressRoll(this.message, (line, lines) => {
          if (this.current) this.onRoll?.(this.current.id, line, lines);
          if (line + 2 >= lines && this.deadline < performance.now() + rollDwellMs) {
            clearTimeout(this.timer);
            this.remaining = rollDwellMs;
            this.resume();
          }
        });
      }
      this.roll.update(reply);
      if (!resumeSame) {
        const addition = old?.rolling && reply.stream === old.stream && reply.text.startsWith(old.text)
          ? reply.text.slice(old.text.length) : reply.text;
        this.remaining = Math.max(readingTime(addition), reply.stream === old?.stream ? this.deadline - performance.now() : 0);
      }
      this.resume();
      if (!old) this.resize.observe(this.message);
      return;
    }
    const resetScroll = !old || newTurn || !reply.text.startsWith(old.text) || (!old.pending && old.id !== reply.id);
    const scrollTop = resetScroll ? 0 : this.message.scrollTop;
    if (resetScroll) this.stopDrag();
    if (old?.rolling || reply.text !== old?.text || newTurn) this.message.textContent = reply.text;
    this.layout(scrollTop);
    if (!old) this.resize.observe(this.message);
    if (!reply.pending) this.host.setAttribute("aria-busy", "false");
    this.remaining = readingTime(reply.text);
    this.resume();
  }

  updateVisible(id: number) {
    return this.current?.id === id && !this.suspended && (!this.roll || this.roll.additionVisible());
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
    if (!this.roll || this.suspended) return;
    this.suspended = true;
    this.remaining = Math.max(0, this.deadline - performance.now());
    clearTimeout(this.timer);
    this.timer = undefined;
    this.roll.suspend();
  }

  private resume() {
    if (!this.current || this.suspended || (!this.roll && (this.reading || this.current.pending || this.current.keepOpen))) return;
    this.deadline = performance.now() + this.remaining;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // An unfinished roll schedules a fresh dwell when its last line lands.
      if (!this.roll?.moving) this.finish(true);
    }, this.remaining);
  }

  private finish(automatic = false) {
    clearTimeout(this.timer);
    this.timer = undefined;
    const dismiss = this.dismiss;
    this.dismiss = undefined;
    if (automatic && this.roll) dismiss?.(true);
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
    if (this.roll) {
      this.close.classList.toggle("visible", reading);
      return button;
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
    return button || rod || (!this.roll && reading && this.maxScroll > 0 && inside(this.message));
  }

  clear() {
    this.suspended = false;
    this.roll?.close();
    this.roll = undefined;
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

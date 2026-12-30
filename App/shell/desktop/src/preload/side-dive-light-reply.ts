import { placeReply, replyLimits, type ReplyZone } from "../main/side-dive/reply-placement.js";

function retainedPrefix(previous: string, next: string) {
  if (next.startsWith(previous)) return previous.length;
  // A formal answer can replace a progress suffix while leaving independent
  // paragraphs intact. Never replay those paragraphs from the first letter.
  let prefix = 0;
  for (let i = 0; i < next.length && next[i] === previous[i]; i++)
    if (next[i] === "\n") prefix = i + 1;
  return prefix;
}

// One instance per visible card, including temporary pointer avoidance.
// The display is chosen by the main process. All measurements here are
// CSS pixels in that display's overlay, never screenshot coordinates.
export class LightReply {
  private frame?: number;
  private text = "";
  private addedAt = 0;
  private shown = 0;
  private top = 0;
  private zone?: string;
  private bounds?: DOMRect;
  get footprint() { return this.bounds; }

  constructor(private host: HTMLElement, private body: HTMLElement) {
    host.classList.add("reply-light");
    body.scrollTop = 0;
  }

  private measure(zone: ReplyZone, text: string) {
    const { width, height } = replyLimits(zone);
    Object.assign(this.host.style, { width: "max-content", minWidth: Math.min(136, width) + "px",
      maxWidth: width + "px", maxHeight: height + "px" });
    this.body.textContent = text;
    const measured = this.host.getBoundingClientRect();
    const w = Math.min(width, Math.ceil(measured.width));
    const h = Math.min(height, Math.ceil(measured.height));
    const point = placeReply(zone, w, h, this.bounds);
    this.bounds = new DOMRect(point.x, point.y, w, h);
    Object.assign(this.host.style, { width: w + "px", left: point.x + "px", top: point.y + "px" });
    const long = this.body.scrollHeight > this.body.clientHeight + 1;
    this.body.style.pointerEvents = long ? "auto" : "";
    if (long) this.body.tabIndex = 0;
    else this.body.removeAttribute("tabindex");
    this.zone = JSON.stringify(zone);
    return long;
  }

  // The measured width stays fixed during reveal so earlier lines don't
  // rewrap. Only the background grows. Nothing waits in a playback queue.
  show(zone: ReplyZone, text: string, sameStream: boolean, resume: boolean, complete: () => void) {
    this.stop();
    const identical = sameStream && this.text === text;
    const offset = sameStream && !identical ? retainedPrefix(this.text, text) : 0;
    if (!resume) this.top = offset || identical ? this.body.scrollTop : 0;
    if (!resume) {
      this.addedAt = offset + (text.slice(offset).match(/^\s*/u)?.[0].length ?? 0);
    }
    this.text = text;
    const long = this.measure(zone, text);
    // Place the start of a new paragraph in view even if the paragraph
    // itself overflows. A long standalone answer opens at the beginning.
    if (long && offset && !resume) {
      const start = this.additionRect();
      if (start) this.top = Math.min(this.body.scrollHeight - this.body.clientHeight,
        Math.max(0, this.body.scrollTop + start.top - this.body.getBoundingClientRect().top - 4));
    }
    const base = resume ? this.shown : this.addedAt;
    const rest = text.slice(base);
    const immediate = (!resume && (identical || (long && offset > 0))) ||
      rest.length > 4096 || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const units = immediate ? [] : Array.from(rest);
    const paint = (end: number) => {
      this.shown = end;
      this.body.textContent = text.slice(0, end);
    };
    const finish = () => {
      this.frame = undefined;
      paint(text.length);
      complete();
    };
    const first = Math.min(3, units.length);
    const animated = units.length > first;
    if (animated) paint(base + units.slice(0, first).join("").length);
    this.body.scrollTop = this.top;
    if (!animated) return finish();
    const duration = Math.max(135, Math.min(820, (units.length - first) * 11));
    const start = performance.now();
    const step = () => {
      const ratio = (performance.now() - start) / duration;
      if (ratio >= 1) return finish();
      const count = first + Math.ceil((units.length - first) * ratio);
      paint(base + units.slice(0, count).join("").length);
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }

  reflow(zone: ReplyZone) {
    if (this.zone === JSON.stringify(zone)) return;
    const top = this.body.scrollTop;
    this.measure(zone, this.text);
    this.body.textContent = this.text.slice(0, this.shown);
    this.body.scrollTop = top;
  }

  private additionRect() {
    const node = this.body.firstChild;
    if (!node || this.addedAt >= this.text.length) return;
    const range = document.createRange();
    range.setStart(node, this.addedAt);
    range.setEnd(node, this.addedAt + ((this.text.codePointAt(this.addedAt) ?? 0) > 0xffff ? 2 : 1));
    return range.getBoundingClientRect();
  }

  additionVisible() {
    if (this.addedAt >= this.shown) return false;
    const r = this.additionRect(), view = this.body.getBoundingClientRect();
    if (!r) return false;
    return r.height > 0 && r.bottom <= view.bottom + 1 && r.top >= view.top - 1;
  }

  private stop() {
    if (this.frame != null) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  suspend() {
    this.top = this.body.scrollTop;
    this.stop();
  }

  close() {
    this.stop();
    this.host.classList.remove("reply-light");
    this.host.style.minWidth = this.host.style.width = "";
    this.body.style.pointerEvents = "";
    this.body.removeAttribute("tabindex");
  }
}

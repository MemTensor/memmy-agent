import {
  dragSegments,
  dragTickMS,
  liveDragSegments,
  moveProgress,
  pointerPath,
  rippleFrame,
  rippleTime,
  pressFrame,
} from "../main/side-dive/motion.js";
import { drawInkPath, svg, type InkPlayback } from "../main/side-dive/canvas-svg.js";
import type { Box, Point } from "../main/side-dive/contract.js";
import type { ReplyZone } from "../main/side-dive/reply-placement.js";
import { ReplyView } from "./side-dive-reply.js";
import { isDesktopReply, isReplyBackdrop, type DisplayMark } from "../main/side-dive/finished-marks.js";
const { ipcRenderer }: typeof import("electron") = require("electron");

function at<T extends HTMLElement>(element: T, x: number, y: number) {
  element.style.left = x + "px";
  element.style.top = y + "px";
  return element;
}
const clamp = (min: number, v: number, max: number) => Math.max(min, Math.min(v, max));

// Screen-local bounds, intersected with both this display and the visible
// parts of the owning window. An uncovered window can still hide the mark.
function onScreen(l: number, t: number, r: number, b: number, clip?: Box[]) {
  const left = Math.max(0, l), top = Math.max(0, t);
  const right = Math.min(innerWidth, r), bottom = Math.min(innerHeight, b);
  return right > left && bottom > top && (!clip || clip.some(([x, y, w, h]) =>
    w > 0 && h > 0 && x < right && x + w > left && y < bottom && y + h > top,
  ));
}

type ReplyOverlay = {
  stream?: number;
  zone?: ReplyZone;
  id: number;
  keepOpen: boolean;
  voiceTurn?: number;
  text: string;
  pending?: true;
  en: boolean;
  bounds: { x: number; y: number; width: number; height: number };
};

export function setupPointer() {
  // This transient cursor has no erase hit box and never becomes part of
  // retained annotations. Position and contact come from actual native events.
  let live: HTMLElement | undefined, pressed: number | undefined;
  let contactAnimation: number | undefined;
  ipcRenderer.on("side-dive:pointer", (_event, sample?: { x: number; y: number; phase: string }) => {
    if (!sample) {
      if (contactAnimation != null) cancelAnimationFrame(contactAnimation);
      live?.remove();
      live = pressed = undefined;
      return;
    }
    if (!live) {
      live = document.createElement("div");
      live.className = "hand";
      Object.assign(live.style, { position: "fixed", width: "48px", height: "48px", pointerEvents: "none", zIndex: "10",
        filter: "drop-shadow(0 1px 2px #13142f99)" });
      const icon = svg("svg", { width: 48, height: 48, viewBox: "-24 -24 48 48" });
      icon.append(svg("circle", { r: 17, fill: "#27b79b", opacity: 0.18 }),
        svg("circle", { r: 0, fill: "none", stroke: "#138372" }),
        svg("path", { d: pointerPath(), fill: "#0b806f", stroke: "white", "stroke-width": 1.7, "stroke-linejoin": "round" }));
      live.append(icon);
      document.body.append(live);
    }
    at(live, sample.x - 24, sample.y - 24);
    const [halo, pulse, pointer] = Array.from(live.firstElementChild!.children);
    if (sample.phase !== "down" && sample.phase !== "up") return;
    const now = performance.now();
    if (sample.phase === "down") pressed = now;
    const start = pressed ?? now;
    const release = sample.phase === "up" ? now : undefined;
    halo.setAttribute("opacity", release == null ? "0.44" : "0.18");
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (contactAnimation != null) cancelAnimationFrame(contactAnimation);
    const tick = () => {
      const t = performance.now();
      const ring = rippleFrame((t - start) / rippleTime);
      pulse.setAttribute("r", String(ring.radius * 1.55));
      pulse.setAttribute("opacity", String(ring.opacity));
      pulse.setAttribute("stroke-width", String(ring.width + 1));
      pointer.setAttribute("transform", "matrix(" + pressFrame(t, start, release).matrix.join(" ") + ")");
      if (t < Math.max(start + rippleTime, (release ?? start) + 250)) contactAnimation = requestAnimationFrame(tick);
    };
    tick();
  });
}

export function setupMarks(root: HTMLElement, reply?: HTMLElement) {
  root.hidden = false;
  let pendingPaint: number | undefined;
  function observePaint(id: number) {
    if (pendingPaint !== id) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!reply || reply.hidden || !reply.isConnected || pendingPaint !== id || !answer?.updateVisible(id)) return;
      const r = reply.getBoundingClientRect();
      if (!onScreen(r.left, r.top, r.right, r.bottom)) return;
      pendingPaint = undefined;
      ipcRenderer.send("side-dive:overlay-rendered", "reply-painted", id, true, [r.left, r.top, r.width, r.height]);
    }));
  }
  const answer: ReplyView | undefined = reply && new ReplyView(reply, id => {
    observePaint(id);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (reply.hidden || !reply.isConnected || !answer || currentId !== id) return;
      const rect = reply.getBoundingClientRect();
      if (onScreen(rect.left, rect.top, rect.right, rect.bottom))
        ipcRenderer.send("side-dive:overlay-rendered", "reply-expanded", id, true,
          [rect.left, rect.top, rect.width, rect.height, Number(answer.message.scrollHeight > answer.message.clientHeight + 1)]);
    }));
  });
  let currentId: number | undefined;
  let replies = new Map<number, ReplyView>();
  let animation: number | undefined;
  let ink = new Map<string, InkPlayback>();
  type Hit = { close: HTMLButtonElement; hover: number[]; clip?: Box[]; visible: boolean };
  let hits: Hit[] = [];
  let capture = false;
  let pointer: [number, number] | undefined;
  function capturePointer(value: boolean) {
    if (value !== capture) {
      capture = value;
      ipcRenderer.send("side-dive:hit", value);
    }
  }
  function hit(x: number, y: number) {
    let over = answer?.hit(x, y) ?? false;
    for (const view of replies.values()) if (view.hit(x, y)) over = true;
    for (const {
      close,
      clip,
      hover: [l, t, r, b],
    } of hits) {
      const visible = !clip || clip.some(([a, b, w, h]) => x >= a && x < a + w && y >= b && y < b + h);
      const near = visible && x >= l - 16 && x <= r + 16 && y >= t - 16 && y <= b + 16;
      close.classList.toggle("visible", near);
      if (near && Math.hypot(x - close.offsetLeft - 9.5, y - close.offsetTop - 9.5) < 11) over = true;
    }
    capturePointer(over);
  }
  function trackPointer(e: MouseEvent) {
    pointer = [e.clientX, e.clientY];
    hit(...pointer);
  }
  function refreshHit() {
    if (pointer) hit(...pointer);
    else hit(-Infinity, -Infinity);
  }
  window.addEventListener("mousemove", trackPointer);
  window.addEventListener("pointerdown", trackPointer);
  window.addEventListener("pointerup", trackPointer);
  window.addEventListener("lostpointercapture", refreshHit);
  function leave() {
    pointer = undefined;
    hit(-Infinity, -Infinity);
  }
  window.addEventListener("blur", leave);
  document.addEventListener("mouseleave", leave);
  window.addEventListener("beforeunload", () => {
    answer?.clear();
    for (const view of replies.values()) view.clear();
    window.removeEventListener("mousemove", trackPointer);
    window.removeEventListener("pointerdown", trackPointer);
    window.removeEventListener("pointerup", trackPointer);
    window.removeEventListener("lostpointercapture", refreshHit);
    document.removeEventListener("mouseleave", leave);
  });
  function closeReply(version: number, ...slots: (number | "expired")[]) {
    capturePointer(false);
    ipcRenderer.send("side-dive:close-reply", version, ...slots);
  }
  if (reply && answer) ipcRenderer.on("side-dive:reply", (_event, payload: ReplyOverlay | null, suspended?: boolean) => {
    reply.hidden = !payload;
    const changed = currentId !== payload?.id;
    currentId = payload?.id;
    if (changed) pendingPaint = payload?.zone ? payload.id : undefined;
    if (payload) {
      const { x, y, width, height } = payload.bounds;
      if (!payload.zone) Object.assign(reply.style, { left: x + "px", top: y + "px", maxWidth: width + "px", maxHeight: height + "px" });
      document.documentElement.lang = payload.en ? "en" : "zh-CN";
      answer.show(payload, automatic => automatic && payload.zone ? closeReply(payload.id, "expired") : closeReply(payload.id));
      const rect = reply.getBoundingClientRect();
      const box = answer.footprint;
      ipcRenderer.send("side-dive:overlay-rendered", "reply", payload.id,
        !!payload.text.trim() && onScreen(rect.left, rect.top, rect.right, rect.bottom),
        ...(box ? [[box.x, box.y, box.width, box.height]] : []));
      observePaint(payload.id);
    } else if (suspended) answer.suspend();
    else answer.clear();
    if (pointer) hit(...pointer);
  });
  ipcRenderer.on(
    "side-dive:marks",
    (_event, payload: { marks: (DisplayMark & { slot?: number })[]; x: number; y: number; en: boolean; version: number }) => {
      const { marks, x: ox, y: oy, en, version } = payload;
      hits = [];
      capturePointer(false);
      if (animation != null) cancelAnimationFrame(animation);
      const previousReplies = replies;
      replies = new Map();
      root.replaceChildren();
      const previous = ink;
      ink = new Map();
      const move = ([x, y]: Point): Point => [x - ox, y - oy];
      let shared: SVGSVGElement | undefined;
      let lastPaint: SVGGElement | undefined;
      let visibleReply = false;
      for (const [index, m] of marks.entries()) {
        const priorPaint = lastPaint;
        lastPaint = undefined;
        const regions = m.clip?.map(([a, b, w, h]): Box => [a - ox, b - oy, w, h]);
        let container = root;
        if (regions) {
          if (!regions.length) continue;
          // Include the label and its erase control in the same mask.
          container = document.createElement("div");
          const path = regions.map(([a, b, w, h]) => `M${a} ${b}h${w}v${h}h${-w}Z`).join(" ");
          Object.assign(container.style, { position: "absolute", inset: "0", clipPath: `path('${path}')` });
          root.append(container);
          shared = undefined;
        }
        const layer = shared ?? svg("svg", { class: "trace", width: "100%", height: "100%", "aria-hidden": "true" });
        if (!shared) container.append(layer);
        if (!regions) shared = layer;
        let [x, y, w, h] = m.rect;
        x -= ox;
        y -= oy;
        const points = m.points?.map(move);
        const cx = x + w / 2,
          cy = y + h / 2;
        let l = x - 6,
          t = y - 6,
          r = x + w + 6,
          b = y + h + 6;
        const color = m.color ?? (m.brush?.kind === "pen" ? "AccentColor" : "#ff383c");
        const thickness = m.thickness ?? (points ? 2 : 2.5);
        const group = svg("g", {
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "stroke-width": thickness,
          fill: m.fill ?? "none",
          stroke: m.stroke ?? color,
        });
        layer.append(group);
        if (m.kind === "point" || m.kind === "cursor") {
          const motion = index === marks.length - 1 ? m.motion : undefined;
          const dot = points?.at(-1) ?? [cx, cy];
          const [dx, dy] = dot;
          l = dx - 20;
          t = dy - 20;
          r = dx + 27;
          b = dy + 30;
          const hand = at(document.createElement("div"), dx - 8, dy - 8);
          hand.className = "hand";
          hand.style.rotate = (m.angle ?? 0) + "deg";
          const cursor = svg("svg", { width: 28, height: 28, viewBox: "-8 -8 28 28" });
          const silhouette = svg("g", { transform: "scale(1.04)" });
          silhouette.append(svg("path", {
            d: pointerPath(),
            stroke: "white",
            "stroke-width": 1.45,
            "vector-effect": "non-scaling-stroke",
            fill: "#173d38",
            "stroke-linejoin": "round",
          }));
          cursor.append(silhouette);
          const contact = m.contact;
          if ((m.ripples?.length || contact) && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
            const rings = (m.ripples ?? []).map(({ point, at }) => {
              const [cx, cy] = move(point);
              const ring = svg("circle", { cx, cy, fill: "none", stroke: "white" });
              layer.append(ring);
              return { ring, at };
            });
            const tick = () => {
              const now = performance.timeOrigin + performance.now();
              let live = false;
              if (contact) {
                const { start, release } = contact;
                const f = pressFrame(now, start, release);
                silhouette.setAttribute("transform", "matrix(" + f.matrix.join(" ") + ")");
                live = now < start + 50 || (release != null && now < Math.max(release, start + 50) + 200);
              }
              for (const { ring, at } of rings) {
                const phase = (now - at) / rippleTime;
                if (phase >= 1) {
                  ring.remove();
                  continue;
                }
                live = true;
                const f = rippleFrame(phase);
                ring.setAttribute("r", String(f.radius));
                ring.setAttribute("stroke-width", String(f.width));
                ring.setAttribute("opacity", String(f.opacity));
              }
              if (live) animation = requestAnimationFrame(tick);
            };
            tick();
          }
          hand.append(cursor);
          container.append(hand);
          if (motion && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
            const { duration } = motion;
            const held = !!m.points && contact?.release == null && contact != null;
            const segments = m.points
              ? (held ? liveDragSegments(m.points, m.speed, m.pauses) : dragSegments(m.points, m.speed))
              : [{ origin: motion.origin, end: [x + w / 2, y + h / 2] as Point, duration }];
            let elapsed = 0;
            const track: Keyframe[] = [];
            for (const segment of segments) {
              if (!segment.duration) continue;
              const [x0, y0] = move(segment.origin);
              const [x1, y1] = m.points ? move(segment.end) : [dx, dy];
              const frames = Math.ceil(held ? segment.duration / dragTickMS : segment.duration * 0.12);
              for (let i = track.length ? 1 : 0; i <= frames; i++) {
                const fraction = held ? Math.min(1, (i * dragTickMS) / segment.duration) : i / frames;
                const t = moveProgress(fraction, !!m.points);
                track.push({
                  offset: Math.min(1, (elapsed + segment.duration * fraction) / duration),
                  transform: `translate(${x0 + (x1 - x0) * t - dx}px,${y0 + (y1 - y0) * t - dy}px)`,
                });
              }
              elapsed += segment.duration;
            }
            // Repainting a clipped overlay must not restart an active drag.
            const delay = held && contact
              ? -clamp(0, performance.timeOrigin + performance.now() - contact.start, duration)
              : 0;
            hand.animate(track, { duration, delay, easing: "linear" });
          }
        } else if (m.kind === "box" || m.kind === "fill" || m.kind === "rect" || m.kind === "platter") {
          if (points) {
            l = x;
            t = y;
            r = x + w;
            b = y + h;
          }
          const plate = m.kind === "platter";
          const filled = m.kind === "fill" || plate;
          const lineWidth =
            points && !plate
              ? !m.stroke && (filled || m.fill)
                ? 0
                : Math.min(thickness, w / 2, h / 2)
              : thickness;
          const inset = points && !plate ? lineWidth / 2 : 0;
          group.append(
            svg("rect", {
              x: l + inset,
              y: t + inset,
              width: r - l - 2 * inset,
              height: b - t - 2 * inset,
              "stroke-width": lineWidth,
              rx: m.radius ?? (points ? 0 : 8),
              fill: m.fill ?? (filled && !(m.stroke && points && !plate) ? color : "none"),
              "fill-opacity": m.fill ? 1 : plate ? 0.36 : m.kind === "fill" ? 0.28 : 0,
              "stroke-opacity": m.stroke ? 1 : filled ? 0 : 1,
            }),
          );
        } else if (m.kind === "line" && points) {
          group.append(
            svg("line", { x1: points[0][0], y1: points[0][1], x2: points[1][0], y2: points[1][1] }),
          );
        } else if (m.kind === "arc") {
          const rx = w / 2,
            ry = h / 2;
          const from = m.angle ?? 0,
            sweep = Math.max(-359.99, Math.min(359.99, m.sweep ?? 180));
          const end = (angle: number) =>
            [cx + rx * Math.cos((angle * Math.PI) / 180), cy + ry * Math.sin((angle * Math.PI) / 180)].join(
              " ",
            );
          group.append(
            svg("path", {
              d: `M${end(from)} A${rx} ${ry} 0 ${Math.abs(sweep) > 180 ? 1 : 0} ${sweep >= 0 ? 1 : 0} ${end(from + sweep)}`,
            }),
          );
        } else if (m.kind === "ring") {
          const rx = points ? w / 2 : Math.max(w, h) / 2,
            ry = points ? h / 2 : rx;
          l = cx - rx;
          r = cx + rx;
          t = cy - ry;
          b = cy + ry;
          const lineWidth = points ? (m.fill && !m.stroke ? 0 : Math.min(thickness, rx, ry)) : thickness;
          const inset = points ? lineWidth / 2 : 0;
          group.append(svg("ellipse", { cx, cy, rx: rx - inset, ry: ry - inset, "stroke-width": lineWidth }));
        } else if (m.kind === "stroke" && points) {
          l = Math.min(...points.map((p) => p[0]));
          r = Math.max(...points.map((p) => p[0]));
          t = Math.min(...points.map((p) => p[1]));
          b = Math.max(...points.map((p) => p[1]));
          if (m.brush?.kind === "pen") {
            const { id, speed, height } = m.brush;
            ink.set(
              id,
              drawInkPath(
                group,
                { points, width: thickness, speed },
                {
                  width: innerWidth,
                  height: innerHeight,
                  surfaceHeight: height,
                  reveal: m.settled || matchMedia("(prefers-reduced-motion: reduce)").matches ? undefined : "reveal-" + id,
                  previous: previous.get(id),
                },
              ),
            );
          } else group.append(svg("polyline", { points: points.map((p) => p.join(",")).join(" ") }));
        } else if (m.kind === "arrow") {
          const [x1, y1] = points?.[0] ?? [clamp(15, cx - 74, innerWidth - 15), y < 100 ? cy + 72 : cy - 72];
          const [x2, y2] = points?.[1] ?? [cx, cy];
          const angle = Math.atan2(y2 - y1, x2 - x1);
          const edge = (a: number) => [x2 - 14 * Math.cos(a), y2 - 14 * Math.sin(a)].join(" ");
          group.append(
            svg("path", {
              d: `M${x1} ${y1} L${x2} ${y2} M${edge(angle - 0.52)} L${x2} ${y2} ${edge(angle + 0.52)}`,
            }),
          );
          l = Math.min(x1, x2);
          r = Math.max(x1, x2);
          t = Math.min(y1, y2);
          b = Math.max(y1, y2);
        }
        if (
          m.kind === "stroke" &&
          !m.settled &&
          !m.brush &&
          points &&
          m.speed !== "fast" &&
          !matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
          const path = group.firstElementChild as SVGPolylineElement;
          const length = path.getTotalLength();
          path.style.strokeDasharray = length + "";
          path.animate([{ strokeDashoffset: length }, { strokeDashoffset: 0 }], {
            duration: m.speed === "deliberate" ? 650 : 260,
            easing: "ease-out",
          });
        }
        if (m.kind === "cursor" || r < 0 || b < 0 || t > innerHeight || l > innerWidth) continue;
        const pad = thickness / 2;
        let visible = (m.kind === "point" || !!group.firstElementChild) &&
          onScreen(l - pad, t - pad, r + pad, b + pad, regions);
        if (m.label) {
          const inkText = m.brush?.kind === "text" ? m.brush : undefined;
          const standalone = m.kind === "note" && !!(m.textStyle || inkText);
          const surface = isDesktopReply(m);
          const id = m.replyId ?? index;
          const existing = surface ? previousReplies.get(id) : undefined;
          const label = existing?.host ?? document.createElement("div");
          label.classList.add("hint");
          let view: ReplyView | undefined;
          let backdrop: number | undefined;
          if (surface) {
            label.dataset.desktopText = "";
            view = existing ?? new ReplyView(label);
            replies.set(id, view);
            previousReplies.delete(id);
          } else if (standalone) {
            // Window drawings and explicit ink text retain their own paint.
            if (m.textStyle) label.dataset.style = m.textStyle;
            if (inkText) {
              label.style.fontSize = inkText.size + "px";
              label.style.fontWeight = "400";
              label.style.lineHeight = "1.08";
            }
            label.style.background = "transparent";
            label.style.boxShadow = "none";
            label.style.padding = "0";
            label.style.borderRadius = "0";
            label.style.maxWidth = "100%";
            if (m.color) label.style.color = color;
          } else if (m.kind === "note") {
            if (m.color) label.style.color = color;
            if (m.fill) label.style.backgroundColor = m.fill;
            if (m.stroke) label.style.border = `${m.thickness ?? 1}px solid ${m.stroke}`;
          }
          if (!view) label.textContent = m.label;
          container.append(label);
          view?.show({ id, text: m.label, en }, () => {
            const slot = m.slot ?? index;
            if (backdrop == null) closeReply(version, slot);
            else closeReply(version, slot, backdrop);
          });
          const size = label.getBoundingClientRect();
          const { width: labelWidth, height: labelHeight } = size;
          if (surface && priorPaint && isReplyBackdrop(marks[index - 1], m, size)) {
            backdrop = marks[index - 1].slot ?? index - 1;
            priorPaint.style.visibility = "hidden";
            hits.pop()?.close.remove();
          }
          const margin = surface ? 12 : standalone ? 0 : 6;
          const left = clamp(margin, standalone ? cx : cx - labelWidth / 2, innerWidth - labelWidth - margin);
          const top = clamp(
            margin,
            m.kind === "note" ? cy : b + labelHeight + 18 > innerHeight ? t - labelHeight - 9 : b + 9,
            innerHeight - labelHeight - margin,
          );
          at(label, left, top);
          const labelVisible = !!m.label.trim() && onScreen(left, top, left + labelWidth, top + labelHeight, regions);
          if (view) {
            visibleReply ||= labelVisible;
            continue;
          }
          visible ||= labelVisible;
          if (m.kind === "note") {
            l = left;
            t = top;
            r = l + labelWidth;
            b = t + labelHeight;
          } else {
            l = Math.min(l, left);
            r = Math.max(r, left + labelWidth);
            t = Math.min(t, top);
            b = Math.max(b, top + labelHeight);
          }
        }
        // The top left of a circle can fall outside the visible part of
        // its window. Keep its erase control inside the same mask.
        let left = clamp(2, l - 10, innerWidth - 21);
        let top = clamp(2, t - 10, innerHeight - 21);
        if (regions && (m.kind === "ring" || m.kind === "arc")) {
          let distance = Infinity;
          for (const [a, b0, width, height] of regions) {
            const x0 = Math.max(2, a), y0 = Math.max(2, b0);
            const x1 = Math.min(innerWidth - 2, a + width), y1 = Math.min(innerHeight - 2, b0 + height);
            if (x1 - x0 < 19 || y1 - y0 < 19 || x0 > r || y0 > b || x1 < l || y1 < t) continue;
            const x = clamp(x0, l - 10, x1 - 19), y = clamp(y0, t - 10, y1 - 19);
            const d = Math.hypot(x - (l - 10), y - (t - 10));
            if (d >= distance) continue;
            distance = d;
            left = x;
            top = y;
          }
        }
        const close = at(document.createElement("button"), left, top);
        close.textContent = "×";
        close.className = "remove";
        close.setAttribute("aria-label", en ? "Erase this drawing" : "擦除此标注");
        close.addEventListener("click", () => {
          capturePointer(false);
          ipcRenderer.send("side-dive:erase", version, m.slot ?? index);
        });
        container.append(close);
        hits.push({ clip: regions, close, hover: [l, t, r, b], visible });
        lastPaint = group;
      }
      for (const view of previousReplies.values()) view.clear();
      // Cursor-only updates are frequent and have no erase action. The
      // main process clears those immediately, without waiting for a report.
      if (marks.some(mark => mark.kind !== "cursor"))
        ipcRenderer.send("side-dive:overlay-rendered", visibleReply ? "desktop-reply" : "marks",
          version, visibleReply || hits.some(hit => hit.visible));
      if (pointer) hit(...pointer);
    },
  );
}

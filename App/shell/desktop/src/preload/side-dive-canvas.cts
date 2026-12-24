import type { CanvasPoint, CanvasView, CanvasAction, Drawing } from "../main/side-dive/canvas.js";
import { drawInkPath, svg, type InkPlayback } from "../main/side-dive/canvas-svg.js";
import { eraserWidth, labelPaint, markerOutline, penWidth } from "../main/side-dive/canvas-brush.js";
import {
  bounds,
  labelLayout,
  selectionHandles,
  selectionTarget,
  transformPath,
} from "../main/side-dive/canvas-selection.js";
const { ipcRenderer }: typeof import("electron") = require("electron");
const channel = "side-dive:canvas";
const $ = <T extends Element = HTMLButtonElement>(id: string) => document.getElementById(id) as unknown as T;
const icons = (en: boolean) =>
  ({
    select: [en ? "Select and move" : "选择和移动", "M4.4 3.5 20 10.8 14 12.6 18.2 18.3 14.7 20.8 10.5 15 7.2 20.1Z"],
    path: [en ? "Pen" : "画笔", "M4 19.8 5.2 14.9 16.6 3.5Q17.9 2.2 19.2 3.5L20.5 4.8Q21.8 6.1 20.5 7.4L9.1 18.8Z M14.3 5.8L18.2 9.7M5.5 15.1L8.9 18.5"],
    line: [en ? "Line" : "直线", "M6.2 17.8 17.8 6.2 M6.3 19.5a1.8 1.8 0 1 1-3.6 0a1.8 1.8 0 1 1 3.6 0M21.3 4.5a1.8 1.8 0 1 1-3.6 0a1.8 1.8 0 1 1 3.6 0"],
    arrow: [en ? "Arrow" : "箭头", "M4.2 19.8 19.5 4.5 M7.8 4.5H19.5V16.2"],
    box: [en ? "Rectangle" : "矩形", "M7 4.8H17Q21 4.8 21 8.8V15.2Q21 19.2 17 19.2H7Q3 19.2 3 15.2V8.8Q3 4.8 7 4.8Z"],
    oval: [en ? "Ellipse" : "椭圆", "M21 12a9 7.5 0 1 1-18 0a9 7.5 0 1 1 18 0Z"],
    text: [en ? "Text" : "文字", "M4.5 8V6Q4.5 4.5 6 4.5H18Q19.5 4.5 19.5 6V8M12 5V19.5M9 19.5H15"],
    erase: [
      en ? "Eraser" : "橡皮擦",
      "M4.1 12.4 12.6 3.9Q14.1 2.4 15.6 3.9L20 8.3Q21.5 9.8 20 11.3L11.7 19.6H8.2L4.1 15.5Q2.6 14 4.1 12.4ZM8.1 8.5 15.4 15.8M10 19.6H21",
    ],
    clear: [en ? "Clear canvas" : "清空画布", "M3.5 6.5H20.5M9 6V4.4Q9 3 10.5 3H13.5Q15 3 15 4.4V6M6 7 6.7 18Q6.9 21 9.4 21H14.6Q17.1 21 17.3 18L18 7M10 10.5 10.3 17M14 10.5 13.7 17"],
    new: [en ? "New canvas" : "新建画布", "M5 12H19M12 5V19"],
    undo: [en ? "Undo (⌘Z)" : "撤销 (⌘Z)", "M8.7 4.6 3.5 9.3 8.7 14 M4 9.3H14Q20.5 9.3 20.5 14.6Q20.5 19.2 14.6 19.2H12.5"],
    redo: [en ? "Redo (⇧⌘Z)" : "重做 (⇧⌘Z)", "M15.3 4.6 20.5 9.3 15.3 14 M20 9.3H10Q3.5 9.3 3.5 14.6Q3.5 19.2 9.4 19.2H11.5"],
  }) as const;

function polygon(points: CanvasPoint[]) {
  return "M" + points.map((p) => p.join(" ")).join(" L") + " Z";
}
function mask(id: string) {
  const node = svg("mask", { id, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: 1000, height: 625 });
  node.append(svg("rect", { width: 1000, height: 625, fill: "white", stroke: "none" }));
  return node;
}
function erasure(points: CanvasPoint[], width: number) {
  return svg("path", { d: markerOutline(points, width), fill: "black", stroke: "none" });
}
function layer(
  stroke: Drawing,
  paper?: string,
  motion?: { active: Map<number, InkPlayback>; previous?: InkPlayback },
) {
  const { points, kind, width = 3, fill = "none" } = stroke;
  const color = stroke.inkLabel
    ? labelPaint(stroke.color, stroke.background ?? paper)
    : (stroke.color ?? (stroke.speed ? "AccentColor" : "#1C405B"));
  const group = svg("g", {
    "data-id": stroke.id,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    fill,
    stroke: color,
    "stroke-width": width,
  });
  const [[x1, y1], [x2, y2] = [x1, y1]] = points;
  const left = Math.min(x1, x2),
    top = Math.min(y1, y2),
    w = Math.abs(x2 - x1),
    h = Math.abs(y2 - y1);
  const center = (x1 + x2) / 2,
    mid = (y1 + y2) / 2;
  if (kind === "path") {
    const played = drawInkPath(group, stroke, {
      width: 1000,
      height: 625,
      reveal: motion ? "reveal-" + stroke.id : undefined,
      previous: motion?.previous,
    });
    motion?.active.set(stroke.id, played);
  } else if (kind === "box") {
    group.append(svg("rect", { x: left, y: top, width: w, height: h, rx: stroke.cornerRadius ?? Math.min(w / 5, h / 5, 16) }));
  } else if (kind === "oval") {
    group.append(svg("ellipse", { cx: center, cy: mid, rx: w / 2, ry: h / 2 }));
  } else if (kind === "arrow" || kind === "line") {
    group.append(svg("line", { x1, y1, x2, y2 }));
    if (kind === "arrow") {
      const a = Math.atan2(y2 - y1, x2 - x1),
        size = Math.min(Math.hypot(x2 - x1, y2 - y1) * 0.44, 12 + width * 1.5);
      const tips = [a - 0.5, a + 0.5].map((t) =>
        [x2 - size * Math.cos(t), y2 - size * Math.sin(t)].join(","),
      );
      group.append(svg("polyline", { points: tips[0] + " " + x2 + "," + y2 + " " + tips[1], fill: "none" }));
    }
  }
  if (stroke.text) {
    const standalone = kind === "text";
    const { lines, size, x, y, w: labelWidth, h: labelHeight } = labelLayout(stroke);
    if (stroke.background != null) {
      const bg = stroke.background === "system" ? "Canvas" : stroke.background;
      group.append(
        svg("rect", {
          x,
          y,
          width: labelWidth,
          height: labelHeight,
          fill: bg,
          stroke: "none",
          opacity: stroke.background === "system" ? 0.92 : 1,
        }),
      );
    }
    lines.forEach((line, i) => {
      const tag = svg("text", {
        x: standalone ? x1 : center,
        y: mid + size * 0.34 + (i - (lines.length - 1) / 2) * (labelHeight / lines.length),
        fill: color,
        stroke: "none",
        "font-weight": stroke.inkLabel ? 400 : 520,
        "font-size": size,
        "text-anchor": standalone ? "start" : "middle",
      });
      tag.textContent = line;
      group.append(tag);
    });
  }
  // Keep the visual stroke fine while allowing an imprecise press on a
  // high-density display. Children are always our own generated SVG primitives.
  if (stroke.id !== 0) {
    for (const shape of Array.from(group.children)) {
      if (shape.tagName === "text" || shape.tagName === "mask") continue;
      const hit = shape.cloneNode(false) as SVGElement;
      hit.removeAttribute("mask");
      hit.setAttribute("stroke", "transparent");
      hit.setAttribute("fill", "none");
      hit.setAttribute("stroke-width", String(Math.max(17, width + 8)));
      hit.setAttribute("pointer-events", "stroke");
      group.prepend(hit);
    }
  }
  if (stroke.masks?.length) {
    const id = "clip-" + stroke.id;
    const clip = mask(id);
    for (const m of stroke.masks) {
      if (m.eraseWidth) clip.append(erasure(m.points, m.eraseWidth));
      else
        clip.append(
          svg("path", {
            d: (m.outside ? "" : "M0 0 H1000 V625 H0 Z ") + polygon(m.points),
            "fill-rule": "evenodd",
            fill: "black",
            stroke: "none",
          }),
        );
    }
    group.append(clip);
    group.setAttribute("mask", "url(#" + id + ")");
  }
  return group;
}

window.addEventListener("DOMContentLoaded", () => {
  const surface = $<SVGSVGElement>("screen"),
    content = $<SVGGElement>("content"),
    temp = $<SVGGElement>("working"),
    outline = $<SVGGElement>("selected");
  // Report the rendered paper, excluding the title bar, margins and toolbar.
  const layout = new ResizeObserver(() => {
    const { x, y, width, height } = surface.getBoundingClientRect();
    ipcRenderer.send(channel + ":paper", [innerWidth, innerHeight, x, y, width, height]);
  });
  layout.observe(document.documentElement);
  layout.observe(surface);
  const color = $<HTMLInputElement>("color"),
    width = $<HTMLInputElement>("width"),
    bg = $<HTMLInputElement>("bg"),
    picker = $<HTMLSelectElement>("canvases"),
    label = $<HTMLInputElement>("label");
  const tools = ["select", "path", "line", "arrow", "box", "oval", "text", "erase"] as const;
  type Tool = (typeof tools)[number];
  let tool: Tool = "path",
    state: CanvasView | undefined,
    selected: number | undefined,
    typing: CanvasPoint | undefined;
  let gesture:
    | { pointer: number; points: CanvasPoint[]; times: number[]; kind: Tool; version: number; move?: Drawing }
    | undefined;
  const remembered = { path: penWidth, erase: eraserWidth, shape: Number(width.value) };
  const brush = (k: Tool) => (k === "path" || k === "erase" ? k : "shape");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let active = new Map<number, InkPlayback>();
  let timer: number | undefined;
  function send(action: CanvasAction, version = state?.version) {
    if (version != null) ipcRenderer.send(channel, { version, action });
  }
  function point(event: PointerEvent): CanvasPoint {
    const r = surface.getBoundingClientRect();
    return [
      Math.round(Math.min(1000, Math.max(0, (1000 * (event.clientX - r.left)) / r.width))),
      Math.round(Math.min(625, Math.max(0, (625 * (event.clientY - r.top)) / r.height))),
    ];
  }
  function showOutline(points: CanvasPoint[], handles = true) {
    const path = svg("path", {
      d: "M" + points.map((p) => p.join(" ")).join(" L"),
      fill: "none",
      stroke: "white",
      "stroke-width": 1,
      "stroke-linejoin": "round",
    });
    const ants = path.cloneNode(false) as SVGPathElement;
    ants.setAttribute("stroke", "black");
    ants.setAttribute("stroke-dasharray", "4 4");
    outline.replaceChildren(path, ants);
    if (!reducedMotion.matches)
      ants.animate([{ strokeDashoffset: "0" }, { strokeDashoffset: "-8" }], {
        duration: 500,
        iterations: Infinity,
      });
    if (handles)
      for (const { x, y, size } of selectionHandles(bounds(points))) {
        outline.append(
          svg("rect", {
            x: x - size / 2,
            y: y - size / 2,
            width: size,
            height: size,
            stroke: "black",
            fill: "white",
          }),
        );
      }
  }
  function pick(id?: number) {
    selected = id;
    outline.replaceChildren();
    if (!id) {
      if (state?.selection) showOutline(state.selection);
      return;
    }
    const node = content.querySelector<SVGGElement>('g[data-id="' + id + '"]');
    if (!node) {
      selected = undefined;
      return;
    }
    const rect = node.getBBox();
    outline.append(
      svg("rect", {
        x: rect.x - 6,
        y: rect.y - 6,
        width: rect.width + 12,
        height: rect.height + 12,
        rx: 7,
        stroke: "var(--selection)",
        fill: "none",
        "stroke-width": 1.75,
        "stroke-dasharray": "6 4",
      }),
    );
  }
  function choose(name: Tool) {
    tool = name;
    surface.dataset.tool = tool;
    width.min = tool === "path" ? "4" : "1";
    width.max = tool === "path" ? "9" : tool === "erase" ? "4096" : "16";
    width.step = tool === "path" ? "0.01" : "1";
    width.value = String(remembered[brush(tool)]);
    tools.forEach((k) => $(k).setAttribute("aria-pressed", String(k === name)));
    pick();
  }
  function title(el: Element, value: string) {
    el.setAttribute("title", value);
    el.setAttribute("aria-label", value);
  }
  function reset() {
    if (gesture?.move)
      content.querySelector('g[data-id="' + gesture.move.id + '"]')?.removeAttribute("transform");
    gesture = undefined;
    content.removeAttribute("mask");
    temp.replaceChildren();
  }
  width.oninput = () => {
    remembered[brush(tool)] = Number(width.value);
  };
  function display(v: CanvasView, message?: string) {
    const first = !state;
    const previous = state;
    state = v;
    if (first) {
      document.documentElement.lang = v.en ? "en" : "zh-CN";
      for (const [key, [name, path]] of Object.entries(icons(v.en))) {
        const icon = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
        icon.append(svg("path", { d: path }));
        title($(key), name);
        $(key).append(icon);
      }
      title(color, v.en ? "Ink color" : "画笔颜色");
      title(width, v.en ? "Stroke width" : "线条粗细");
      title(bg, v.en ? "Paper color" : "画布颜色");
      title(picker, v.en ? "Switch canvas" : "切换画布");
      title(surface, v.en ? "Drawing area" : "绘图区");
      title(label, v.en ? "Text on the canvas" : "画布文字");
      title($("tools"), v.en ? "Drawing tools" : "绘图工具");
      choose("path");
    }
    document.title = "SideDive · " + v.title;
    picker.replaceChildren(...v.list.map((p) => new Option(p.title, String(p.id), false, p.id === v.id)));
    bg.value = v.color;
    $<HTMLElement>("paper").style.backgroundColor = v.color;
    $("undo").disabled = !v.undo;
    $("redo").disabled = !v.redo;
    $("clear").disabled = !v.strokes.length && v.color === "#ffffff";
    const samePage = previous?.id === v.id;
    if (!samePage || previous?.version !== v.version) {
      reset();
      const old = new Map(samePage ? previous.strokes.map((s) => [s.id, s]) : []);
      const playing = active;
      active = new Map();
      content.replaceChildren(
        ...v.strokes.map((s) => {
          const prior = old.get(s.id);
          const added = samePage && !prior;
          // Keep playing other pens when the page receives a new stroke,
          // and only extend the played distance on an actual continuation.
          const resume =
            prior &&
            playing.has(s.id) &&
            prior.points.every(([x, y], i) => s.points[i]?.[0] === x && s.points[i]?.[1] === y)
              ? playing.get(s.id)
              : undefined;
          const animate = s.speed && !reducedMotion.matches && (resume || (added && !previous?.preview));
          const el = layer(s, v.color, animate ? { active, previous: resume } : undefined);
          if (added && !s.speed) el.classList.add("arrive");
          return el;
        }),
      );
      pick(v.selection ? undefined : selected);
    }
    if (!gesture && (previous?.preview || v.preview)) {
      temp.replaceChildren(...(v.preview?.strokes.map((s) => layer(s, v.color)) ?? []));
      if (v.preview?.trace) showOutline(v.preview.trace, false);
      else pick(selected);
    }
    if (message) {
      const notice = $("notice");
      notice.textContent = message;
      notice.hidden = false;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => (notice.hidden = true), 2600);
    }
  }
  for (const k of tools) $(k).onclick = () => choose(k);
  for (const op of ["new", "clear", "undo", "redo"] as const) $(op).onclick = () => send({ op });
  bg.onchange = () => send({ op: "paper", color: bg.value });
  picker.onchange = () => send({ op: "show", id: Number(picker.value) });
  function finishText(commit: boolean) {
    const p = typing;
    typing = undefined;
    label.hidden = true;
    const text = label.value.trim();
    if (commit && p && text)
      send({ op: "ink", kind: "text", color: color.value, text, size: 24, points: [p] });
    label.value = "";
  }
  label.onblur = () => finishText(true);
  label.onkeydown = (e) => {
    if (!e.isComposing && (e.key === "Escape" || e.key === "Enter")) {
      e.preventDefault();
      e.stopPropagation();
      finishText(e.key === "Enter");
    }
  };
  surface.addEventListener("pointerdown", (e) => {
    if (!state || gesture || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    send({ op: "interrupt" });
    if (typing) finishText(true);
    const p = point(e);
    const id = Number((e.target as Element).closest("[data-id]")?.getAttribute("data-id") ?? 0);
    const stroke = state.strokes.find((s) => s.id === id);
    if (tool === "text") {
      typing = p;
      label.style.left = Math.min(77, p[0] / 10) + "%";
      label.style.top = Math.min(96, Math.max(4, (p[1] * 100) / 625)) + "%";
      label.style.width = Math.min(250, surface.clientWidth * (1 - Math.min(0.77, p[0] / 1000))) + "px";
      label.hidden = false;
      label.focus();
      return;
    }
    if (tool === "select") {
      pick(state.selection ? undefined : stroke?.id);
    }
    gesture = {
      pointer: e.pointerId,
      kind: tool,
      points: [p],
      times: [e.timeStamp],
      version: state.version,
      move: tool === "select" && !state.selection ? stroke : undefined,
    };
    surface.setPointerCapture(e.pointerId);
  });
  function update(e: PointerEvent, last: boolean) {
    if (!gesture || e.pointerId !== gesture.pointer) return;
    const { points, kind, move, version } = gesture;
    const p = point(e),
      from = points[0],
      prev = points.at(-1)!;
    if (kind === "select" && move) {
      const transform = "translate(" + (p[0] - from[0]) + " " + (p[1] - from[1]) + ")";
      content.querySelector('g[data-id="' + move.id + '"]')?.setAttribute("transform", transform);
      outline.firstElementChild?.setAttribute("transform", transform);
      if (last) {
        reset();
        pick(move.id);
        if (p[0] !== from[0] || p[1] !== from[1]) send({ op: "move", id: move.id, from, to: p }, version);
      }
      return;
    }
    if (kind === "text") return;
    if (kind === "path" || kind === "erase" || kind === "select") {
      if (points.length >= 2047) {
        gesture.points = points.filter((_, i) => i % 2 === 0);
        gesture.times = gesture.times.filter((_, i) => i % 2 === 0);
      }
      if (!last && Math.hypot(p[0] - prev[0], p[1] - prev[1]) < 1.3) return;
      gesture.points.push(p);
      gesture.times.push(Math.max(e.timeStamp, gesture.times.at(-1)!));
    } else gesture.points = [from, p];
    if (kind === "select") {
      const region = state?.selection;
      const to = region && selectionTarget(region, from, p);
      if (last) {
        const path = gesture.points;
        reset();
        pick();
        if (to) {
          if (p[0] !== from[0] || p[1] !== from[1]) send({ op: "select", points: [from, p] }, version);
        } else if (path.length >= 3 && bounds(path).w >= 1 && bounds(path).h >= 1)
          send(
            { op: "select", points: p[0] === from[0] && p[1] === from[1] ? path : [...path, from] },
            version,
          );
        else if (region) send({ op: "select", points: [] }, version);
      } else if (region && to) showOutline(transformPath(region, bounds(region), to));
      else showOutline(gesture.points, false);
      return;
    }
    if (kind === "erase") {
      const path = gesture.points,
        size = Number(width.value);
      if (last) {
        reset();
        send({ op: "scrub", points: path, width: size }, version);
      } else {
        const clip = mask("scrubbing");
        clip.append(erasure(path, size));
        temp.replaceChildren(clip);
        content.setAttribute("mask", "url(#scrubbing)");
      }
      return;
    }
    const shape: Drawing = {
      op: "ink",
      id: 0,
      kind,
      points: gesture.points,
      color: color.value,
      width: Number(width.value),
      ...(kind === "path" ? { times: gesture.times.map((t) => t - gesture!.times[0]) } : {}),
    };
    if (last) {
      reset();
      if (kind !== "path" && Math.hypot(p[0] - from[0], p[1] - from[1]) < 2) return;
      const { id: _, ...ink } = shape;
      send(ink, version);
    } else temp.replaceChildren(layer(shape));
  }
  surface.addEventListener("pointermove", (e) => {
    if (gesture?.kind === "path" || gesture?.kind === "erase" || gesture?.kind === "select") {
      const coalesced = e.getCoalescedEvents?.();
      if (coalesced?.length) {
        for (const point of coalesced) update(point, false);
        return;
      }
    }
    update(e, false);
  });
  surface.addEventListener("pointerup", (e) => update(e, true));
  surface.addEventListener("pointercancel", () => {
    reset();
    pick(selected);
  });
  window.addEventListener("keydown", (e) => {
    if (e.isComposing || typing || !state) return;
    const key = e.key.toLowerCase();
    if (e.key === "Escape") {
      reset();
      pick();
      if (state.selection) send({ op: "select", points: [] });
      return;
    }
    if ((selected || state.selection) && (key === "backspace" || key === "delete")) {
      e.preventDefault();
      send(selected ? { op: "erase", id: selected } : { op: "deleteSelection" });
      return;
    }
    if (!e.metaKey && !e.ctrlKey) return;
    if (key === "z") {
      e.preventDefault();
      send({ op: e.shiftKey ? "redo" : "undo" });
    }
    if ((key === "x" || key === "c") && (selected || state.selection)) {
      e.preventDefault();
      send({ op: key === "x" ? "cut" : "copy", id: selected });
    }
    if (key === "v" && state.paste) {
      e.preventDefault();
      send({ op: "paste" });
    }
  });
  ipcRenderer.on(channel, (_ev, view: CanvasView, message?: string) => display(view, message));
});

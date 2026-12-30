import type { Rectangle } from "electron";

export const replyWidth = 354;
export const replyTwoLines = 88;
export type Origin = { x: number; y: number };
// Local DIP in a single marks window. The launcher is its visible surface,
// not the large transparent window that contains the editor.
export type ReplyZone = { area: Rectangle; panel?: Rectangle; anchor?: Origin; editor?: Rectangle };

const gap = 12;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

type Region = { l: number; t: number; r: number; b: number };
function outside({ l, t, r, b }: Region, box: Rectangle): Region[] {
  return [
    { l: Math.max(l, box.x + box.width + gap), t, r, b },
    { l, t, r: Math.min(r, box.x - gap), b },
    { l, t: Math.max(t, box.y + box.height + gap), r, b },
    { l, t, r, b: Math.min(b, box.y - gap) },
  ];
}

function regions({ area, panel }: ReplyZone) {
  const pad = Math.min(gap, Math.floor(Math.min(area.width, area.height) / 12));
  const l = area.x + pad, t = area.y + pad;
  const r = area.x + area.width - pad, b = area.y + area.height - pad;
  const whole = { l, t, r, b };
  if (!panel || panel.x >= r || panel.y >= b || panel.x + panel.width <= l || panel.y + panel.height <= t)
    return { whole, free: [whole] };
  return { whole, free: outside(whole, panel) };
}

export function replyLimits(zone: ReplyZone) {
  const { whole, free } = regions(zone);
  const width = Math.max(1, Math.min(replyWidth, whole.r - whole.l));
  const fits = free.filter(r => r.r - r.l >= width && r.b - r.t >= 64);
  const space = fits.length ? fits : free.filter(r => r.r > r.l && r.b - r.t >= 64);
  if (!space.length) return { width, height: Math.max(1, whole.b - whole.t) };
  const available = Math.min(width, Math.max(...space.map(r => r.r - r.l)));
  const height = Math.max(...space.filter(r => r.r - r.l >= available).map(r => r.b - r.t));
  // Tail content stays immediately accessible without an animation queue.
  return { width: available, height: Math.min(40 + 10 * 24, height) };
}

// Project the *previous corrected point* onto each feasible region. The
// nearest projection is the minimum translation needed for the entire card.
export function placeReply(zone: ReplyZone, width: number, height: number, lock?: Origin): Origin {
  const { whole, free } = regions(zone);
  const preferred = lock ?? zone.anchor;
  const panel = zone.panel ?? zone.area;
  const project = (r: typeof whole, p: Origin) => ({
    x: clamp(Math.round(p.x), r.l, r.r - width),
    y: clamp(Math.round(p.y), r.t, r.b - height),
  });
  let point: Origin | undefined, distance = Infinity;
  for (const [index, r] of free.entries()) {
    if (r.r - r.l < width || r.b - r.t < height) continue;
    if (!preferred) {
      if (index === 0) point = project(r, { x: r.l, y: panel.y });
      else if (index === 1) point = project(r, { x: r.r - width, y: panel.y });
      else point = project(r, { x: panel.x + (panel.width - width) / 2, y: index === 2 ? r.t : r.b - height });
      break;
    }
    const next = project(r, preferred);
    const d = Math.hypot(next.x - preferred.x, next.y - preferred.y);
    if (d < distance) { point = next; distance = d; }
  }
  const start = point ?? project(whole, preferred ?? panel);
  const editor = zone.editor;
  if (!editor) return start;

  // Preserve the measured size and lock. Never switch displays or push
  // the card over the launcher to clear a focused text field.
  const avoid = (box: Rectangle) => {
    if (start.x >= box.x + box.width || start.y >= box.y + box.height ||
        start.x + width <= box.x || start.y + height <= box.y) return start;
    let best: Origin | undefined, cost = Infinity;
    for (const rect of free.flatMap(r => outside(r, box))) {
      if (rect.r - rect.l < width || rect.b - rect.t < height) continue;
      const next = project(rect, start);
      const d = Math.hypot(next.x - start.x, next.y - start.y);
      if (d < cost) { best = next; cost = d; }
    }
    return best;
  };
  // A full-window editor has no outside margin. Prefer leaving its
  // opening lines clear without reading the document or cursor selection.
  return avoid(editor) ?? avoid({ ...editor, y: Math.max(editor.y, whole.t), height: Math.min(editor.height, 144) }) ?? start;
}

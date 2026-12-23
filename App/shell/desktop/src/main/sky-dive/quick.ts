import type { Control, Point, Step, View } from "./contract.js";

export interface Anchor {
  app: string;
  window: number;
  pid: number;
  role: string;
  title: string;
}
function visible(v: View, index: string) {
  const box = v.elements[index];
  if (!box) return false;
  const [x, y, w, h] = box;
  return x >= 0 && y >= 0 && x + w <= v.rect[2] + 1 && y + h <= v.rect[3] + 1;
}
export function anchor(v: View, step: Step): Anchor | undefined {
  const control = "index" in step && step.index ? v.controls?.[step.index] : undefined;
  return control
    ? { app: v.app, window: v.window, pid: v.pid, role: control.role, title: control.title }
    : undefined;
}

// Mouse commands use normalized window coordinates. Expose the same frame's
// matching AX indices in that system, including items which cannot be pressed.
// The model still selects both endpoints. Do not snap to nearby controls.
export function dragLandmarks(v: View) {
  if (!v.image) return;
  const [, , width, height] = v.rect;
  if (!(width > 0 && height > 0 && Number.isFinite(width + height))) return;
  const rows: number[][] = [];
  for (const [id, rect] of Object.entries(v.elements)) {
    if (rows.length >= 96) break;
    if (!/^\d+$/u.test(id) || !Number.isSafeInteger(Number(id)) || v.controls?.[id]?.disabled) continue;
    const [x,y,w,h] = rect;
    if (!rect.every(Number.isFinite) || x<0 || y<0 || w<5 || h<5 ||
        x+w>width+0.5 || y+h>height+0.5 || w*h>=width*height*0.8) continue;
    const unit = (n: number, base: number) => Math.round(n * 1000 / base);
    rows.push([Number(id),unit(x+w/2,width),unit(y+h/2,height),unit(w,width),unit(h,height)]);
  }
  if (!rows.length) return;
  return {
    axes: "Normalized to the full window, 0 to 1000. Each row is [tree index,centerX,centerY,width,height].",
    rows,
  };
}

// Element geometry is in local points and can include clipped or offscreen
// scroll views. Use the same axes as the accompanying instruction.
export function scrollGeometry(v: View, picture?: Point) {
  if (!v.scrollBars) return;
  const [, , width, height] = v.rect;
  const clamp = (n: number, limit: number, axis: 0 | 1) => {
    const size = picture?.[axis] ?? 1000;
    return Math.max(0, Math.min(size - 1, Math.round(n / limit * size)));
  };
  const bars = [];
  for (const [index, bar] of Object.entries(v.scrollBars)) {
    const rail = v.elements[index];
    if (!rail || !bar.thumb) continue;
    const [l,t,w,h]=rail;
    const [x,y,a,b]=bar.thumb;
    const left=Math.max(0,l), top=Math.max(0,t), right=Math.min(width,l+w), bottom=Math.min(height,t+h);
    if (left >= right || top >= bottom || x<left || y<top || x+a>right || y+b>bottom) continue;
    const u=clamp(x+a/2,width,0), q=clamp(y+b/2,height,1);
    bars.push({
      index, axis:bar.vertical?"vertical":"horizontal",value:bar.value,thumbCenter:[u,q],
      trackStart:bar.vertical?[u,clamp(top+1,height,1)]:[clamp(left+1,width,0),q],
      trackEnd:bar.vertical?[u,clamp(bottom-1,height,1)]:[clamp(right-1,width,0),q],
    });
  }
  return bars.length?bars:undefined;
}

export function compactTree(view: View, picture?: Point) {
  // Action text may contain only a delta. Keep current AX values beside
  // the original control tuples, keyed by this observation's indices.
  let toggleStates: Record<string, number> | undefined;
  // An open system menu floats outside the window image. Put its commands
  // before the long tail of document controls even in delta observations.
  const entries = Object.entries(view.controls ?? {});
  const visibleMenu = ([, c]: [string, Control]) => c.role === "AXMenuItem" && !!c.menu;
  const menu = entries.filter(visibleMenu);
  const ordered = menu.length ? [...menu, ...entries.filter((e) => !visibleMenu(e))] : entries;
  const items = ordered
    .slice(0, 170)
    .map(([index, c]: [string, Control]) => {
      const state = c.toggleState;
      if (c.role === "AXCheckBox" && (state === 0 || state === 1 || state === 2)) {
        (toggleStates ??= {})[index] = state;
      }
      return [
        index,
        c.role,
        c.title,
        ...(c.disabled ? ["disabled"] : []),
        ...(c.role === "AXMenuItem" && c.menu
          ? [{ menu: c.menu, shortcut: c.shortcut, checked: c.marked }]
          : []),
      ];
    });
  const tree = view.text
    .split("\n")
    .filter((line) => !/^(?:App=|Observation ID=|Window ID=)/.test(line))
    .map((line) =>
      line
        .replace(/^(Window: .*?)\. Screenshot: .+$/u, "$1")
        .replace(/ ScreenshotFrame: x=-?[0-9.]+, y=-?[0-9.]+, w=[0-9.]+, h=[0-9.]+/g, "")
        .trimEnd(),
    )
    .join("\n")
    .slice(0, 16000);
  // A streamed result may replace a view or renumber controls. Only echo
  // an index from this exact observation and the list the model will see.
  const focus = view.liveFocus;
  const keyboardFocus = focus && !menu.length && focus.app === view.app && focus.pid === view.pid &&
    focus.targetWindowID === view.window && focus.observationID === view.observation &&
    visible(view, focus.index) && items.some(([i, role]) => i === focus.index && role === focus.role)
    ? { index: focus.index, role: focus.role } : undefined;
  const savePanel = keyboardFocus && keyboardFocus.role === "AXTextField" &&
    view.liveSheet?.length === 2 && view.liveSheet[0] === view.window &&
    view.saveNameIndex === keyboardFocus.index && view.controls?.[keyboardFocus.index]?.disabled === false
    ? { filenameIndex: keyboardFocus.index }
    : undefined;
  const scrollBars=scrollGeometry(view, picture);
  return {
    controls: items,
    tree,
    // These are current native surfaces, even when the capture shows
    // only the document underneath. Do not send private window numbers.
    ...(menu.length
      ? { openMenu: true as const, controlScope: "Menu is already open outside the document picture. Its current commands are the AXMenuItem indices." }
      : view.liveSheet
        ? { activeSheet: true as const, controlScope: "Only the top sheet is active. The underlying document is unavailable until it closes." }
        : {}),
    ...(keyboardFocus ? { keyboardFocus } : {}),
    ...(savePanel ? { savePanel } : {}),
    ...(toggleStates ? { toggleStates } : {}),
    ...(view.visibleText ? {visibleText: view.visibleText} : {}),
    ...(scrollBars ? {scrollBars} : {}),
  };
}

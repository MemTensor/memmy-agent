import type { Box, View } from "./contract.js";
import type { Request } from "./model-protocol.js";

// This is a projection for inference only. Dispatch, identity checks and
// readback must continue to use the original observation and its indices.
function intersect([x, y, w, h]: Box, [l, t, a, b]: Box): Box {
  const left = Math.max(x, l), top = Math.max(y, t);
  return [left, top, Math.max(0, Math.min(x + w, l + a) - left),
    Math.max(0, Math.min(y + h, t + b) - top)];
}

const viewportRoles = new Set(["AXScrollArea", "AXTable", "AXOutline", "AXList", "AXWebArea"]);

export function projectWindow(view: View): View {
  const [, , width, height] = view.rect;
  // A native menu may extend beyond the captured window, and an attached
  // sheet is a distinct interactive surface. Keep their native bindings.
  if (!view.controls || !Object.keys(view.controls).length || view.liveSheet || !(width > 0 && height > 0) ||
      Object.values(view.controls).some(c => c.role === "AXMenuItem" && c.menu)) return view;

  const bounds: Box = [0, 0, width, height];
  const regions = new Map<string, Box>();
  const stack: { indent: number; box: Box }[] = [];
  const lines = view.text.split("\n");
  // The native tree indents children. A row may be inside the window but
  // above a scrolled pane. Delta observations need not include the parent.
  const ids = lines.map(line => {
    const row = /^([\t ]*)(\d+)(?:\s|$)/u.exec(line);
    if (!row) return;
    const [, indent, id] = row;
    while (stack.length && stack[stack.length - 1].indent >= indent.length) stack.pop();
    const parent = stack.at(-1)?.box ?? bounds;
    const box = view.elements[id];
    regions.set(id, parent);
    if (box && viewportRoles.has(view.controls?.[id]?.role ?? ""))
      stack.push({ indent: indent.length, box: intersect(parent, box) });
    return id;
  });
  const visible = (id: string) => {
    const box = view.elements[id];
    if (!box) return false;
    const [x, y, w, h] = box;
    const [l, t, a, b] = intersect(regions.get(id) ?? bounds, box);
    if (a <= 0 || b <= 0) return false;
    // Long editors and containers may extend far beyond their viewport.
    // Their visible excerpt or scroll area still helps choose the next step.
    if (view.visibleText?.index === id || view.liveFocus?.index === id ||
        viewportRoles.has(view.controls?.[id]?.role ?? "")) return true;
    return x + w / 2 >= l && x + w / 2 < l + a && y + h / 2 >= t && y + h / 2 < t + b;
  };
  const elements = Object.fromEntries(Object.entries(view.elements).filter(([id]) => visible(id)));
  const controls = Object.fromEntries(Object.entries(view.controls)
    .filter(([id, c]) => elements[id] || (!view.elements[id] && c.role === "AXMenuBarItem")));
  const scrollBars = view.scrollBars && Object.fromEntries(Object.entries(view.scrollBars).filter(([id]) => elements[id]));
  const text = lines.filter((line, i) => {
    const id = ids[i];
    if (id) return !!elements[id] || !!controls[id];
    // Never reintroduce clipped handles via the AX summary at the tail.
    return /^(?:Window: |Available windows[ :(]|- window_id=|Selected text: )/u.test(line);
  }).join("\n");
  return {
    ...view, elements, controls, scrollBars, text,
    visibleText: view.visibleText && elements[view.visibleText.index] ? view.visibleText : undefined,
  };
}

// An auto-hidden scroller often reports a position without a draggable
// thumb. Supply that boundary evidence without inventing a drag location.
export function scrollPositions(view: View) {
  if (view.liveSheet || !view.scrollBars || Object.values(view.controls ?? {}).some(c => c.role === "AXMenuItem" && c.menu))
    return;
  const positions = Object.entries(view.scrollBars)
    .filter(([index, bar]) => !bar.thumb && view.elements[index])
    .map(([index, bar]) => ({ index, axis: bar.vertical ? "vertical" : "horizontal", value: bar.value }));
  return positions.length ? positions : undefined;
}

// A client receipt summarizes local input only. It never copies entered
// text, private native handles or the arguments of a speculative command.
export function clientContext(
  r: Request, displayTime: number | undefined, continuing: boolean, receiptRttSeconds?: number,
) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-");
  const commands = r.recentCommands?.filter(c => c.receipt.dispatch === "sent").slice(-10)
    .map(({ id, timestamp, command, window, receipt }) =>
      JSON.stringify([id, timestamp / 1e6, command.op, window,
        command.op === "scroll" ? command.direction : undefined,
        receipt.text_effect === "matched" || receipt.text_effect === "mismatch" ? receipt.text_effect : undefined])).join("\n");
  // The clock used for a capture ID is not the presentation clock.
  // Model generation time is not a measurement of the network RTT.
  const metadata = [
    "Date: " + date,
    "Time: " + now.toTimeString().slice(0, 8),
    "Monotonic time: " + (Number(process.hrtime.bigint()) / 1e9).toFixed(3),
    "Frame time: " + (displayTime ?? "unavailable"),
    "Round-trip time: " + (receiptRttSeconds != null && Number.isFinite(receiptRttSeconds) && receiptRttSeconds >= 0
      ? receiptRttSeconds.toFixed(3) : "unavailable"),
    "Held modifiers: " + (r.view?.frame?.keysDown === false ? "none" : "unavailable"),
    "Confirmed commands:\n" + (commands || "none"),
  ].join("\n");
  return {
    metadata,
    audio: r.micActive == null ? undefined : r.micActive ? "Audio input active." : "Audio input inactive.",
    custom: r.preferences.instructions
      ? "\n\nUser's custom instructions:\n" + r.preferences.instructions : undefined,
    // A retained turn gets the task again as context, never a second user
    // event. Full requests already contain it in the submission itself.
    goal: continuing ? r.instruction : undefined,
  };
}

// Keep a margin for command syntax, media descriptors and tool framing in
// the realtime provider's 280000-byte envelope. Never truncate the request,
// a receipt, user preferences, the work state or another window's source
// material. Over budget after compaction still fails at the transport.
export function serializeObservation(
  data: { inputKind: string; window?: { tree?: string } },
  history: unknown[] | undefined,
  withCurrentImage: boolean,
) {
  const encode = (current: typeof data, events?: unknown[]) => JSON.stringify(
    events ? { inputKind: current.inputKind, history: events, observation: current } : current,
  );
  const full = encode(data, history);
  if (Buffer.byteLength(full) <= 250_000) return full;
  const compact = history?.map(event => {
    if (!event || typeof event !== "object" || !("kind" in event)) return event;
    if (event.kind === "observation") return { ...event, tree: undefined };
    // The same operations and command IDs are already in actions and results.
    if (event.kind === "command_result") return { ...event, recentCommands: undefined };
    return event;
  });
  const reduced = encode(data, compact);
  if (!withCurrentImage || !data.window?.tree || Buffer.byteLength(reduced) <= 250_000) return reduced;
  // Do not cut a row or an editor value in half. The current image and the
  // structured controls remain available, including focus and visibleText.
  const window = {
    ...data.window,
    tree: data.window.tree.split("\n").filter(s => /^(?:Window: |Available windows[ :(]|- window_id=)/u.test(s)).join("\n"),
    treeOmitted: true,
  };
  return encode({ ...data, window }, compact);
}

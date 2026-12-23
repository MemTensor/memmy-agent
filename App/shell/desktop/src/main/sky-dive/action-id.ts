import { keyIdentity } from "./system-key.js";
import type { Step, View } from "./contract.js";

// Don't let a planner change the spelling or addressing mode of a
// previously dispatched action to bypass the per-instruction replay guard.
export function actionId(s: Step, v: View): string {
  const target = (id: string) => {
    const item = v.controls?.[id];
    // AppKit numbers visible menu commands anew for each observation.
    // Two menus can have item 42, and an item can move when the document
    // changes. The path and title identify the command across both cases.
    if (item?.title.trim()) {
      if (item.role === "AXMenuItem" && item.menu?.trim()) return [item.role, item.menu, item.title];
      if (item.role === "AXMenuBarItem") return [item.role, item.title];
    }
    const rect = v.elements[id];
    return rect ? [item?.role, item?.title, ...rect.map(Math.round)] : id;
  };
  const prefix = [v.app, v.pid, v.window];
  if (s.op === "click") {
    let at: unknown;
    if (s.index) at = target(s.index);
    else if (s.x != null && s.y != null) {
      const x = (s.x * v.rect[2]) / 1000,
        y = (s.y * v.rect[3]) / 1000;
      const nearest = Object.entries(v.elements)
        .filter(([id, [l, t, w, h]]) => v.controls?.[id]?.press && x >= l && x < l + w && y >= t && y < t + h)
        .sort(([, a], [, b]) => a[2] * a[3] - b[2] * b[3])[0];
      at = nearest ? target(nearest[0]) : [Math.round(x / 4), Math.round(y / 4)];
    }
    return JSON.stringify([...prefix, "click", at, s.button ?? "left", [...(s.modifiers ?? [])].sort()]);
  }
  if (s.op === "type" || s.op === "set") {
    const focus = v.liveFocus;
    const index = s.index ?? (focus && focus.observationID === v.observation && focus.app === v.app &&
      focus.pid === v.pid && focus.targetWindowID === v.window &&
      (focus.role === "AXTextArea" || focus.role === "AXTextField") ? focus.index : undefined);
    const value = (s.op === "set" ? s.value : s.text).normalize("NFC").replace(/\r\n?/gu, "\n");
    return JSON.stringify([...prefix, "write", index && target(index), value]);
  }
  if (s.op === "key") return JSON.stringify([...prefix, s.op, keyIdentity(s.key)]);
  if (s.op === "secondary")
    return JSON.stringify([...prefix, s.op, s.index && target(s.index), s.action.trim().toLowerCase()]);
  return JSON.stringify([...prefix, s]);
}

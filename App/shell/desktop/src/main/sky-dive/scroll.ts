import type { Step, View } from "./contract.js";

type Scroll = Extract<Step, {op:"scroll"}>;

// A gesture receipt says the event was posted. It does not establish that
// the viewport moved, e.g. at the end of a document. Never retry it here.
export function scrollReceipt(step: Scroll, before: View, after: View | undefined, en: boolean) {
  const sent = en ? "Scroll sent" : "已发送滚动指令";
  if (!after || before.pid !== after.pid || before.app !== after.app || before.window !== after.window ||
      before.rect.some((n,i)=>after.rect[i]!==n) || step.direction === "pixels") return sent;
  const vertical = step.direction === "up" || step.direction === "down";
  const end=step.direction === "down" || step.direction === "right";
  const candidates=Object.entries(before.scrollBars??{}).filter(([,b])=>b.vertical===vertical);
  if (candidates.length!==1) return sent;
  const [id,bar]=candidates[0];
  const next=after.scrollBars?.[id];
  const box=before.elements[id];
  if (!next || next.vertical!==vertical || !box || box.some((n,i)=>after.elements[id]?.[i]!==n)) return sent;
  if ((next.value-bar.value)*(end?1:-1)>0) return en?"Scrolled":"已滚动";
  if (bar.value===next.value && bar.value===(end?1:0)) {
    if (vertical) return end?(en?"Already at the bottom":"已经到底部了"):(en?"Already at the top":"已经到顶部了");
    return end?(en?"Already at the right edge":"已经到最右侧了"):(en?"Already at the left edge":"已经到最左侧了");
  }
  return sent;
}

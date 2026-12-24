import type { BrowserWindow } from "electron";
import { createRequire } from "node:module";
import { join } from "node:path";
import { panelWindowId } from "./binding.js";

type Ordering = { orderCanvas(handle: Buffer, id: number): boolean };
type Window = Pick<
  BrowserWindow,
  "showInactive" | "show" | "getMediaSourceId" | "getNativeWindowHandle" | "moveTop" | "isDestroyed"
>;

function nativeOrder() {
  if (process.platform !== "darwin") return;
  return createRequire(import.meta.url)(
    join(import.meta.dirname, "../../native/side-dive-glass.node"),
  ) as Ordering;
}

// A canvas opened explicitly from another canvas may take keyboard focus.
// A request from the launcher must leave the user's active application alone.
export function presentCanvas(
  win: Window,
  interactive: boolean,
  surface: () => Ordering | undefined = nativeOrder,
) {
  if (win.isDestroyed()) return;
  if (interactive) {
    win.show();
    return;
  }
  win.showInactive();
  if (win.isDestroyed()) return;
  try {
    const id = panelWindowId(win.getMediaSourceId());
    if (id && surface()?.orderCanvas(win.getNativeWindowHandle(), id)) return;
  } catch {
    // The native surface is optional on development builds.
  }
  if (!win.isDestroyed()) win.moveTop();
}

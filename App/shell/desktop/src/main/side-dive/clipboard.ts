import { createHash } from "node:crypto";
import type { View } from "./contract.js";

export type ClipboardKind = "image" | "file" | "text" | "content";
export type ClipboardBoundary = { kind: ClipboardKind; generation?: number; imageRegion?: true };

type Location = Pick<View, "app" | "pid" | "window">;
// Valid only as a constraint on a later observation. It carries no editor
// token, pasteboard item, screenshot, text, permission or callable target.
export type DraftReading = Location & {
  name?: string; observation: string; caret: number; start: number; end: number; digest: string;
};
const digest = (excerpt: string) => createHash("sha256").update(excerpt, "utf16le").digest("hex");
export function readDraft(view: View, name?: string): DraftReading | undefined {
  const visible = view.visibleText;
  const caret = view.liveEditor?.start;
  if (!view.pid || !view.window || !view.observation || view.unsafePasteSelection ||
      view.liveSheet || !visible?.excerpt.trim() || caret == null ||
      caret < visible.start || caret > visible.start + visible.excerpt.length) return;
  return {
    app: view.app, pid: view.pid, window: view.window, name, observation: view.observation,
    caret, start: visible.start, end: visible.end, digest: digest(visible.excerpt),
  };
}

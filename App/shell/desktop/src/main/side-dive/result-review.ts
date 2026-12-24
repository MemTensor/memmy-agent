import { isDeepStrictEqual } from "node:util";
import type { View } from "./contract.js";

import { samePicture, type DecodePicture } from "./same-picture.js";
export { samePicture, type DecodePicture } from "./same-picture.js";

// AccessibilitySnapshot.renderedText emits these four header lines. Ignore
// only the ID equal to this worker's observation, never similarly named lines
// in a document, a window title or a page's own accessibility tree.
function resultText(view: View) {
  const [app, title, window, observation] = view.text.split("\n", 4);
  if (!app.startsWith("App=") || !app.endsWith(` (pid ${view.pid})`) ||
      !title?.startsWith("Window: ") || window !== `Window ID=${view.window}` ||
      observation !== `Observation ID=${view.observation}`) return;
  const end = app.length + title.length + window.length + observation.length + 3;
  return view.text.slice(0, end - view.observation.length) + view.text.slice(end);
}

function sameText(before: View, after: View) {
  if (before.text === after.text) return true;
  const a = resultText(before);
  return a != null && a === resultText(after);
}

// A retained picture can explain what happened even when a later frame has
// changed the result. A silent change to rendered content still matters
// when the accessibility tree has not changed.
export function sameResult(before: View, after: View, decode?: DecodePicture): boolean {
  if (before.app !== after.app || before.pid !== after.pid || before.window !== after.window ||
      !before.observation || !after.observation || before.observation === after.observation || before.liveSheet || after.liveSheet ||
      before.unsafePasteSelection || after.unsafePasteSelection ||
      !sameText(before, after) || before.liveDocumentEdited !== after.liveDocumentEdited ||
      !isDeepStrictEqual(before.liveEditor, after.liveEditor) ||
      !isDeepStrictEqual(before.visibleText, after.visibleText) ||
      !isDeepStrictEqual(before.controls, after.controls) ||
      !isDeepStrictEqual(before.elements, after.elements) ||
      !isDeepStrictEqual(before.rect, after.rect) ||
      !isDeepStrictEqual(before.pictureSize, after.pictureSize) ||
      !isDeepStrictEqual(before.imageSize, after.imageSize) ||
      !isDeepStrictEqual(before.scrollBars, after.scrollBars)) return false;
  if (before.image === after.image)
    return !!before.image || !!before.visibleText || !!Object.keys(before.controls ?? {}).length;
  if (!before.image || !after.image || !decode) return false;
  try {
    const a = decode(before.image), b = decode(after.image);
    return !!a && !!b && samePicture(a, b, !!before.liveEditor && !!before.visibleText);
  } catch { return false; }
}

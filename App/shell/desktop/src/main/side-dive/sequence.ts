import { sameWindow, type Frame, type Step, type View } from "./contract.js";
import { inputScope, inputStatus } from "./input-boundary.js";
import { samePicture, type DecodePicture } from "./same-picture.js";

// Only a subsequent ready button press from the same batch qualifies. The
// model never sees this as a new observation. The native helper retains the
// original AX object and hit-tests that object again at the dispatch edge.
export function sameButtonStream(start: Frame | undefined, next: Frame | undefined): next is Frame {
  return (
    !!start &&
    !!next &&
    sameWindow(start, next) &&
    start.generation != null &&
    start.generation === next.generation &&
    start.revision != null &&
    next.revision != null &&
    next.revision >= start.revision &&
    start.capturedAt != null &&
    next.capturedAt != null &&
    next.capturedAt >= start.capturedAt &&
    (start.captureTime == null || (next.captureTime != null && next.captureTime >= start.captureTime &&
      (next.retiredCaptureTime ?? 0) < start.captureTime)) &&
    next.time >= start.time
  );
}
// The reference client selects the retained observation by its capture
// timestamp. A newer picture alone does not retire the earlier picture.
// This check is for interpreting the picture. It cannot authorize a write.
export function retainedPicture(start: Frame | undefined, next: Frame | undefined): next is Frame {
  return start?.captureTime != null && start.captureTime > 0 && sameButtonStream(start, next);
}

// Repainting an editor can advance the video revision while a model is
// composing a write. Only the focused, readable editor with a collapsed
// selection has a native liveEditor. Never move an edit to another field.
export function editorWrite(view: View, step: Step): boolean {
  if ((step.op !== "type" && step.op !== "set") || !view.liveEditor?.token ||
      !view.observation || !view.videoPicture || !view.image || view.liveSheet ||
      view.unsafePasteSelection || view.frame?.inspection || !view.frame?.captureTime ||
      view.pid !== view.frame.pid || view.window !== view.frame.window ||
      inputStatus(view.frame) !== "ready" || view.receipt?.no_replay) return false;
  if (step.op === "type" && step.method === "paste") return false;
  const focus = view.liveFocus;
  if (focus && (focus.pid !== view.pid || focus.targetWindowID !== view.window ||
      focus.observationID !== view.observation || focus.app !== view.app || focus.role !== "AXTextArea")) return false;
  const areas = Object.entries(view.controls ?? {}).filter(([, c]) => !c.disabled && c.role === "AXTextArea");
  const index = focus?.index ?? (areas.length === 1 ? areas[0][0] : undefined);
  return !!index && (!step.index || step.index === index) &&
    (!view.visibleText || view.visibleText.index === index) &&
    areas.some(([id]) => id === index) && !!view.elements[index];
}

// Return only a presentation boundary. The caller still passes the original
// observation to the native helper so that its full text revision, field
// identity and caret are checked against the state the planner actually saw.
export function editorPresentation(view: View, seen: Frame, sample?: Frame, decode?: DecodePicture): Frame | undefined {
  const source = view.frame;
  const size = source?.pictureSize;
  if (!source?.captureTime || source.capturedAt == null || !size || !sample?.jpeg || !view.image ||
      !retainedPicture(source, sample) || !retainedPicture(seen, sample) ||
      sample.inspection || !sample.pictureSize || !sample.captureTime || sample.captureTime <= source.captureTime ||
      sample.capturedAt == null || sample.capturedAt <= source.capturedAt || sample.capturedAt > sample.time + 0.05 ||
      sample.inputRevision !== source.inputRevision || inputStatus(source, sample) !== "ready" ||
      sample.rect.some((n, i) => n !== source.rect[i]) ||
      sample.pictureSize.some((n, i) => n !== size[i])) return;
  const { jpeg, ...frame } = sample;
  const image = "data:image/jpeg;base64," + jpeg;
  if (image === view.image) return frame;
  try {
    const before = decode?.(view.image), after = decode?.(image);
    if (before && after && samePicture(before, after, true)) return frame;
  } catch { /* An unavailable comparison requires a new plan. */ }
}

// Live navigation does not depend on the current video pixels. The native
// helper checks the AX window, focused responder and any text selection
// against this exact observation again before sending the key.
export function liveKey(step: Step): boolean {
  return step.op === "key" && !step.hold &&
    /^(?:space|spacebar|left|right|up|down|home|end|pageup|pagedown)$/i.test(step.key);
}

export function ordinaryPress(view: View, step: Step): boolean {
  if (step.op !== "click" || !step.index || (step.button ?? "left") !== "left" ||
    (step.count ?? 1) !== 1 || step.modifiers?.length || step.hold) return false;
  const c = view.controls?.[step.index];
  return !!c && !!c.title.trim() && !c.disabled && c.press &&
    (c.role === "AXButton" || c.role === "AXRadioButton");
}

// An AX switch keeps the same name when it changes state. It is never
// eligible for a repeated press or a queued button token.
export function liveToggle(view: View, step: Step): boolean {
  if (step.op !== "click" || !step.index || (step.button ?? "left") !== "left" ||
      (step.count ?? 1) !== 1 || step.modifiers?.length || step.hold) return false;
  const c = view.controls?.[step.index];
  return c?.role === "AXCheckBox" && c.toggleState != null && !!c.title.trim() && !c.disabled && c.press;
}

export function liveButtonTarget(
  source: View,
  frame: Frame | undefined,
  step: Step,
  token: string,
): View | undefined {
  if (!token || source.observation === token) return;
  if (
    step.op !== "click" ||
    !step.index ||
    (step.button ?? "left") !== "left" ||
    (step.count ?? 1) !== 1 ||
    step.modifiers?.length ||
    step.hold ||
    !sameButtonStream(source.frame, frame)
  )
    return;
  const interaction = inputStatus(source.frame, frame, "mouseButton");
  if (interaction === "held" || interaction === "stale") return;
  const index = step.index,
    item = source.controls?.[index],
    rect = source.elements[index];
  if (
    !item ||
    !rect ||
    item.disabled ||
    !item.press ||
    !item.title.trim() ||
    !["AXButton", "AXRadioButton"].includes(item.role)
  )
    return;
  if (
    Object.values(source.controls ?? {}).filter((c) => c.role === item.role && c.title === item.title).length !== 1
  )
    return;
  if (
    rect[0] < 0 ||
    rect[1] < 0 ||
    rect[2] <= 0 ||
    rect[3] <= 0 ||
    rect[0] + rect[2] > frame.rect[2] ||
    rect[1] + rect[3] > frame.rect[3]
  )
    return;
  return {
    app: source.app,
    pid: source.pid,
    window: source.window,
    observation: token,
    rect: frame.rect,
    elements: { [index]: rect },
    controls: { [index]: item },
    frame,
    text: "",
    imageSize: source.imageSize,
  };
}

// This checks whether we can show the planner a post-action observation.
// It never authorizes the queued key. A write can change the first responder
// even when both observations have identical frames.
export function reassessKey(original: View, current: View, step: Step): boolean {
  return step.op === "key" && !step.hold && canReassess(original, current);
}

// An originally unambiguous control can disappear, be replaced by a sheet
// or gain another command with the same name. Keep the verified prefix and
// re-read that receiver. The queued command has no authority on the new UI.
export function reassessControl(original: View, current: View, step: Step): boolean {
  if ((step.op !== "click" && step.op !== "type" && step.op !== "set") || !step.index ||
      !canReassess(original, current) || !original.elements[step.index]) return false;
  const prior = original.controls?.[step.index];
  return !!prior?.title.trim() && !prior.disabled && (step.op !== "click" || prior.press) &&
    Object.values(original.controls ?? {}).filter(c => c.role === prior.role && c.title === prior.title).length === 1;
}

// Repeated field labels in a form cannot identify the target of an old
// write. Re-open planning only when both views belong to the same stream
// and the ambiguity is present on both. This never rebinds the old action.
export function reassessField(original: View, current: View, step: Step): boolean {
  if (step.op !== "set" || !step.index || !canReassess(original, current) ||
      !sameButtonStream(original.frame, current.frame) || original.liveSheet || current.liveSheet) return false;
  const item = original.controls?.[step.index];
  if (!item || item.disabled || !item.title.trim() ||
      (item.role !== "AXTextField" && item.role !== "AXTextArea") || !original.elements[step.index]) return false;
  const count = (v: View) => Object.entries(v.controls ?? {}).filter(([id, c]) =>
    !c.disabled && c.role === item.role && c.title === item.title && v.elements[id]?.[2] > 0 && v.elements[id]?.[3] > 0).length;
  const candidates = count(original);
  return candidates > 1 && count(current) === candidates;
}

function canReassess(original: View, current: View): boolean {
  const before = original.frame;
  const after = current.frame;
  return !!before && !!after &&
    !!current.text && !!current.observation && original.observation !== current.observation &&
    original.app === current.app && original.pid === current.pid && original.window === current.window &&
    before.pid === original.pid && before.window === original.window &&
    after.pid === current.pid && after.window === current.window && after.time >= before.time &&
    current.receipt?.dispatch === "sent" && !current.receipt.no_replay;
}

// A later ready command from the same picture may be dispatched only if
// the next observation still identifies that exact control. Never carry
// pixel coordinates, focus, or a permission decision across a write.
export function queuedTarget(original: View, current: View, step: Step): Step | undefined {
  if (step.op !== "click" && step.op !== "set" && step.op !== "type") return;
  if (!step.index || !original.frame || !current.frame || original.observation === current.observation) return;
  // A sheet can put a different control over the same location without
  // changing the parent window. A new capture generation or a conflicting
  // physical input also ends the old queue, even when the title survives.
  const status = inputStatus(original.frame, current.frame, inputScope(step));
  if (status === "stale" || status === "held" || current.receipt?.no_replay ||
      original.frame.generation !== current.frame.generation ||
      (original.frame.captureTime != null && !retainedPicture(original.frame, current.frame)) ||
      original.liveSheet?.length !== current.liveSheet?.length ||
      original.liveSheet?.some((id, i) => id !== current.liveSheet?.[i])) return;
  if (
    original.app !== current.app ||
    original.pid !== current.pid ||
    original.window !== current.window ||
    original.rect.some((n, i) => Math.abs(current.rect[i] - n) >= 2) ||
    current.frame.time < original.frame.time
  )
    return;
  const item = original.controls?.[step.index];
  if (!item || item.disabled || !item.title.trim() || !original.elements[step.index]) return;
  if (step.op === "click" && !item.press) return;
  const find = (v: View) =>
    Object.entries(v.controls ?? {}).filter(([, c]) => c.role === item.role && c.title === item.title);
  const candidates = find(current);
  if (find(original).length !== 1 || candidates.length !== 1) return;
  const [index, now] = candidates[0];
  const box = current.elements[index];
  if (!box || now.disabled || now.press !== item.press || now.toggleState !== item.toggleState ||
      now.menu !== item.menu || now.shortcut !== item.shortcut || now.marked !== item.marked) return;
  const [x, y, w, h] = box;
  if (
    w <= 0 ||
    h <= 0 ||
    x + w / 2 < 0 ||
    y + h / 2 < 0 ||
    x + w / 2 >= current.rect[2] ||
    y + h / 2 >= current.rect[3]
  )
    return;
  return { ...step, index };
}

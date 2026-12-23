import { z } from "zod";

// Host-clock seconds from this helper. NTP capture IDs and wall time are
// unrelated to these values. Older helpers omit the whole group.
const instant = z.number().finite().nonnegative().optional();
export const inputBoundaryFields = {
  inputRevision: z.number().int().safe().nonnegative().optional(),
  keysDown: z.boolean().optional(),
  buttonsDown: z.boolean().optional(),
  inputAt: instant,
  keyAt: instant,
  motionAt: instant,
  pointerInputAt: instant,
};
const boundary = z.object(inputBoundaryFields);
export type InputBoundary = z.infer<typeof boundary>;
type ObservedInput = InputBoundary & { inputRevision: number; keysDown: boolean; buttonsDown: boolean };
export type InputKind = "motion" | "key" | "input";
export type InputScope = "pointer" | "mouseButton" | "keyboard" | "drawing" | "passive";
const times = { motion: "motionAt", key: "keyAt", input: "pointerInputAt" } as const;
const kinds = Object.keys(times) as InputKind[];
const fields = Object.keys(inputBoundaryFields) as (keyof InputBoundary)[];

function missing(state: InputBoundary) {
  return fields.every((name) => state[name] == null);
}

export function hasInputBoundary<T extends InputBoundary>(state?: T): state is T & ObservedInput {
  if (!state || state.inputRevision == null || !Number.isSafeInteger(state.inputRevision) ||
      state.inputRevision < 0 || typeof state.keysDown !== "boolean" || typeof state.buttonsDown !== "boolean")
    return false;
  if ((state.keysDown && state.keyAt == null) || (state.buttonsDown && state.pointerInputAt == null)) return false;
  const clocks = kinds.map((kind) => state[times[kind]]).filter((v): v is number => v != null);
  if (state.inputRevision === 0) return state.inputAt == null && clocks.length === 0;
  return clocks.length > 0 && clocks.every((v) => Number.isFinite(v) && v >= 0) &&
    state.inputAt === Math.max(...clocks);
}

export function validInputBoundary(state: InputBoundary) {
  return missing(state) || hasInputBoundary(state);
}

const edges: Record<InputKind, readonly string[]> = {
  motion: ["move"],
  key: ["down", "up", "repeat", "flags"],
  input: ["down", "up", "drag", "scroll"],
};
export const inputNoticeSchema = z.object({
  kind: z.enum(["motion", "key", "input"]),
  edge: z.enum(["move", "down", "up", "repeat", "flags", "drag", "scroll"]).optional(),
  ...inputBoundaryFields,
}).refine((notice) => {
  if (missing(notice)) return notice.edge == null;
  if (!hasInputBoundary(notice) || notice[times[notice.kind]] == null) return false;
  if (!notice.edge) return true;
  if (!edges[notice.kind].includes(notice.edge)) return false;
  if (notice.edge === "down" || notice.edge === "repeat" || notice.edge === "drag")
    return notice.kind === "key" ? notice.keysDown : notice.buttonsDown;
  // A release may still leave another key or button down.
  return true;
});
export type InputNotice = z.infer<typeof inputNoticeSchema>;

// The helper sends cumulative clocks in order, even when it coalesces
// movement. Losing a clock would let a move obscure a previous release.
export function followsInput(previous: InputNotice | undefined, next: InputNotice): boolean {
  if (!previous || missing(previous)) return true;
  if (!hasInputBoundary(previous) || !hasInputBoundary(next) || next.inputRevision <= previous.inputRevision)
    return false;
  return kinds.every((kind) => {
    const before = previous[times[kind]], after = next[times[kind]];
    return before == null || (after != null && after >= before);
  });
}

export function inputScope(step: { op: string }, buttonHeld = false): InputScope {
  switch (step.op) {
    case "point": case "move": return buttonHeld ? "mouseButton" : "pointer";
    case "pointerAngle": case "scroll": return "pointer";
    case "key": case "press": case "hold": case "hotkey": case "symbolicHotKey":
    case "type": case "text": case "set": return "keyboard";
    case "mark": case "ink": case "clear": case "clearAnnotations": return "drawing";
    case "task": case "legacyTask": case "legacyStop": case "wait": case "sleep":
    case "release": case "cancelConfirmation":
    case "observe": case "done": case "ask": return "passive";
    default: return "mouseButton";
  }
}

// The device classifies a physical drag or scroll as a button activity.
export function inputConflicts(scope: InputScope, kind: InputKind): boolean {
  if (scope === "drawing") return false;
  if (kind === "input") return true;
  if (kind === "key") return scope !== "passive";
  return scope === "mouseButton";
}

export function inputHeld(state?: InputBoundary, scope: InputScope = "mouseButton"): boolean {
  return (state?.keysDown === true && inputConflicts(scope, "key")) ||
    (state?.buttonsDown === true && inputConflicts(scope, "input"));
}

export function inputCutoff(state?: InputBoundary, scope: InputScope = "mouseButton"): number | undefined {
  let cutoff: number | undefined;
  for (const kind of kinds) {
    const time = state?.[times[kind]];
    if (time != null && inputConflicts(scope, kind)) cutoff = Math.max(cutoff ?? 0, time);
  }
  return cutoff;
}

// Check both the observation's own input boundary and the latest one. The
// overall revision may advance just because the pointer moved. Compare each
// clock separately so that movement cannot conceal a keyboard release.
export function inputStatus(
  picture: (InputBoundary & { capturedAt?: number }) | undefined,
  latest: InputBoundary | undefined = picture,
  scope: InputScope = "mouseButton",
): "ready" | "held" | "stale" | "legacy" {
  if (!picture || !latest) return "stale";
  if (missing(picture) && missing(latest)) return "legacy";
  if (inputHeld(latest, scope)) return "held";
  if (!hasInputBoundary(picture) || !hasInputBoundary(latest) || inputHeld(picture, scope) ||
      picture.capturedAt == null || !Number.isFinite(picture.capturedAt) || picture.capturedAt < 0 ||
      latest.inputRevision < picture.inputRevision) return "stale";
  const same = latest.inputRevision === picture.inputRevision;
  if (same && (picture.keysDown !== latest.keysDown || picture.buttonsDown !== latest.buttonsDown)) return "stale";
  let changed = false;
  for (const kind of kinds) {
    const before = picture[times[kind]], after = latest[times[kind]];
    if (before === after) continue;
    if (same || after == null || (before != null && after < before) || inputConflicts(scope, kind)) return "stale";
    changed = true;
  }
  if (!same && !changed) return "stale";
  const cutoff = inputCutoff(latest, scope);
  return cutoff == null || picture.capturedAt > cutoff ? "ready" : "stale";
}

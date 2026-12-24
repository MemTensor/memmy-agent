import type { Outcome, Receipt, Step, View } from "./contract.js";
import type { InputObservation, InputSource } from "./context.js";
import { reviewedSource } from "./next-proposal.js";

// RecentCommands.entries pairs a local sequence number with a command and
// the best available host timestamp. Keep its provenance local.
export type ConfirmedCommand = {
  id: number;
  commandID: string;
  // Only IDs supplied by the transport can identify a replay on that stream.
  wireID?: string;
  groupIDs?: string[];
  timestamp: number;
  timestampSource?: NonNullable<Outcome["liveDispatchTime"]>["source"] | "preflight_sample";
  nativeStartedUs?: number;
  app: string;
  window: number;
  source?: InputSource;
  command: Step;
  control?: string;
  origin?: "parallel_review";
  controlRole?: string;
  // A successful dispatch alone says nothing about the editor. This is
  // set only after the native comparison and the matching post-input frame.
  editReadback?: "matched";
  receipt: Receipt;
};

export function confirmed(
  id: number,
  step: Step,
  v: View,
  at: number,
  receipt: Receipt,
  wireID?: string,
  groupIDs?: string[],
  preceding?: InputObservation,
  requested: Step = step,
  timing?: Outcome["liveDispatchTime"],
): ConfirmedCommand {
  if (receipt.dispatch !== "sent" || (receipt.no_replay && receipt.text_effect === "mismatch"))
    throw Error("No confirmed dispatch");
  const reviewed = reviewedSource(v, step);
  const control = "index" in step && step.index ? v.controls?.[step.index]?.title : reviewed?.title;
  const source = preceding?.source;
  const preflight = Math.round(at * 1e6);
  // Earlier workers only provide the final preflight sample. A stale clock
  // must never backdate an acknowledged command to an earlier observation.
  const native = timing && timing.startUs >= preflight ? timing : undefined;
  // Keep the planner's original index with its picture. Native dispatch may
  // have rebound the same control to a different index after an earlier press.
  const command =
    "index" in requested && requested.index && "index" in step && requested.index !== step.index
      ? { ...step, index: requested.index }
      : step;
  return {
    id,
    commandID: wireID ?? String(id),
    wireID,
    ...(groupIDs ? { groupIDs } : {}),
    command,
    app: v.app,
    window: v.window,
    source,
    control,
    ...(reviewed ? { origin: "parallel_review" as const, controlRole: reviewed.role } : {}),
    timestamp: native?.issuedUs ?? preflight,
    timestampSource: native?.source ?? "preflight_sample",
    ...(native ? { nativeStartedUs: native.startUs } : {}),
    receipt,
  };
}

// The protocol identifies a result by the command's wire ID, not the
// local history index. Dispatch is acknowledged independently of any
// change visible in the next observation. This executor releases held
// modifiers before reporting success.
export function commandResults(entries: readonly ConfirmedCommand[]) {
  if (!entries.length) return;
  return {
    type: "computer.command.results",
    // All edges in a gesture are acknowledged together and only after
    // the native release. No independent "down" success can be replayed.
    results: entries.flatMap(({ commandID, groupIDs, timestamp }) =>
      (groupIDs ?? [commandID]).map((command_id) => ({
        command_id,
        status: "succeeded",
        timestamp: timestamp / 1e6,
      })),
    ),
    held_modifiers: [],
  };
}

// Preserve Memmy command spelling and serialize the native time format.
// Do not mirror entered text, screen content or the target's observation ID
// into the model's assistant channel.
export function commandSummary(step: Step): { op: Step["op"]; [field: string]: unknown } {
  const target =
    "index" in step && step.index !== undefined
      ? { index: step.index }
      : "x" in step && step.x !== undefined
        ? { x: step.x, y: step.y }
        : {};
  if (step.op === "hotkey" || step.op === "drag") return { ...step };
  if (step.op === "key") return { op: step.op, key: step.key, hold: step.hold };
  if (step.op === "scroll") return { op: step.op, ...target, direction: step.direction, pages: step.pages, dx: step.dx, dy: step.dy, modifiers: step.modifiers };
  if (step.op === "click")
    return {
      op: step.op,
      ...target,
      button: step.button,
      count: step.count,
      modifiers: step.modifiers,
      hold: step.hold,
    };
  return { op: step.op, ...target };
}

export function recentMetadata(entries?: readonly ConfirmedCommand[]) {
  if (!entries?.length) return;
  const text = entries
    .map(({ timestamp, command }) => (timestamp / 1e6).toFixed(6) + "s " + JSON.stringify(commandSummary(command)))
    .join("\n");
  return { text, lastID: entries[entries.length - 1].id };
}

export function hasEditReadback(entry: ConfirmedCommand, submissionID?: string) {
  const { source, app, window, command, receipt } = entry;
  return !!submissionID && source?.submissionID === submissionID && source.app === app && source.window === window &&
    entry.editReadback === "matched" && (command.op === "type" || command.op === "set") &&
    receipt.dispatch === "sent" && receipt.text_effect === "matched" && !receipt.no_replay;
}

// Serialize consecutive commands against their own source observation. Only
// the latest matching picture still has its tree. No AX observation token,
// process ID, image or entered value is retained in this history.
export function feedbackHistory(
  entries: readonly ConfirmedCommand[],
  submissionID: string | undefined,
  preceding: InputObservation | undefined,
  continuing: boolean,
  minimal = false,
) {
  const history: unknown[] = [];
  // Do not relabel confirmed inputs when a later request refers to an
  // older task. Untagged observations remain valid on the legacy path.
  entries = entries.filter(
    ({ source }) => source?.submissionID == null || source.submissionID === submissionID,
  );
  for (let start = 0; start < entries.length; ) {
    const { source, app, window } = entries[start];
    let end = start + 1;
    while (
      end < entries.length &&
      entries[end].source === source &&
      entries[end].app === app &&
      entries[end].window === window
    )
      end++;
    const batch = entries.slice(start, end);
    const matches = !source || (source.app === app && source.window === window);
    const latest = matches && end === entries.length && preceding?.source === source && preceding?.app === app;
    const displayTime = matches ? source?.displayTime ?? (latest ? preceding?.displayTime : undefined) : undefined;
    const origin = { app, window, displayTime };
    const actions = batch.map((e) => ({
      command_id: e.commandID,
      // A minimal history omits positions and old control indices.
      command: minimal && e.command.op !== "key" ? { op: e.command.op } : commandSummary(e.command),
    }));
    if (!continuing && !minimal) {
      history.push({ kind: "observation", ...origin, tree: latest ? preceding?.tree : undefined });
      for (const action of actions) history.push({ kind: "command", role: "assistant", ...action });
    }
    history.push({
      kind: "command_result",
      role: "harness",
      submission_id: submissionID,
      ...origin,
      ...commandResults(batch),
      recentCommands: minimal ? undefined : recentMetadata(batch),
      actions: actions.map((action, i) => ({
        ...action,
        ...(batch[i].groupIDs ? { command_ids: batch[i].groupIDs } : {}),
        control: batch[i].control,
        ...(!minimal && batch[i].origin ? { origin: batch[i].origin, controlRole: batch[i].controlRole } : {}),
        // Preserve the result on the edit, even if the same proposal also
        // pressed a button. Never expose entered text or a proof token.
        ...(!minimal && hasEditReadback(batch[i], submissionID) ? { editor_readback: "matched_after_write" } : {}),
      })),
    });
    start = end;
  }
  return history;
}

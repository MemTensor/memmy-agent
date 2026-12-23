import type { View } from "./contract.js";
import { hasEditReadback, type ConfirmedCommand } from "./feedback.js";

type Window = Pick<View, "app" | "pid" | "window">;
const same = (a: Window, b: Window) => a.pid === b.pid && a.window === b.window && a.app === b.app;
type SaveStatus = "unobserved" | "sheet_open" | "edited" | "unknown" | "lost_status" | "became_clean" | "clean";
type Witness = {
  pid: number; before: string; verified?: string; field?: string; alreadyPresent?: boolean;
  save?: { edited?: boolean; status?: SaveStatus };
  editor?: string; saveName?: boolean; replaced?: boolean; contradicted?: boolean;
  anchor?: { editor: string; start: number };
};
const witnesses = new WeakMap<ConfirmedCommand, Witness>();
const clean = (s: string) => s.normalize("NFC").replace(/\r\n?/gu, "\n");
const payload = (entry: ConfirmedCommand) => entry.command.op === "type" ? entry.command.text
  : entry.command.op === "set" ? entry.command.value : undefined;

function fieldValue(v: View, value: string, replace: boolean) {
  const fields = Object.entries(v.controls ?? {}).filter(([, control]) =>
    ["AXTextField", "AXTextArea"].includes(control.role));
  if (fields.length !== 1) return;
  const [index, c] = fields[0]!;
  if (c.disabled || (v.liveFocus && v.liveFocus.index !== index)) return;
  const field = JSON.stringify([c.role, c.title]);
  if (v.visibleText?.index === index) {
    const actual = clean(v.visibleText.excerpt);
    // The native excerpt may be shorter than the visible range.
    return { field, present: replace
      ? v.visibleText.start === 0 && v.visibleText.end === v.visibleText.excerpt.length && actual === clean(value)
      : actual.includes(clean(value)) };
  }
  // An older native host may only expose a single line in the AX tree.
  // No general substring matching on labels, toolbars or neighbouring fields.
  if (/[\r\n]/u.test(value)) return;
  const lines = v.text.split("\n").map(line => /^\s*(\d+)\s+(?:text field|text area)\b(.*)$/iu.exec(line))
    .filter(match => match?.[1] === index);
  if (lines.length !== 1) return;
  const content = lines[0]![2]!.trim();
  const actual = c.title && content.startsWith(c.title + " ") ? content.slice(c.title.length + 1) : content;
  return { field, present: actual !== c.title && clean(actual) === clean(value) };
}

export function recordDelivery(entry: ConfirmedCommand, v: View) {
  if (witnesses.has(entry) || !v.observation || entry.window !== v.window || entry.app !== v.app ||
      entry.receipt.dispatch !== "sent") return;
  const value = payload(entry);
  const prior = value?.trim() ? fieldValue(v, value, entry.command.op === "set") : undefined;
  const step = entry.command;
  const shortcut = step.op === "key" ? step.key
    : step.op === "click" && step.index && entry.control === v.controls?.[step.index]?.title
      ? v.controls?.[step.index]?.shortcut : undefined;
  const save = /^(?:cmd|command)\+s$/iu.test(shortcut?.replace(/\s+/gu, "") ?? "");
  const focus = v.liveFocus;
  const target = (step.op === "type" || step.op === "set") && focus &&
    focus.pid === v.pid && focus.targetWindowID === v.window && focus.observationID === v.observation &&
    focus.app === v.app && (!step.index || focus.index === step.index) ? focus : undefined;
  witnesses.set(entry, { pid: v.pid, before: v.observation, field: prior?.field, alreadyPresent: prior?.present,
    save: save ? { edited: v.liveDocumentEdited } : undefined,
    saveName: !!v.liveSheet && !!v.saveNameIndex && target?.index === v.saveNameIndex,
    editor: save || target?.role === "AXTextArea" ? v.liveEditor?.token : undefined });
}

export function observationAfter(entry: ConfirmedCommand, v: View | undefined, submission: string) {
  const proof = witnesses.get(entry);
  if (!proof || !submission || entry.source?.submissionID !== submission ||
      entry.source.app !== entry.app || entry.source.window !== entry.window || entry.receipt.dispatch !== "sent")
    return "unbound";
  if (!v?.observation) return "missing";
  if (proof.pid !== v.pid || entry.app !== v.app || entry.window !== v.window) return "other_window";
  if (proof.before === v.observation || (v.frame && (v.frame.pid !== v.pid || v.frame.window !== v.window ||
      Math.round(v.frame.time * 1e6) < entry.timestamp))) return "stale";
  return "same_window";
}

// A transition belongs to the dispatched Save and its original document.
// A flat clean flag, losing focus or visiting another window cannot create it.
export function saveEvidence(entry: ConfirmedCommand, v: View | undefined, submission: string): SaveStatus | undefined {
  const proof = witnesses.get(entry);
  if (!proof?.save) return;
  const relation = observationAfter(entry, v, submission);
  if (relation === "unbound") return "unobserved";
  const save = proof.save;
  if (!v || relation !== "same_window" ||
      (proof.editor && v.liveEditor && proof.editor !== v.liveEditor.token))
    return save.status ?? "unobserved";
  // The edited flag can disappear and a modal sheet can attach without a
  // compositor revision. Neither keeps a prior positive observation valid.
  if (v.liveSheet) save.status = "sheet_open";
  else if (v.liveDocumentEdited) {
    save.edited = true;
    save.status = "edited";
  } else if (v.liveDocumentEdited == null) {
    save.status = save.edited == null ? "unknown" : "lost_status";
  } else save.status = save.edited ? "became_clean" : "clean";
  return save.status;
}

function receiverKey(entry: ConfirmedCommand, proof: Witness, editor?: string) {
  return JSON.stringify([entry.app, proof.pid, entry.window, editor]);
}

// Keep one save obligation per receiver. Navigation cannot erase an earlier
// result. A subsequent edit to the document needs its own save, while typing
// the name in a save sheet is part of the outstanding operation.
export function documentSaves(entries: readonly ConfirmedCommand[], view: View | undefined, submission: string) {
  const checked = new Set<string>();
  const changed = new Set<string>();
  let status: SaveStatus | undefined;
  let reviewable = true;
  const receiver = latestEdit(entries);
  let receiverSave = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i], proof = witnesses.get(entry);
    if (!proof || (!proof.save && payload(entry) == null)) continue;
    const relation = observationAfter(entry, view, submission);
    if (relation === "unbound") continue;
    const document = receiverKey(entry, proof, proof.anchor?.editor ?? proof.editor);
    if (!proof.save) {
      if (receiver === entry) receiverSave = checked.has(document);
      if (!proof.saveName) changed.add(document);
      continue;
    }
    if (checked.has(document) || changed.has(document)) continue;
    checked.add(document);
    const result = saveEvidence(entry, view, submission);
    if (!result) continue;
    if (result === "became_clean") {
      status ??= result;
      continue;
    }
    // A fresh review can resolve only a single visible receiver. A clean
    // document in another window says nothing about an outstanding save.
    reviewable &&= relation === "same_window" &&
      !(proof.editor && view?.liveEditor && proof.editor !== view.liveEditor.token);
    if (!status || status === "became_clean" || status === "clean" || status === "unknown") status = result;
  }
  return { status, reviewable, receiverSave };
}

// Native editor identities survive consecutive observations of the same
// focused text area. Bind the exact visible range after typing so a subsequent
// Save or repaint can be verified without matching a label or another row.
function editorRange(v: View, offset: number, length: number) {
  const visible = v.visibleText;
  if (!visible || !v.liveEditor || !v.liveFocus || v.liveFocus.index !== visible.index ||
      v.liveFocus.role !== "AXTextArea" || v.liveFocus.observationID !== v.observation ||
      v.liveFocus.pid !== v.pid || v.liveFocus.targetWindowID !== v.window ||
      offset < visible.start || offset + length > visible.start + visible.excerpt.length) return;
  return visible.excerpt.slice(offset - visible.start, offset - visible.start + length);
}

// A stream can carry many native writes but has one final receipt. Read the
// whole committed range from the original caret, not just the last suffix.
export function verifyStreamDelivery(entry: ConfirmedCommand, origin: View, after: View, submission: string) {
  const editor = origin.liveEditor;
  if (!editor || !after.liveEditor || editor.token !== after.liveEditor.token ||
      entry.command.op !== "type" || entry.source?.submissionID !== submission ||
      entry.receipt.no_replay || entry.receipt.text_effect !== "matched" ||
      observationAfter(entry, after, submission) !== "same_window") return;
  const text = entry.command.text;
  if (!text || after.liveEditor.start !== editor.start + text.length ||
      editorRange(after, editor.start, text.length) !== text) return;
  entry.editReadback = "matched";
  verifyDelivery(entry, after);
}

export function verifyDelivery(entry: ConfirmedCommand, v: View) {
  const witness = witnesses.get(entry);
  if (!witness || witness.verified || !entry.source?.submissionID ||
      observationAfter(entry, v, entry.source.submissionID) !== "same_window" ||
      entry.receipt.no_replay || entry.receipt.text_effect !== "matched" || entry.editReadback !== "matched") return;
  witness.verified = v.observation;
  if (entry.command.op === "set" && witness.editor && witness.editor === v.liveEditor?.token)
    witness.replaced = true;
  const value = payload(entry);
  if (!value?.trim() || !v.liveEditor || (!witness.replaced && entry.command.op !== "type")) return;
  const start = witness.replaced ? 0 : v.liveEditor.start - value.length;
  if (editorRange(v, start, value.length) === value) witness.anchor = { editor: v.liveEditor.token, start };
}

// An anchored contradiction is stronger than a historical positive receipt.
// An offscreen range or an editor switch says nothing about the old text.
export function anchoredMatch(entry: ConfirmedCommand, view: View | undefined, submission: string) {
  const anchor = witnesses.get(entry)?.anchor;
  const text = payload(entry);
  if (!view || !anchor || anchor.editor !== view.liveEditor?.token || text == null ||
      observationAfter(entry, view, submission) !== "same_window") return;
  const current = editorRange(view, anchor.start, text.length);
  if (current != null) {
    if (current !== text) return false;
    // Seeing the expected prefix after a whole-field replacement cannot
    // vouch for an additional suffix. A later insertion can be legitimate,
    // so leave that case to the newer command's own evidence.
    if (entry.command.op === "set" && view.visibleText?.end !== text.length) return;
    return true;
  }
}

// The latest successful edit cannot cancel an earlier contradiction in a
// different field. Later insertions can displace older offsets, so compare
// only ranges that still have a stable position in this exact editor.
function conflictingEdit(entries: readonly ConfirmedCommand[], view: View | undefined, submission: string) {
  const replaced = new Set<string>();
  const offsets = new Map<string, number>();
  let conflict = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i], value = payload(entry);
    if (value == null) continue;
    const proof = witnesses.get(entry);
    if (!proof || observationAfter(entry, view, submission) === "unbound") continue;
    const anchor = proof.anchor;
    const token = anchor?.editor ?? proof.editor;
    const editor = token && receiverKey(entry, proof, token);
    if (editor && replaced.has(editor)) continue;
    if (entry.receipt.text_effect === "mismatch") conflict = true;
    if (editor) {
      const next = offsets.get(editor) ?? Infinity;
      if (anchor && anchor.start + value.length <= next) {
        const match = anchoredMatch(entry, view, submission);
        if (match != null) proof.contradicted = !match;
      }
      // Only a verified whole-field replacement can retire a previous
      // failure. An unknown insertion offset merely invalidates positions.
      if (proof.replaced) replaced.add(editor);
      offsets.set(editor, Math.min(next, anchor?.start ?? 0));
    }
    if (proof.contradicted) conflict = true;
  }
  return conflict;
}

function matchesCurrent(last: ConfirmedCommand, final: boolean, view: View | undefined, submission: string) {
  const proof = witnesses.get(last);
  if (!view || !proof || observationAfter(last, view, submission) !== "same_window" ||
      last.receipt.no_replay || last.receipt.text_effect === "mismatch") return false;
  if (final && proof.verified === view.observation) return true;
  const editor = proof.anchor?.editor ?? proof.editor;
  if (editor && view.liveEditor && editor !== view.liveEditor.token) return false;
  const value = payload(last)!;
  if (!value.trim()) return false;
  const anchored = anchoredMatch(last, view, submission);
  if (anchored != null) return anchored;
  const now = fieldValue(view, value, last.command.op === "set");
  return !!proof.field && !proof.alreadyPresent && now?.field === proof.field && now.present;
}

export function writeEvidence(entries: readonly ConfirmedCommand[], view: View | undefined,
                              submission: string): "mismatch" | "matches_now" | "matched_after_write" | "unconfirmed" | undefined {
  const edit = latestEdit(entries);
  if (!edit || edit.source?.submissionID !== submission) return;
  if (conflictingEdit(entries, view, submission)) return "mismatch";
  if (matchesCurrent(edit, edit === entries.at(-1), view, submission)) return "matches_now";
  return hasEditReadback(edit, submission) ? "matched_after_write" : "unconfirmed";
}

// Historical readback is useful to the planner, but delivery to a named
// destination still requires a match on the current receiver.
export function deliveryEvidence(entries: readonly ConfirmedCommand[], view: View | undefined, submission: string) {
  const write = writeEvidence(entries, view, submission);
  // A write belonging to another submission cannot prove either delivery
  // or absence of an edit. Only an empty edit history means unwritten.
  if (!write) return latestEdit(entries) ? "uncertain" : "unwritten";
  return write === "matches_now" ? "matched" : "uncertain";
}

export function latestEdit(entries: readonly ConfirmedCommand[]) {
  // A filename entered in a native save sheet is not the content being
  // delivered. Keep ordinary sheet edits unless a Save owns that sheet.
  let sheet: { entry: ConfirmedCommand; window: string } | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i], proof = witnesses.get(entry);
    if (sheet) {
      if (proof?.save && entry.source?.submissionID === sheet.entry.source?.submissionID &&
          receiverKey(entry, proof) === sheet.window) sheet = undefined;
      continue;
    }
    if (payload(entry) == null) continue;
    if (!proof?.saveName) return entry;
    sheet = { entry, window: receiverKey(entry, proof) };
  }
  return sheet?.entry;
}

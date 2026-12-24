import type { View } from "./contract.js";
import { compactTree } from "./quick.js";

// A batch shares one source even if a fresh AX read renumbers its controls.
// Keep this small reference separate from the last tree so older commands
// retain their origin without retaining every previous window's contents.
export type InputSource = {
  app: string;
  window: number;
  displayTime?: number;
  submissionID?: string;
};
export type InputObservation = {
  kind: "observation";
  app: string;
  displayTime?: number;
  tree: string;
  source?: InputSource;
  // Only kept locally for the next observation, never serialized as a
  // control identity. AX indices can change when a control toggles.
  switches?: Map<string, { index: string; state: number }>;
};

function switches(view: View) {
  const matches = new Map<string, { index: string; state: number }>();
  const seen = new Set<string>();
  for (const [index, c] of Object.entries(view.controls ?? {}).slice(0, 170)) {
    const box = view.elements[index];
    if (c.role !== "AXCheckBox" || !c.title.trim() || !box || box[2] <= 0 || box[3] <= 0) continue;
    const identity = JSON.stringify([view.pid, view.app, view.window, c.title, ...box]);
    if (seen.has(identity)) {
      matches.delete(identity);
      continue;
    }
    seen.add(identity);
    const state = c.toggleState;
    if (state === 0 || state === 1 || state === 2) matches.set(identity, { index, state });
  }
  return matches.size ? matches : undefined;
}

// Compare only unambiguous controls in the same application instance and
// window. A delivered key does not establish which control it affected.
export function switchEffects(prior: InputObservation | undefined, view: View) {
  if (!prior?.switches) return;
  const current = switches(view);
  if (!current) return;
  const evidence: Record<string, { before: number; after: number }> = {};
  for (const [key, item] of current) {
    const before = prior.switches.get(key)?.state;
    if (before != null) evidence[item.index] = { before, after: item.state };
  }
  return Object.keys(evidence).length ? evidence : undefined;
}
export function beforeInput(view: View, submissionID?: string): InputObservation {
  const displayTime = view.frame?.displayTime ?? view.frame?.capturedAt;
  return {
    kind: "observation",
    displayTime,
    app: view.app,
    tree: compactTree(view).tree,
    switches: switches(view),
    source: { app: view.app, window: view.window, displayTime, submissionID },
  };
}

// Previous windows are evidence, never action targets. This context lives
// for one request and is cleared on steering.
export interface PriorWindow {
  app: string;
  content: string;
  image?: string;
  // Native observation from this request, never generated notes or a
  // clipboard excerpt. This flag never appears in the model's vocabulary.
  readonly observed?: true;
}

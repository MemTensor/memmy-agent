import type { Plan, Step } from "./contract.js";

type Notes = NonNullable<Plan["progress"]>;
type Checkpoint = Readonly<{ after: number; observed: string }>;
type Effect = "same_view" | "view_changed" | "window_changed" | "unobserved";

// Exactly one in-memory handoff can be offered to the next submission.
// No native handles, media, clipboard payloads or approvals are transferred.
export type TaskHandoff = Readonly<{
  taskID: number;
  requests: readonly string[];
  remaining: readonly string[];
  recentInputs: readonly Step["op"][];
  uncertain: boolean;
}>;

export type WorkSnapshot = Readonly<{
  earlierTask?: TaskHandoff;
  turn: number;
  delivered: number;
  effect?: Effect;
  checkpoints?: readonly Checkpoint[];
  notes?: Readonly<Notes>;
  recovery?: string;
  interrupted?: true;
}>;

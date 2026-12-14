import { z } from "zod";

export const axAttemptRecord = z.object({
  recordType: z.literal("capture_ax_attempt"),
  timestamp: z.string().datetime(),
  outcome: z.enum(["full", "unchanged", "partial", "dropped", "unknown"]),
});
export type AxAttemptRecord = z.infer<typeof axAttemptRecord>;

/** One outcome per authorized native traversal, independent of the number of normalized actions. */
export function macAxAttempt(event: Record<string, unknown>, persisted: boolean,
  previousId?: string): AxAttemptRecord["outcome"] | null {
  const tree = event.ax as Record<string, unknown> | undefined;
  if (event.axSnapshotAttempted !== true && tree?.mode !== "fullTree") return null;
  if (event.axSnapshotOutcome === "unchanged_empty") return "dropped";
  if (event.axSnapshotOutcome === "unchanged_complete" || event.axSnapshotOutcome === "unchanged_partial") {
    // A shared collector can have a baseline that this writer was never allowed to see.
    if (!previousId || previousId !== event.axSnapshotBaselineId) return "unknown";
    return event.axSnapshotOutcome === "unchanged_partial" ? "partial" : "unchanged";
  }
  if (tree?.mode !== "fullTree" || typeof tree.text !== "string" || !tree.text.trim()) return "dropped";
  if (tree.truncated === true || (Number.isSafeInteger(tree.readFailures) && Number(tree.readFailures) > 0)) return "partial";
  if (tree.truncated !== false || tree.readFailures !== 0) return "unknown";
  return persisted ? "full" : "unchanged";
}

export class AxCoverageAccumulator {
  private readonly counts = { attempted: 0, full: 0, unchanged: 0, partial: 0, dropped: 0, unknown: 0 };

  add({ outcome }: AxAttemptRecord): void {
    this.counts.attempted++;
    this.counts[outcome]++;
  }

  snapshot() {
    const { attempted, partial, dropped, unknown } = this.counts;
    const quality = partial || dropped ? "limited" : unknown || !attempted ? "unknown" : "no_known_limit";
    return { quality, ...this.counts } as const;
  }
}

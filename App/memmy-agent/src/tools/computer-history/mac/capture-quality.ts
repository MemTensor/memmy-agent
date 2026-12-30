import { z } from "zod";
import { recordingGapRecord } from "../core/recorder-checkpoint.js";
import { AxCoverageAccumulator, axAttemptRecord } from "./ax-attempt-coverage.js";
import { CAPTURE_ISSUE_CODES, captureGapRecord, captureHealthSignal } from "./recorder-health.js";

const count = z.number().int().nonnegative().safe();
const quality = z.enum(["limited", "unknown", "no_known_limit"]);
const diagnostic = z.object({
  code: z.string().refine(code => CAPTURE_ISSUE_CODES.has(code)), count: count.positive(),
  firstObservedAt: z.string().datetime({ precision: 3 }), lastObservedAt: z.string().datetime({ precision: 3 }),
});

// Only these content-free fields may cross from a saved Markdown header into provenance.
const qualityFields = z.object({
  capture_complete_scope: z.literal("segment_finalized"),
  coverage_scope: z.literal("supplied_records_only"),
  coverage_quality: quality,
  coverage_degraded: z.boolean(),
  ax_snapshot_records: count,
  ax_partial_records: count,
  ax_empty_records: count,
  ax_quality_unknown_records: count,
  ax_unbased_diff_records: count,
  ax_attempt_coverage: z.object({
    quality, attempted: count, full: count, unchanged: count, partial: count, dropped: count, unknown: count,
  }).optional(),
  capture_diagnostic_count: count,
  capture_gap_count: count,
  capture_incomplete_boundaries: count,
  capture_malformed_records: count,
  capture_diagnostic_points: z.array(diagnostic).max(CAPTURE_ISSUE_CODES.size),
});
export type CaptureQualityFields = z.infer<typeof qualityFields> | { coverage_quality: "unknown" };
const add = (n: number, delta: number) => Math.min(Number.MAX_SAFE_INTEGER, n + delta);

/** Count sampled records and authorized attempts independently. Only explicit gaps count as gaps. */
export function summarizeCaptureQuality(records: readonly Record<string, unknown>[], malformedRecords = 0) {
  let snapshotRecords = 0, partialRecords = 0, emptyRecords = 0, unknownQualityRecords = 0;
  let unbasedDiffRecords = 0, diagnosticCount = 0, gapCount = 0, incompleteBoundaries = 0;
  const points = new Map<string, z.infer<typeof diagnostic>>();
  const attempts = new AxCoverageAccumulator();
  const baselines = new Set<string>();
  for (const record of records) {
    if (record.recordType === "human_history_metadata") baselines.clear();
    if (record.recordType === "capture_ax_attempt") {
      const attempt = axAttemptRecord.safeParse(record);
      if (!attempt.success) { malformedRecords++; baselines.clear(); continue; }
      attempts.add(attempt.data);
      if (attempt.data.outcome === "dropped") baselines.clear();
      continue;
    }
    if (record.recordType === "capture_gap") {
      baselines.clear();
      const gap = captureGapRecord(record);
      if (gap) gapCount = add(gapCount, gap.count);
      else malformedRecords++;
      continue;
    }
    if (record.recordType === "capture_health") {
      const signal = captureHealthSignal(record);
      if (!signal) { malformedRecords++; continue; }
      const { code, count = 1, timestamp } = signal;
      if (!CAPTURE_ISSUE_CODES.has(code)) continue;
      diagnosticCount = add(diagnosticCount, count);
      const prev = points.get(code);
      points.set(code, { code, count: add(prev?.count ?? 0, count),
        firstObservedAt: prev && prev.firstObservedAt < timestamp ? prev.firstObservedAt : timestamp,
        lastObservedAt: prev && prev.lastObservedAt > timestamp ? prev.lastObservedAt : timestamp });
      continue;
    }
    if (record.recordType !== "human_event") continue;
    if (record.eventType === "recording_started" || record.eventType === "recording_stopped") baselines.clear();
    if (record.eventType === "recording_gap") {
      baselines.clear();
      if (recordingGapRecord.safeParse(record).success) gapCount = add(gapCount, 1);
      else malformedRecords++;
      continue;
    }
    if (record.eventType === "recording_checkpoint") {
      if ((record.details as Record<string, unknown> | undefined)?.boundaryIncomplete === true) {
        incompleteBoundaries++;
        baselines.clear();
      }
      continue;
    }
    const ax = record.ax as Record<string, unknown> | undefined;
    if (typeof ax?.text !== "string" || (ax.mode !== "fullTree" && ax.mode !== "diffFromPrevious")) continue;
    snapshotRecords++;
    const empty = !ax.text.trim();
    if (empty) emptyRecords++;
    if (ax.truncated === true || (typeof ax.readFailures === "number" && ax.readFailures > 0)) partialRecords++;
    if (typeof ax.truncated !== "boolean" || !Number.isSafeInteger(ax.readFailures) || Number(ax.readFailures) < 0) {
      unknownQualityRecords++;
    }
    const app = record.application as Record<string, unknown> | undefined;
    const key = typeof ax.windowKey === "string" && ax.windowKey
      ? `${app?.bundleId ?? app?.name ?? ""}\0${ax.windowKey}` : "";
    if (ax.mode === "diffFromPrevious" && (!key || !baselines.has(key))) unbasedDiffRecords++;
    if (empty) baselines.delete(key);
    else if (key && ax.mode === "fullTree") baselines.add(key);
  }
  const axAttemptCoverage = attempts.snapshot();
  const degraded = axAttemptCoverage.quality === "limited" || partialRecords > 0 || emptyRecords > 0
    || unbasedDiffRecords > 0 || diagnosticCount > 0 || gapCount > 0 || incompleteBoundaries > 0;
  return {
    capture_complete_scope: "segment_finalized", coverage_scope: "supplied_records_only",
    coverage_quality: degraded ? "limited" : !snapshotRecords || unknownQualityRecords || malformedRecords
      || axAttemptCoverage.unknown ? "unknown" : "no_known_limit",
    coverage_degraded: degraded, ax_snapshot_records: snapshotRecords, ax_partial_records: partialRecords,
    ax_empty_records: emptyRecords, ax_quality_unknown_records: unknownQualityRecords, ax_unbased_diff_records: unbasedDiffRecords,
    ...(axAttemptCoverage.attempted ? { ax_attempt_coverage: axAttemptCoverage } : {}),
    capture_diagnostic_count: diagnosticCount, capture_gap_count: gapCount, capture_incomplete_boundaries: incompleteBoundaries,
    capture_malformed_records: malformedRecords, capture_diagnostic_points: [...points.values()].sort((a, b) => a.code.localeCompare(b.code)),
  } satisfies z.infer<typeof qualityFields>;
}

export function captureQualityFrontmatter(fields: ReturnType<typeof summarizeCaptureQuality>): string {
  return Object.entries(fields).map(([key, value]) =>
    `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}\n`).join("");
}

export function captureQualityFromMarkdown(markdown: string): CaptureQualityFields {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown)?.[1];
  const fields: Record<string, unknown> = {};
  for (const line of header?.split(/\r?\n/u) ?? []) {
    const key = line.slice(0, line.indexOf(":"));
    if (!Object.hasOwn(qualityFields.shape, key)) continue;
    const value = line.slice(key.length + 1).trim();
    try { fields[key] = JSON.parse(value); } catch { fields[key] = value; }
  }
  const parsed = qualityFields.safeParse(fields);
  return parsed.success ? parsed.data : { coverage_quality: "unknown" };
}

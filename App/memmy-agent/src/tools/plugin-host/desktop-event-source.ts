import { CAPTURE_ISSUE_CODES } from "../computer-history/mac/recorder-health.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { EventCaptureSource } from "../computer-history/core/event-capture-source.js";
import { startEventWriter } from "../desktop-capture/native-observer.js";
import { checkpointWriter } from "../computer-history/core/writer-checkpoint.js";
import { CaptureCoverageGaps } from "../computer-history/core/coverage-gaps.js";
import { defaultSettingsFile } from "../computer-history/mac/settings-store.js";

export const desktopEventSource: EventCaptureSource = {
  async acquireEventCapture(directory, consentedAt, endTime) {
    const file = path.join(directory, "desktop-input.jsonl");
    const script = fileURLToPath(new URL("./record-demonstration.js", import.meta.url));
    const child = startEventWriter(script, ["--out", file, "--no-screenshots", "--capture-search-text", "--capture-text",
      "--consented-at", new Date(consentedAt).toISOString(),
      ...(process.platform === "win32" ? ["--browser-authority", path.join(path.dirname(defaultSettingsFile()), "browser-authority.json")] : [])], { recipient: {
        kind: "teach", directory, session: path.basename(directory), since: consentedAt,
        until: endTime ?? (() => Infinity),
      } });
    child.stderr.resume();
    let alive = true, ready = false, heartbeat = 0;
    const closed = new Promise<void>(resolve => child.once("close", () => { alive = false; resolve(); }));
    child.on("error", () => { alive = false; });
    child.stdin.on("error", () => { /* Pending checkpoints observe writer exit. */ });
    const gaps = new CaptureCoverageGaps();
    const recoveredBy: Record<string, string[]> = {
      observer_ready: ["observer_unavailable", "observer_notifications_unavailable"],
      input_monitoring_ready: ["input_monitoring_unavailable"],
      ax_snapshot_ready: ["ax_snapshot_failed"],
    };
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", line => {
      if (!line.startsWith("[recorder-health] ")) return;
      try {
        const { code, timestamp } = JSON.parse(line.slice("[recorder-health] ".length));
        const at = Date.parse(timestamp);
        if (!Number.isFinite(at)) return;
        if (code === "observer_ready" || code === "heartbeat") {
          if (heartbeat && at - heartbeat > 60_000) gaps.add("heartbeat_missing", heartbeat + 60_000, at - 1);
          heartbeat = Math.max(heartbeat, at);
        }
        if (code === "observer_ready") ready = true;
        if (["observer_unavailable", "observer_notifications_unavailable", "input_monitoring_unavailable", "ax_snapshot_failed"].includes(code)) {
          gaps.setUnavailable(code, at, true);
        } else if (CAPTURE_ISSUE_CODES.has(code)) {
          gaps.add(code, at);
        }
        for (const recovered of recoveredBy[code] ?? []) gaps.setUnavailable(recovered, at, false);
      } catch { /* Unsupported diagnostics contain no evidence. */ }
    });
    let released = false;
    return {
      async checkpoint(range) {
        const fence = await checkpointWriter(child, range);
        const running = alive && !released && child.exitCode === null && child.signalCode === null;
        const from = range ? Date.parse(range.from) : 0;
        const durable = fence.watermark?.bytes;
        const issues = new Set(fence.issues);
        const boundaryConfirmed = fence.complete || (durable !== undefined && !issues.has("native_checkpoint_incomplete"));
        // macOS flushes pending faults at the marker, even when their timestamps
        // precede this range. A missing boundary or an unaccounted fault still counts.
        if (process.platform === "darwin" && boundaryConfirmed) {
          for (const code of issues) if (gaps.recoveredBefore(code, from)) issues.delete(code);
        }
        const historicalFaultsOnly = !!fence.issues?.length && issues.size === 0;
        for (const code of gaps.within(from, Date.parse(fence.through))) issues.add(code);
        if (heartbeat && Date.parse(fence.through) - heartbeat > 60_000) issues.add("heartbeat_missing");
        const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
        if (durable !== undefined && durable > size) throw new Error("capture_invalid_watermark");
        const complete = running && (fence.complete || historicalFaultsOnly) && (fence.rangeEvaluated || ready) && !issues.size;
        return { running: running && size > 0, complete,
          boundaryConfirmed,
          rangeEvaluated: fence.rangeEvaluated, streams: [{ id: "desktop", file, size: durable ?? size }],
          limitations: [process.platform === "win32" ? "foreground_events_and_accessibility_only" : "foreground_accessibility_only", "screenshots_and_audio_not_recorded",
            ...Array.from(issues, code => `Capture coverage is incomplete (${code}).`)] };
      },
      async release() {
        if (!released && alive) child.kill("SIGTERM");
        released = true;
        const timer = setTimeout(() => { if (alive) child.kill("SIGKILL"); }, 3000);
        try { await closed; } finally { clearTimeout(timer); fs.rmSync(file, { force: true }); }
      },
    };
  },
};

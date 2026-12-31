import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { LegacyHistorySummaryUsage } from "../../../src/integrations/byok-token-usage/history-summary-usage.js";

it("retries old receipts by original ID after restart and retains uncertain attempts without billing them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-ch-usage-"));
  const file = path.join(dir, "outbox.json");
  const recordEvent = vi.fn().mockRejectedValueOnce(new Error("lost acknowledgement")).mockResolvedValue(undefined);
  const context = { presetId: "fixture", provider: "openai", model: "summary" };
  const createdAt = new Date().toISOString();
  const intent = { state: "intent", id: randomUUID(), context, createdAt };
  const event = { ...context, createdAt, id: randomUUID(), kind: "memory_summary", source: "memory", capability: "memory_summary",
    metadata: { operation: "history.summary" }, inputTokens: 20, outputTokens: 10, totalTokens: 30,
    cachedInputTokens: 0, cacheCreationInputTokens: 0 };
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [intent, { state: "event", event }] }));
    await expect(new LegacyHistorySummaryUsage(file, { recordEvent }).flush()).rejects.toThrow("lost acknowledgement");
    const restarted = new LegacyHistorySummaryUsage(file, { recordEvent });
    await Promise.all([restarted.flush(), restarted.flush()]);
    await restarted.flush();
    expect(recordEvent.mock.calls.map(([value]) => value.id)).toEqual([event.id, event.id]);
    expect(recordEvent.mock.calls[1][0]).toMatchObject({ ...event, operationId: event.id });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).entries).toEqual([{ ...intent, state: "unresolved" }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

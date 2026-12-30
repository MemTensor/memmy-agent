import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ByokTokenUsageEvent, ByokTokenUsageClient } from "./types.js";

type SummaryContext = { presetId: string; provider: string; model: string };
type Entry = { state: "intent" | "unresolved"; id: string; context: SummaryContext; createdAt: string }
  | { state: "event"; event: ByokTokenUsageEvent };
type Outbox = { version: 1; entries: Entry[] };
// Only pre-upgrade attempts can be present. Keep their original event IDs for
// idempotent delivery and preserve uncertain attempts without estimating usage.
export class LegacyHistorySummaryUsage {
  private pending?: Promise<void>;

  constructor(private readonly outboxPath: string, private readonly client: ByokTokenUsageClient) {}

  flush(): Promise<void> {
    this.pending ??= this.flushQueued().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async flushQueued(): Promise<void> {
    let box = this.read();
    if (box.entries.some(entry => entry.state === "intent")) {
      box = retainUnresolved({ version: 1, entries: box.entries.map(entry =>
        entry.state === "intent" ? { ...entry, state: "unresolved" } : entry) });
      this.save(box);
    }
    for (const entry of box.entries) {
      if (entry.state !== "event") continue;
      await this.client.recordEvent(entry.event, { requireRuntime: true });
      box = { version: 1, entries: box.entries.filter(value => value !== entry) };
      this.save(box);
    }
  }

  private read(): Outbox {
    if (!fs.existsSync(this.outboxPath)) return { version: 1, entries: [] };
    const parsed = JSON.parse(fs.readFileSync(this.outboxPath, "utf8"));
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) throw new Error("invalid_outbox");
    const entries: Entry[] = parsed.entries.map((entry: any) => {
      if (entry?.state === "intent" || entry?.state === "unresolved") {
        return { state: entry.state, id: cleanId(entry.id), context: cleanContext(entry.context), createdAt: cleanDate(entry.createdAt) };
      }
      if (entry?.state !== "event") throw new Error("invalid_outbox");
      const event = entry.event;
      if (event?.kind !== "memory_summary" || event.source !== "memory" || event.capability !== "memory_summary"
        || event.metadata?.operation !== "history.summary") throw new Error("invalid_outbox");
      const id = cleanId(event.id);
      const context = cleanContext(event);
      const counters = {
        inputTokens: cleanCounter(event.inputTokens), outputTokens: cleanCounter(event.outputTokens),
        totalTokens: cleanCounter(event.totalTokens), cachedInputTokens: cleanCounter(event.cachedInputTokens),
        cacheCreationInputTokens: cleanCounter(event.cacheCreationInputTokens),
      };
      return { state: "event", event: {
        id, operationId: id, ...context, kind: "memory_summary", source: "memory", capability: "memory_summary",
        ...counters, rawUsage: tokenCounters(counters), metadata: { operation: "history.summary" }, createdAt: cleanDate(event.createdAt),
      } };
    });
    return { version: 1, entries };
  }

  private save(box: Outbox): void {
    const dir = path.dirname(this.outboxPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const temporary = path.join(dir, `.outbox-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(temporary, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify(box), "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, this.outboxPath);
      // Directory syncing is unsupported by Windows. The file itself is
      // already synced before atomic replacement on both platforms.
      if (process.platform !== "win32") {
        const dirFd = fs.openSync(dir, "r");
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
}

function retainUnresolved(box: Outbox): Outbox {
  const latest = new Set(box.entries.filter((entry) => entry.state === "unresolved")
    .sort((left, right) => Date.parse((left as Exclude<Entry, { state: "event" }>).createdAt)
      - Date.parse((right as Exclude<Entry, { state: "event" }>).createdAt)).slice(-100));
  return { version: 1, entries: box.entries.filter((entry) => entry.state !== "unresolved" || latest.has(entry)) };
}

function cleanContext(context: SummaryContext): SummaryContext {
  return { presetId: cleanIdentifier(context?.presetId), provider: cleanIdentifier(context?.provider), model: cleanIdentifier(context?.model) };
}

function cleanIdentifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1_024) throw new Error("invalid_usage_identifier");
  return value.trim();
}

function cleanId(value: unknown): string {
  const id = cleanIdentifier(value);
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id)) throw new Error("invalid_usage_id");
  return id;
}

function cleanDate(value: unknown): string {
  const date = cleanIdentifier(value);
  if (!Number.isFinite(Date.parse(date))) throw new Error("invalid_usage_date");
  return date;
}

function cleanCounter(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("invalid_usage_counter");
  return value;
}

function tokenCounters(usage: { inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens: number; cacheCreationInputTokens: number }): Record<string, number> {
  return {
    prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.totalTokens,
    cached_tokens: usage.cachedInputTokens, cache_creation_input_tokens: usage.cacheCreationInputTokens,
  };
}

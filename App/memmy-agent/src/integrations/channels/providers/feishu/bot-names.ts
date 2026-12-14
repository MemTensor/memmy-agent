import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type BotNameLedger = { version: 1; feishuAppIds: string[] };
const ledgerName = "im-bot-names.json";

/** Counts distinct successful registrations observed by this employee on this device; no platform creation claim. */
export class ImBotNames {
  private readonly transientAppIds = new Set<string>();

  prepare(directory?: string) {
    const seen = this.read(directory);
    const ordinal = seen.length + 1;
    return {
      name: ordinal === 1 ? "MemMate Bot" : `MemMate Bot ${ordinal}`,
      // Synchronous commit keeps the registration's cancellation check and local write in the same turn.
      confirm: (appId: string) => {
        const current = this.read(directory);
        if (current.includes(appId)) return;
        if (!directory) { this.transientAppIds.add(appId); return; }
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const temporary = join(directory, `${ledgerName}.${randomUUID()}.tmp`);
        try {
          writeFileSync(temporary, JSON.stringify({ version: 1, feishuAppIds: [...current, appId] } satisfies BotNameLedger), { mode: 0o600, flag: "wx" });
          renameSync(temporary, join(directory, ledgerName));
        } finally { rmSync(temporary, { force: true }); }
      }
    };
  }

  private read(directory?: string): string[] {
    if (!directory) return [...this.transientAppIds];
    let source: string;
    try { source = readFileSync(join(directory, ledgerName), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const value = JSON.parse(source) as Partial<BotNameLedger>;
    if (value.version !== 1 || !Array.isArray(value.feishuAppIds) || value.feishuAppIds.some(id => typeof id !== "string" || !id)) throw new Error("Invalid local IM bot name history");
    return [...new Set(value.feishuAppIds)];
  }
}

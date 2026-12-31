import { basename } from "node:path";
import { discoverClaudeCodeSessions } from "@memmy/agent-source-readers/adapters/claude-code/project-discovery";
import { isRecord, text } from "@memmy/agent-source-core";

export const CLAUDE_CODE_SOURCE_ID = "claude_code";

/** Claude Desktop forks copy rows with their original session ID. Only the filename identifies the selected task. */
export function claudeFileSessionId(filePath: string): string {
  return basename(filePath, ".jsonl");
}

export async function discoverClaudeSessionFiles(root: string, window?: number, conversationIds?: readonly string[]) {
  const files = await discoverClaudeCodeSessions({ root, order: "recent_first", maxSessions: window, conversationIds });
  const byId = new Map<string, (typeof files)[number]>();
  for (const file of files) {
    const id = claudeFileSessionId(file.sessionFilePath);
    if (!byId.has(id)) byId.set(id, file);
  }
  return byId;
}

type ClaudeRowScope = "own" | "inherited" | "skip";

/** The fork's file carries a snapshot of the earlier turns, not a live link to its parent. */
export function trackClaudeFileScope(conversationId: string, initial?: unknown) {
  const previous = isRecord(initial) ? initial : undefined;
  let ownStarted = previous?.ownStarted === true;
  let sawInherited = previous?.sawInherited === true;
  return {
    observe(row: Record<string, unknown>, humanQuestion: boolean): ClaudeRowScope {
      if (row.isSidechain === true) return "skip";
      const rowId = text(row.sessionId);
      if (rowId && rowId !== conversationId) {
        if (ownStarted) return "skip";
        if (humanQuestion) sawInherited = true;
        return "inherited";
      }
      // Older Claude rows can omit the ID; while reading a known copied prefix they stay in that prefix.
      if (!rowId && sawInherited && !ownStarted) return "inherited";
      if (humanQuestion) ownStarted = true;
      return "own";
    },
    current: () => ({ ownStarted, sawInherited })
  };
}

const TITLE_FIELDS: Readonly<Record<string, { field: string; rank: number } | undefined>> = {
  "custom-title": { field: "customTitle", rank: 3 },
  "ai-title": { field: "aiTitle", rank: 2 },
  "agent-name": { field: "agentName", rank: 1 }
};

interface ClaudeTitle {
  rank: number;
  value: string;
}

/** Keep the newest title of the highest-priority kind across incremental reads. */
export function trackClaudeFileTitle(initial?: unknown) {
  let current: ClaudeTitle | undefined = isRecord(initial) && typeof initial.rank === "number" && typeof initial.value === "string"
    ? { rank: initial.rank, value: initial.value }
    : undefined;
  return {
    observe(row: Record<string, unknown>): string | undefined {
      const type = text(row.type);
      const spec = Object.hasOwn(TITLE_FIELDS, type) ? TITLE_FIELDS[type] : undefined;
      if (!spec || spec.rank < (current?.rank ?? 0)) return undefined;
      const value = text(row[spec.field]).trim() || text(row.title).trim();
      if (!value) return undefined;
      current = { rank: spec.rank, value };
      return value;
    },
    current: () => current
  };
}

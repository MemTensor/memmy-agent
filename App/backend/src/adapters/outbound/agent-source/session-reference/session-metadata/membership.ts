import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { createDirectoryResolver } from "../../../../../shared/session-path.js";
import { cursorWorkspaceGroup, directoryGroup, readCursorWorkspaces, readHermesWorkspaces } from "../session-group.js";

export const FROM_TRANSCRIPT = Symbol("transcript");

/** These hosts can move a session by updating just an index, without rewriting a single message. */
export function indexedGroup(adapter: SourceAdapter, conversationId: string): string | null | typeof FROM_TRANSCRIPT | undefined {
  const { sourceId, dataPath } = adapter.descriptor;
  let db: DatabaseSync | undefined;
  try {
    let workspacePath: string | null;
    switch (sourceId) {
      case "openclaw":
        // The adapter has no workspace column. Only an independent session selection can grant access.
        return null;
      case "cursor": {
        const path = readCursorWorkspaces(dataPath, conversationId)(conversationId);
        return path === undefined ? FROM_TRANSCRIPT : cursorWorkspaceGroup(path)?.id ?? null;
      }
      case "opencode": {
        db = new DatabaseSync(dataPath, { readOnly: true });
        // Follow the turn reader's schema choice. Upgrades retain a stale copy of the old session table.
        const v2 = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('session_v2','session_message')").get()?.n === 2;
        const row = db.prepare(v2 ? "SELECT directory FROM session_v2 WHERE id=?" : "SELECT directory FROM session WHERE id=?").get(conversationId);
        if (!row) return undefined;
        workspacePath = typeof row.directory === "string" ? row.directory : null;
        break;
      }
      case "hermes": {
        const current = readHermesWorkspaces(dataPath, conversationId).get(conversationId);
        if (current === undefined) return FROM_TRANSCRIPT;
        workspacePath = current;
        break;
      }
      case "antigravity": {
        db = new DatabaseSync(join(dataPath, "conversation_summaries.db"), { readOnly: true });
        const row = db.prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id=?").get(conversationId);
        if (!row) return undefined;
        const uris: unknown = JSON.parse(String(row.workspace_uris));
        const uri = Array.isArray(uris) && uris.find(entry => typeof entry === "string" && entry.startsWith("file://"));
        workspacePath = uri ? fileURLToPath(uri) : null;
        break;
      }
      default:
        return FROM_TRANSCRIPT;
    }
    return directoryGroup(createDirectoryResolver()(workspacePath))?.id ?? null;
  } catch {
    // A temporarily unreadable index is not evidence that the queued group still applies.
    return undefined;
  } finally {
    db?.close();
  }
}

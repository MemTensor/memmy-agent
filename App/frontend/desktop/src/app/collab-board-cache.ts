import type { CollabMember, CollabSessionPage } from "../api/collab-client.js";

type Section = "tasks" | "members" | "overview";
const prefix = "memmy.collab.board.v1:";
const boards = new Map<string, BoardCache>();

// Only a project returned by the signed-in account's project list may open a cache.
// A discarded handle cannot write back, even if the same project is joined again.
export class BoardCache {
  readonly controller = new AbortController();
  page?: CollabSessionPage;
  members?: readonly Pick<CollabMember, "userId" | "name" | "mine" | "acceptAssist">[];
  constructor(readonly key: string, readonly persistent: boolean) {}

  read<T>(section: Section, parse: (input: unknown) => T): T | undefined {
    if (!this.persistent || this.controller.signal.aborted) return;
    try {
      const raw = window.localStorage.getItem(this.key + section);
      if (raw) return parse(JSON.parse(raw));
    } catch {
      // Invalid or unavailable storage is just a cold start.
    }
  }

  write(section: Section, value?: unknown) {
    if (!this.persistent || this.controller.signal.aborted) return;
    const key = this.key + section;
    try {
      const raw = value === undefined ? null : JSON.stringify(value);
      if (raw && raw.length <= 256_000) {
        if (window.localStorage.getItem(key) !== raw) window.localStorage.setItem(key, raw);
        return;
      }
    } catch {
      // On quota errors drop the older copy so it cannot return after a restart.
    }
    try { window.localStorage.removeItem(key); } catch { /* Memory only. */ }
  }
}

export function boardCache(account: string, project: string): BoardCache {
  const key = prefix + encodeURIComponent(account) + ":" + encodeURIComponent(project) + ":";
  let cache = boards.get(key);
  if (!cache) {
    cache = new BoardCache(key, !!account);
    boards.set(key, cache);
  }
  return cache;
}

// Also prune persisted projects that have not been opened in this renderer yet.
export function pruneBoardCaches(remove: (project: string, account: string) => boolean) {
  const matches = (key: string) => {
    if (!key.startsWith(prefix)) return false;
    const [account, project] = key.slice(prefix.length).split(":");
    if (account === undefined || project === undefined) return false;
    try { return remove(decodeURIComponent(project), decodeURIComponent(account)); } catch { return true; }
  };
  for (const [key, cache] of boards) {
    if (!matches(key)) continue;
    boards.delete(key);
    cache.controller.abort();
  }
  try {
    const storage = window.localStorage;
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key && matches(key)) storage.removeItem(key);
    }
  } catch { /* Storage may be disabled. */ }
}

export function lostProjectAccess(error: unknown, includeMissing = true) {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  return error.status === 401 || error.status === 403 || (includeMissing && error.status === 404);
}

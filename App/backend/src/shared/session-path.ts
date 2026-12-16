import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The organizing unit a session belongs to. Sessions outside every unit have no group. */
export interface LocalSessionGroup {
  /** Stable within one agent: a project ID or a directory path. */
  id: string;
  label: string;
  /** Full directory or workspace file, shown on hover; null for units that span several directories. */
  path: string | null;
}

/** Decides each session's group for one agent; built once per scan. */
export type SessionGrouper = (session: { workspacePath: string | null; conversationId: string }) => LocalSessionGroup | null;

/**
 * These paths all come from local stores, so Windows uses backslashes: they are normalized to `/` before depth
 * comparison or taking the last segment, which makes the same logic correct on both platforms without branching on
 * the platform.
 *
 * <p>Windows has another form: the long-path prefix `\\?\C:\…` produced by Rust's `canonicalize`, and UNC's
 * `\\?\UNC\server\share`. The project directories the Codex desktop client creates for itself are recorded in the
 * index in this form, while the registered project root is `C:\…`; unless the prefix is stripped, `\\?\C:\x\y` and
 * `C:\x\y` never resolve to a containment relation and the session falls into "conversations outside a project".</p>
 */
function withForwardSlashes(path: string): string {
  return withoutExtendedPrefix(trimSeparators(path).replace(/\\/gu, "/"));
}

/**
 * Strips the Windows long-path prefix: `\\?\C:\…` → `C:\…`, `\\?\UNC\server\share` → `\\server\share`; the
 * separator style is preserved.
 */
function withoutExtendedPrefix(path: string): string {
  const unc = /^([/\\])\1\?[/\\]unc[/\\]/iu.exec(path);
  if (unc) return `${unc[1]}${unc[1]}${path.slice(unc[0].length)}`;
  return path.replace(/^[/\\]{2}\?[/\\](?=[a-zA-Z]:[/\\])/u, "");
}

/**
 * Strips trailing separators, including a trailing backslash, since otherwise the same directory would produce two
 * different ids.
 */
export function trimSeparators(path: string): string {
  return withoutExtendedPrefix(path.replace(/[/\\]+$/u, ""));
}

/** The last directory name (or file name). */
export function directoryName(path: string): string {
  const normalized = withForwardSlashes(path);
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** Whether the target is the base directory itself or something under it. */
export function isSameOrInside(target: string, base: string): boolean {
  const left = withForwardSlashes(target);
  const right = withForwardSlashes(base);
  return left === right || left.startsWith(`${right}/`);
}

/** The main checkout of a git worktree, read from the `gitdir: <repo>/.git/worktrees/<name>` line in its .git file. */
export function mainCheckoutOf(gitFileContent: string): string | null {
  const gitdir = /^gitdir:\s*(.+?)\s*$/mu.exec(gitFileContent)?.[1];
  const match = gitdir ? /^(.*)\/\.git\/worktrees\/[^/]+\/?$/u.exec(gitdir) : null;
  return match?.[1] || null;
}

/**
 * Agents run tasks in git worktrees (WorkBuddy, Claude Code, Codex); those belong with the repository they were
 * created from, not one group per worktree.
 */
export function createDirectoryResolver(): (path: string | null) => string | null {
  const resolved = new Map<string, string>();
  return (path) => {
    if (!path) {
      return null;
    }
    let main = resolved.get(path);
    if (main === undefined) {
      try {
        main = mainCheckoutOf(readFileSync(join(path, ".git"), "utf8")) ?? path;
      } catch {
        main = path;
      }
      resolved.set(path, main);
    }
    return main;
  };
}

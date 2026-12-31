import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { id } from "./contracts.js";

const workspaceLink = z.object({ accountId: id, projectId: id, localProjectId: id });

/** Read the desktop's existing collaboration links without changing their lifecycle. */
export function readCollaborationWorkspaces(projectsDir: string, accountId: string): Map<string, string> {
  const workspaces = new Map<string, string>();
  let entries: Dirent[];
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return workspaces;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const link = workspaceLink.safeParse(JSON.parse(readFileSync(join(projectsDir, entry.name, "links.json"), "utf8")));
      if (link.success && link.data.accountId === accountId) {
        workspaces.set(link.data.projectId, link.data.localProjectId);
      }
    } catch { /* An absent or invalid link grants no workspace access. */ }
  }
  return workspaces;
}

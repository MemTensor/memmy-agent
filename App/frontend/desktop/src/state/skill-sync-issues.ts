import type { ScanResult, ScanVersion } from "@memmy/local-api-contracts";
import type { AgentSourceScanCompletion } from "./app-actions.js";

type Skills = NonNullable<ScanResult["skills"]>;

export interface SkillSyncIssue {
  sourceId: string;
  skills: Skills;
  version?: ScanVersion;
  dismissed?: boolean;
}

export function hasSkillIssue(skills: Skills) {
  return skills.format > 0 || skills.unknown > 0 || skills.failed > 0 ||
    Object.values(skills.failures ?? {}).some(count => count > 0);
}

/** Apply only accepted completions. A conversation result alone cannot clear a skill failure. */
export function updateSkillIssues(previous: SkillSyncIssue[], scan: AgentSourceScanCompletion) {
  if (!scan.results?.length || scan.status === "cancelled" || scan.status === "paused") return previous;
  const issues = new Map(previous.map(issue => [issue.sourceId, issue]));
  for (const { sourceId, skills } of scan.results) {
    if (!skills || ![skills.format, skills.unknown, skills.failed].every(n => Number.isSafeInteger(n) && n >= 0)) continue;
    if (hasSkillIssue(skills)) issues.set(sourceId, { sourceId, skills, version: scan.version });
    else issues.delete(sourceId);
  }
  return [...issues.values()];
}

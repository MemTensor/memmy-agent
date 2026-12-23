import { conversationScanErrors, type ScanResult, type ScanVersion } from "@memmy/local-api-contracts";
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

export function hasConversationError(result: ScanResult) {
  if (result.conversationErrorCount !== undefined) return result.conversationErrorCount > 0;
  if (result.errors.length) return conversationScanErrors(result).length > 0;
  return (result.errorCount ?? 0) > 0 && !(result.skills && hasSkillIssue(result.skills));
}

/** One decision for the original scan error, the skill banner and its dismiss action. */
export function failedConversationSources(scan?: AgentSourceScanCompletion | null) {
  const failed = new Set<string>();
  if (scan?.succeeded !== false || scan.status === "cancelled" || scan.status === "paused") return failed;
  const results = scan.results ?? [];
  for (const result of results) {
    if (hasConversationError(result)) failed.add(result.sourceId);
  }
  // A failed request with no per-source details still gets the original generic error.
  if (!failed.size && !results.some(result =>
    result.errors.length || result.errorCount || (result.skills && hasSkillIssue(result.skills)))) {
    failed.add(scan.sourceId);
  }
  return failed;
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

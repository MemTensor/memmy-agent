import { compareScanVersions, type AgentSourceView } from "@memmy/local-api-contracts";
import type { AgentSourceScanCompletion, AgentSourceScanProgress } from "../state/app-actions.js";
import type { AgentSourceScanErrorTranslator } from "./agent-source-scan-error.js";
import { failedConversationSources, hasSkillIssue, type SkillSyncIssue } from "../state/skill-sync-issues.js";
import { agentSourceDisplayName } from "./agent-source-logos.js";

type Translate = AgentSourceScanErrorTranslator;
type Sources = readonly Pick<AgentSourceView, "sourceId" | "displayName">[];
const count = (value: number) => value.toLocaleString("en-US");
const name = (id: string, sources: Sources, t: Translate) =>
  id === "all"
    ? t("memory.sync.all")
    : (sources.find((s) => s.sourceId === id)?.displayName ?? agentSourceDisplayName(id));

export const syncSteps = [
  "memory.sync.scanLabel",
  "memory.sync.addLabel",
  "memory.sync.skillsLabel",
  "memory.sync.finishLabel"
] as const;

export function describeSync(
  progress: AgentSourceScanProgress | null,
  sources: Sources,
  t: Translate,
  interrupted = false,
  delayed = false
) {
  const paused = progress?.phase === "stopped";
  const phase = paused ? progress.pausedPhase : progress?.phase;
  const agent = name(progress?.sourceId ?? "all", sources, t);
  const current = progress?.current ?? 0;
  const total = progress?.total ?? 0;
  const numbers = { current: count(current), total: count(total) };
  let step = 1;
  let title = t("memory.sync.scan");
  let body = current
    ? t(current === 1 ? "memory.sync.oneConversation" : "memory.sync.conversations", { count: numbers.current })
    : t("memory.sync.checking");
  let percent: number | null = null;
  if (phase === "add" || phase === "saving_messages" || phase === "summarize") {
    step = 2;
    title = t(phase === "add" ? "memory.sync.add" : "memory.sync.saving");
    body = total ? t("memory.sync.messages", numbers) : title;
  } else if (phase === "finding_skills" || phase === "skills") {
    step = 3;
    title = t(phase === "skills" && total ? "memory.sync.skills" : "memory.sync.finding");
    body =
      phase === "skills" && total
        ? t("memory.sync.processed", numbers)
        : current
          ? t(current === 1 ? "memory.sync.oneSkill" : "memory.sync.discovered", { count: numbers.current })
          : t("memory.sync.folders");
  } else if (phase === "finalizing" || phase === "done") {
    step = 4;
    title = t("memory.sync.finish");
    body = t("memory.sync.results");
  }
  if (total > 0 && (phase === "skills" || phase === "add" || phase === "saving_messages")) {
    percent = Math.min(100, Math.max(0, Math.floor((current * 100) / total)));
  }
  if (interrupted || paused) title = t(interrupted ? "memory.sync.interrupted" : "memory.sync.paused");
  else if (delayed && progress) body += " · " + t("memory.sync.processing");
  return { step, title: t("memory.sync.stage", { step, title }), body: agent + " · " + body, percent };
}

function incomplete({ skills }: SkillSyncIssue) {
  const details = skills.failures;
  if (details?.busy || details?.write || details?.history || details?.catalog) return true;
  return !details?.read && skills.failed > 0 && skills.reason !== "read";
}

/** Keep the actual reasons intact. Only the banner collapses C > A > B. */
export function describeSkillWarning(
  issues: readonly SkillSyncIssue[], sources: Sources, t: Translate, completion?: AgentSourceScanCompletion | null
) {
  const failed = failedConversationSources(completion);
  const visible = issues.filter(issue => !issue.dismissed && !failed.has(issue.sourceId));
  if (!visible.length) return null;
  const order = new Map(sources.map((source, index) => [source.sourceId, index]));
  const rank = (id: string) => order.get(id) ?? sources.length;
  visible.sort((a, b) => Number(incomplete(b)) - Number(incomplete(a)) ||
    rank(a.sourceId) - rank(b.sourceId) || a.sourceId.localeCompare(b.sourceId));
  const retryLater = incomplete(visible[0]!);
  const files = visible.some(({ skills }) => skills.format > 0 || skills.unknown > 0);
  const first = name(visible[0]!.sourceId, sources, t);
  const agent = visible.length === 1 ? first : t(
    visible.length === 2 ? "memory.sync.pair" : retryLater ? "memory.sync.group" : "memory.sync.fileGroup",
    { first, second: name(visible[1]!.sourceId, sources, t), count: visible.length }
  );
  const warning = t(retryLater ? "memory.sync.incomplete" : files ? "memory.sync.fileIssue" : "memory.sync.accessIssue", { agent });
  // Historical issues survive new scans, but only a current issue can announce conversation success.
  const current = completion && !failed.size && completion.status !== "cancelled" && completion.status !== "paused" &&
    visible.some(issue => completion.version && issue.version
      ? compareScanVersions(issue.version, completion.version) === 0
      : completion.results?.some(result => result.sourceId === issue.sourceId && result.skills && hasSkillIssue(result.skills)));
  return current ? t("memory.sync.conversationsSynced", { warning }) : warning;
}

export function describeSyncResult(completion: AgentSourceScanCompletion, sources: Sources, t: Translate) {
  if (completion.status === "cancelled") return { tone: "info" as const, lines: [t("memory.sync.stopped")] };
  const results = completion.results ?? [];
  if (!completion.succeeded || !results.length || results.some(result => result.skills && hasSkillIssue(result.skills))) return null;
  const messages = results.reduce((total, result) => total + result.emittedMessages, 0);
  const synced = results.reduce((total, result) => total + (result.skills?.imported ?? 0), 0);
  const agent = name(results[0]!.sourceId, sources, t);
  const key =
    results.length > 1
      ? "memory.sync.multiple"
      : results[0]?.skills?.checked
        ? messages
          ? "memory.sync.complete"
          : "memory.sync.noMessages"
        : messages
          ? "memory.sync.noSkills"
          : "memory.sync.empty";
  return {
    tone: "success" as const,
    lines: [t(key, { agent, messages: count(messages), synced: count(synced), count: results.length })]
  };
}

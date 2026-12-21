import type { AgentSourceView, ScanResult } from "@memmy/local-api-contracts";
import type { AgentSourceScanCompletion, AgentSourceScanProgress } from "../state/app-actions.js";
import type { AgentSourceScanErrorTranslator } from "./agent-source-scan-error.js";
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
  interrupted = false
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
  return { step, title: t("memory.sync.stage", { step, title }), body: agent + " · " + body, percent };
}

export function canRetrySource(result: ScanResult) {
  return Boolean(
    result.skills?.failed ||
    (result.conversationErrorCount ?? (result.skills ? 0 : (result.errorCount ?? result.errors.length)))
  );
}

export function describeSyncResult(completion: AgentSourceScanCompletion, sources: Sources, t: Translate) {
  if (completion.status === "cancelled") return { tone: "info" as const, lines: [t("memory.sync.stopped")] };
  const results = completion.results ?? [];
  const lines: string[] = [];
  let successful = 0;
  let synced = 0;
  let messages = 0;
  for (const result of results) {
    const agent = name(result.sourceId, sources, t);
    const skills = result.skills;
    const before = lines.length;
    messages += result.emittedMessages;
    synced += skills?.imported ?? 0;
    const conversationErrors =
      result.conversationErrorCount ?? (skills ? 0 : (result.errorCount ?? result.errors.length));
    if (conversationErrors)
      lines.push(t("memory.sync.conversationFailure", { agent, count: count(conversationErrors) }));
    if (skills?.failed) {
      const counts = skills.failures ?? { [skills.reason ?? "write"]: skills.failed };
      for (const reason of ["read","busy","write","history","catalog"] as const) {
        const failed = counts[reason];
        if (failed) lines.push(t(`memory.sync.${reason}`, { agent, count: count(failed) }));
      }
    }
    if (skills?.format) {
      const values = {
        agent,
        count: count(skills.format),
        synced: count(skills.imported),
        checked: count(skills.checked),
        messages: count(result.emittedMessages)
      };
      if (results.length === 1 && !canRetrySource(result)) {
        lines.push(t("memory.sync.format", values), t("memory.sync.formatDetail", values));
      } else lines.push(t("memory.sync.invalid", values));
    }
    if (skills?.unknown) lines.push(t("memory.sync.unknown", { agent, count: count(skills.unknown) }));
    if (skills?.restricted) lines.push(t("memory.sync.restricted", { agent, count: count(skills.restricted) }));
    if (before === lines.length) {
      if (result.errorCount || result.errors.length) lines.push(t("memory.scanSourceFailed", { agent }));
      else successful++;
    }
  }
  if (lines.length) {
    if (successful) lines.push(t(successful === 1 ? "memory.sync.other" : "memory.sync.others", { count: successful }));
    return {
      tone: results.some((r) => r.errorCount || r.skills?.unknown || r.skills?.format || canRetrySource(r))
        ? ("warning" as const)
        : ("info" as const),
      lines
    };
  }
  if (!completion.succeeded || !results.length) return { tone: "warning" as const, lines: [t("memory.scanFailed")] };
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

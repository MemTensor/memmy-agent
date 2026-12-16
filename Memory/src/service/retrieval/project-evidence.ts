import { z } from "zod";
import { truncateSummaryTextMiddle } from "../../model/llm.js";

export const PROJECT_RANK_WINDOW_MS = 3_000;
export const MESSAGE_PREVIEW_CHARS = 2400;

// A request for the original evidence should still be able to find an old log or a superseded rule.
const historicalRequest = /\b(?:history|evolution|superseded|formerly)\b|\b(?:historical|history of|previous|old|earlier|original|past) (?:team |project |coding )?(?:rules?|conventions?|standards?|polic(?:y|ies)|style)|\b(?:verbatim|raw (?:output|logs?)|as of)\b|(?:旧版?|历史|此前|之前|原来|过去)的?(?:团队|项目|编码)?(?:约定|规范|规则)|原文|旧规则|旧规范|历史版本|原始(?:日志|输出)|变更记录|演变/iu;
const toolMarker = /^\s*(?:\[(?:输出|终端|工具调用|工具结果|命令输出|tool[ _-](?:call|output|result))\]|diff --git |={3,} test session starts|Traceback \(most recent call last\):)/iu;
const shellResult = /(?:^Error: command exited with -?\d+\b|\n(?:Exit code: (?:-?\d+|null)|Process running\. session_id: [^\n]+)(?:\nElapsed: [\d.]+s)?\s*$)/iu;
// The project gateway may return only text. Match the native read_file line
// numbers and footer together, so ordinary lists and quoted code stay intact.
const fileResult = /^\s*\d+\| [^\n]*\n[ \t]*\d+\| /u;
const fileFooter = /\n\n(?:End of file|Use offset=\d+ to continue\.)\s*$/u;
const toolRequest = /\b(?:exit (?:status|code)|(?:please |help me )?(?:debug|troubleshoot)\s+(?:this|the|a|my|our)\b|tool (?:calls?|results?|output)|(?:terminal|command|test|build|shell) output|(?:failing|failed) (?:tests?|builds?|commands?)|(?:show|read|inspect|check|explain|analyze|review) (?:me )?(?:the )?(?:last |previous )?(?:logs?|traceback|stack trace|diff|command|file contents?|file output))\b|(?:查看|看下|检查|分析|读取|上次|错误|失败|原始|完整)(?:的)?日志|排错|排查|报错|错误堆栈|退出码|工具(?:调用|输出|结果)|(?:终端|命令|测试|编译)输出|(?:测试|构建|编译)失败/iu;
const diagnosticRequest = /\b(?:troubleshoot(?:ing)?|debug(?:ging)?|traceback|stack trace)\b(?!\.\w)|调试/iu;

export function needsOriginalEvidence(query: string): boolean {
  return historicalRequest.test(query) || toolRequest.test(query) || diagnosticRequest.test(query)
    || /\b(?:provenance|citations?|transcript|quotes?|original (?:sources?|messages?|records?)|(?:show|cite|list) (?:the )?sources?)\b|出处|来源|溯源|原始(?:记录|消息)/iu.test(query);
}

export function isToolEvidence(content: string, item: Record<string, unknown>): boolean {
  if (item.role === "user") return false;
  return item.role === "tool" || !!item.tool_call_id || toolMarker.test(content) || shellResult.test(content)
    || (fileResult.test(content) && fileFooter.test(content))
    || (typeof item.source_path === "string" && item.source_path.startsWith("/tool_calls/"));
}

// Keep short prose selectable by source. Code, lists and dependent conditions
// stay intact so a partial selection cannot silently broaden their scope.
const dependentScope = /(?:仅适用|仅限|除非|例外|本次|这次|临时|但仅|前提是)|\b(?:except|unless|only (?:if|in|when|for|on)|this time|for now|(?:for|on) this (?:one|patch|branch|change|pr))\b/iu;
const sourceDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export function messageEvidence(timestamp: string, content: string) {
  if (content.length > MESSAGE_PREVIEW_CHARS || /\x60\x60\x60|~~~|^\s*(?:[-*]|\d+[.)])\s/mu.test(content) || dependentScope.test(content)) return;
  // A malformed timestamp must not make an arbitrary date in the body authoritative.
  const value = timestamp.trim() || /^\s*\[(\d{4}-\d{2}-\d{2})\]/u.exec(content)?.[1];
  const parsed = sourceDate.safeParse(value);
  const statedAt = parsed.success ? parsed.data : undefined;
  const sentences = content.split(/(?<=[.!?])\s+(?=[A-Z\u4e00-\u9fff])|(?<=[。！？])\s*/u).filter(Boolean);
  if (sentences.length > 10) return;
  return { statedAt, sentences };
}

export type EvidenceReplacement = [older: number, current: number];

// Model indices are one-based. Don't coerce generated text or fractions
// into indices that could suppress a different piece of evidence.
export function evidenceReplacements(raw: unknown, size: number): EvidenceReplacement[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((pair): EvidenceReplacement[] => {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1] ||
      !pair.every(n => Number.isInteger(n) && n > 0 && n <= size)) return [];
    return [[pair[0] - 1, pair[1] - 1]];
  });
}

export function projectRankingQuery(query: string): string {
  // Bound work before tokenizing, without losing trailing requirements or splitting Unicode pairs.
  const text = query.replace(/\s+/g, " ").trim();
  const bounded = text.length <= 4096 ? text :
    text.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, "") + " … " +
    text.slice(-2048).replace(/^[\uDC00-\uDFFF]/, "");
  return truncateSummaryTextMiddle(bounded, 320);
}

import { z } from "zod";
import { truncateSummaryTextMiddle } from "../../model/llm.js";

export const PROJECT_RANK_WINDOW_MS = 3_000;
export const MESSAGE_PREVIEW_CHARS = 2400;

// A request for the original evidence should still be able to find an old log or a superseded rule.
const historicalRequest = /\b(?:history|evolution|superseded|formerly|archived)\b|\b(?:historical|history of|previous|old|earlier|original|past) (?:team |project |coding )?(?:rules?|conventions?|standards?|polic(?:y|ies)|style)|\b(?:verbatim|raw (?:output|logs?)|as of)\b|(?:旧版?|历史|此前|之前|原来|过去)的?(?:团队|项目|编码)?(?:约定|规范|规则)|原文|旧规则|旧规范|历史版本|已归档|原始(?:日志|输出)|变更记录|演变/iu;
const toolMarker = /^\s*(?:\[(?:输出|终端|工具调用|工具结果|命令输出|tool[ _-](?:call|output|result))\]|diff --git |={3,} test session starts|Traceback \(most recent call last\):)/iu;
const shellResult = /(?:^Error: command exited with -?\d+\b|\n(?:Exit code: (?:-?\d+|null)|Process running\. session_id: [^\n]+)(?:\nElapsed: [\d.]+s)?\s*$)/iu;
// The project gateway may return only text. Match the native read_file line
// numbers and footer together, so ordinary lists and quoted code stay intact.
const fileResult = /^\s*\d+\| [^\n]*\n[ \t]*\d+\| /u;
const fileFooter = /\n\n(?:End of file|Use offset=\d+ to continue\.)\s*$/u;
const toolRequest = /\b(?:exit (?:status|code)|(?:please |help me )?(?:debug|troubleshoot)\s+(?:this|the|a|my|our)\b|tool (?:calls?|results?|output)|(?:terminal|command|test|build|shell) output|(?:failing|failed) (?:tests?|builds?|commands?)|(?:show|read|inspect|check|explain|analyze|review) (?:me )?(?:the )?(?:last |previous )?(?:logs?|traceback|stack trace|diff|command|file contents?|file output))\b|(?:查看|看下|检查|分析|读取|上次|错误|失败|原始|完整)(?:的)?日志|排错|排查|报错|错误堆栈|退出码|工具(?:调用|输出|结果)|(?:终端|命令|测试|编译)输出|(?:测试|构建|编译)失败/iu;
// "debug" can name a feature or an identifier. Only infer diagnostic intent
// from an action or explicit troubleshooting evidence, not a bare keyword.
export function projectChangeRequest(query: string) {
  return /\b(?:add|implement|fix|introduce|support|update|enable|extend|change|replace|remove|refactor|modify|create|build|allow|write)\b|新增|添加|实现|修复|支持|更新|修改|改为|重构|移除|删除|生成/iu.test(query);
}

const diagnosticRequest = /(?:^|[.!?]\s+|\b(?:please|help me|can you|could you|need to|trying to)\s+)(?:debug|troubleshoot)\b(?![.\w-])|\btroubleshooting\b(?!\.\w)|(?:^|请|帮我|需要|正在)调试/iu;

export function needsOriginalEvidence(query: string): boolean {
  // A diagnostic artifact can itself be the feature being changed.
  // Keep explicit requests for evidence, pasted traces and investigations intact.
  const diagnosticArtifact = /\b(?:traceback|stack trace)\b(?!\.\w)/iu.test(query);
  const investigation = /\b(?:debug|troubleshoot|diagnose|investigate|why|cause|failure|crash|exception|attached|below)\b(?!\.\w)|Traceback \(most recent call last\)|\n\s+at \S+/iu.test(query);
  return (diagnosticArtifact && (!projectChangeRequest(query) || investigation))
    || historicalRequest.test(query) || toolRequest.test(query) || diagnosticRequest.test(query)
    || /\b(?:provenance|citations?|transcript|quotes?|(?:original|raw|full) (?:sources?|messages?|records?)|(?:show|cite|list) (?:the )?sources?)\b|出处|来源|溯源|(?:原始|完整)(?:记录|消息)/iu.test(query);
}

export function isToolEvidence(content: string, item: Record<string, unknown>): boolean {
  if (item.role === "user") return false;
  return item.role === "tool" || !!item.tool_call_id || toolMarker.test(content) || shellResult.test(content)
    || (fileResult.test(content) && fileFooter.test(content))
    || (!item.role && isToolPayload(content))
    || (typeof item.source_path === "string" && item.source_path.startsWith("/tool_calls/"));
}

// Some gateways flatten tool arguments or tool discovery results into an
// untyped message. Only recognize a complete envelope, never quoted prose.
function isToolPayload(content: string): boolean {
  if (content.length > MESSAGE_PREVIEW_CHARS || !/^\s*\{\s*"(?:command|tools|input)"\s*:/u.test(content)) return false;
  try {
    const data = JSON.parse(content);
    // Tool discovery returns the budget count and a usage hint alongside its tool list.
    const discovery = Array.isArray(data.tools) && Number.isSafeInteger(data.omittedForBudget)
      && data.omittedForBudget >= 0 && typeof data.hint === "string" && Object.keys(data).length === 3;
    if (!discovery && Object.keys(data).length !== 1) return false;
    if (typeof data.input === "string") {
      return /^\*\*\* Begin Patch\r?\n\*\*\* (?:Add|Update|Delete) File: [^\n]+\r?\n[\s\S]*\*\*\* End Patch\s*$/u.test(data.input);
    }
    if (typeof data.command === "string") return /^(?:\/\S+\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s/u.test(data.command);
    return Array.isArray(data.tools) && data.tools.length > 0 &&
      data.tools.every((t: unknown) => t && typeof t === "object" &&
        "name" in t && typeof t.name === "string" && "description" in t && typeof t.description === "string");
  } catch {
    return false;
  }
}

// Shared workspace directories and command lines are weak evidence of a
// common task. File names, identifiers and explicit lookups stay searchable.
export function specificProjectAnchor(text: string) {
  return !/\s/u.test(text) && (!/[\\/]/u.test(text) || /\.[\w-]+$/u.test(text));
}

// Scope markers describe temporary exceptions. They cannot by themselves
// establish whether a later turn is continuing the same task.
const singleTask = /(?:本次|这次|仅此一次)|\b(?:this time|for now|(?:for|on) this (?:one|patch|branch|change|pr))\b/iu;

export function taskSpecificEvidence(text: string, query: string) {
  if (singleTask.test(text)) return true;
  const calls = text.slice(0, MESSAGE_PREVIEW_CHARS).matchAll(/`([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)\(/gu);
  let found = false;
  for (const match of calls) {
    const name = match[1]!;
    if (query.includes(name.slice(name.lastIndexOf(".") + 1))) return false;
    found = true;
  }
  return found;
}

// Keep short prose selectable by source. Code, lists and dependent conditions
// stay intact so a partial selection cannot silently broaden their scope.
const dependentScope = /(?:仅适用|仅限|除非|例外|临时|但仅|前提是)|\b(?:except|unless|only (?:if|in|when|for|on))\b/iu;
const sourceDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export function evidenceDate(value: string): string | undefined {
  return sourceDate.safeParse(value.trim()).data;
}

export function messageEvidence(timestamp: string, content: string) {
  if (content.length > MESSAGE_PREVIEW_CHARS || /\x60\x60\x60|~~~|^\s*(?:[-*]|\d+[.)])\s/mu.test(content) || dependentScope.test(content) || singleTask.test(content)) return;
  // A malformed timestamp must not make an arbitrary date in the body authoritative.
  const value = timestamp.trim() || /^\s*\[(\d{4}-\d{2}-\d{2})\]/u.exec(content)?.[1];
  const statedAt = value ? evidenceDate(value) : undefined;
  const sentences = content.split(/(?<=[.!?])\s+(?=[A-Z\u4e00-\u9fff])|(?<=[。！？])\s*/u).filter(Boolean);
  if (sentences.length > 10) return;
  return { statedAt, sentences };
}

export function projectRankingQuery(query: string): string {
  // Bound work before tokenizing, without losing trailing requirements or splitting Unicode pairs.
  const text = query.replace(/\s+/g, " ").trim();
  const bounded = text.length <= 4096 ? text :
    text.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, "") + " … " +
    text.slice(-2048).replace(/^[\uDC00-\uDFFF]/, "");
  return truncateSummaryTextMiddle(bounded, 320);
}

// A summary can contain both a durable policy and an account of the work it
// prompted. Only extract a self-contained statement. Keep ambiguous scope,
// exceptions, quoted code blocks and historical lookups on the original path.
const recurring = /(?:每次|每项|每个|一律|所有|今后|此后|不再|从现在起|统一要求|通用约定|长期约定)|\b(?:from now on|going forward|every|each|all|always|never|no longer|team[- ]wide|project[- ]wide)\b/iu;
const prescriptive = /(?:须|应当|要求|约定|禁止|不得|不再|改为|统一|一律|决定)|\b(?:must|shall|required?|requires|prohibited|mandated|always|never|no longer|instead)\b/iu;
const temporary = /(?:这一次|此次|该次|临时|暂不|暂时|特例|本分支|过去|曾经|此前|原先|旧版|仅本)|\b(?:one[- ]off|temporarily|previously|formerly|used to|this (?:task|commit|release)|however|instead of this)\b/iu;

export function episodeRequirement(content: string) {
  if (!content || content.length > MESSAGE_PREVIEW_CHARS || /\x60\x60\x60|~~~|^\s*[-*]\s/mu.test(content)
      || dependentScope.test(content) || /(?:但是|例外|另有|然而|但在|仅当|除外)|\b(?:but|however|except|unless|instead of this)\b/iu.test(content)) return;
  const first = content.trim().split(/(?<=[。！？])\s*|(?<=[.!?])\s+(?=[A-Z])/u, 1)[0]!;
  if (first.length > 400 || !/[.。!]$/u.test(first) || first.includes("?") || (first.match(/`/gu)?.length ?? 0) % 2) return;
  const prose = first.replace(/`[^`]*`/gu, "");
  if (!recurring.test(prose) || !prescriptive.test(prose) || temporary.test(first) || singleTask.test(first)) return;
  const update = /(?:不再|改为|从现在起|今后|此后|一律)|\b(?:no longer|from now on|instead|going forward)\b/iu.test(prose);
  if (!update && (singleTask.test(content) || temporary.test(content))) return;
  const anchors = first.match(/`[^`\n]+`|\b[A-Za-z_]\w*[./][\w./]+\b/gu);
  if (!anchors && !update) return;
  return { text: first, anchors: (anchors ?? []).map(value => value.replaceAll("`", "")) };
}

// A concrete example without a matching value is weak evidence for a
// different target. Do not discard it or demote a general policy.
export function unrelatedExample(text: string, query: string) {
  if (recurring.test(text) || !/(?:\b(?:example|sample|illustrat\w*|if|when|such as)\b|例如|比如|示例|举例|如果|当)/iu.test(text)) return false;
  const values = [...text.matchAll(/(?:^|\s)['"“]([^'"”\n]{3,100})['"”]/gu)];
  return values.length > 0 && values.every(v => !query.includes(v[1]!));
}

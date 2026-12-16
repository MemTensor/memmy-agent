import { truncateSummaryTextMiddle } from "../../model/llm.js";

export const PROJECT_RANK_WINDOW_MS = 3_000;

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

export function projectRankingQuery(query: string): string {
  // Bound work before tokenizing, without losing trailing requirements or splitting Unicode pairs.
  const text = query.replace(/\s+/g, " ").trim();
  const bounded = text.length <= 4096 ? text :
    text.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, "") + " … " +
    text.slice(-2048).replace(/^[\uDC00-\uDFFF]/, "");
  return truncateSummaryTextMiddle(bounded, 320);
}

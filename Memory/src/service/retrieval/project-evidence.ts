import { truncateSummaryTextMiddle } from "../../model/llm.js";

// A request for the original evidence should still be able to find an old log or a superseded rule.
const conventionRequest = /\b(?:conventions?|team rules?|style guides?|(?:project|coding|team) standards?|coding guidelines?)\b|(?:团队|项目|编码|代码|命名|仓库)(?:的)?(?:规范|约定|规则|风格)/iu;
const historicalRequest = /\b(?:history|evolution|superseded|formerly)\b|\b(?:historical|history of|previous|old|earlier|original|past) (?:team |project |coding )?(?:rules?|conventions?|standards?|polic(?:y|ies)|style)|\b(?:verbatim|raw (?:output|logs?)|as of)\b|(?:旧版?|历史|此前|之前|原来|过去)的?(?:团队|项目|编码)?(?:约定|规范|规则)|原文|旧规则|旧规范|历史版本|原始(?:日志|输出)|变更记录|演变/iu;
const ruleStatement = /团队|规范|惯例|约定|一律|必须|统一|所有(?:新|的)|不再|禁止|今后|一概|不得|每个|每次|惯用|强制|应当|\b(?:team[- ]wide|conventions?|policy|always|must|never|no longer|going forward|all new)\b/iu;
const toolMarker = /^\s*(?:\[(?:输出|终端|tool output|tool result)\]|diff --git |={3,} test session starts|Traceback \(most recent call last\):)/iu;

export function wantsCurrentConventions(query: string): boolean {
  return conventionRequest.test(query) && !historicalRequest.test(query);
}

export function isToolEvidence(content: string, role: unknown): boolean {
  return role === "tool" || toolMarker.test(content);
}

// These are relative preferences before the project candidate limit. No type is guaranteed a slot.
export function conventionWeight(group: string, content: string, tool: boolean): number {
  if (group === "messages") return tool ? 0.60 : 0.85;
  if (group === "decisions" && ruleStatement.test(content)) return 2;
  return 1;
}

export function projectRankingQuery(query: string): string {
  // Bound work before tokenizing, without losing trailing requirements or splitting Unicode pairs.
  const text = query.replace(/\s+/g, " ").trim();
  const bounded = text.length <= 4096 ? text :
    text.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, "") + " … " +
    text.slice(-2048).replace(/^[\uDC00-\uDFFF]/, "");
  return truncateSummaryTextMiddle(bounded, 320);
}

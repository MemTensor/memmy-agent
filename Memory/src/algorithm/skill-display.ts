import type { MemoryRow } from "../types.js";
import { isRecord } from "../utils/json.js";
import { cleanTitle, text } from "./skill-presentation.js";

export const headings: Record<string, string> = {
  "When to use": "适用场景",
  Procedure: "操作步骤",
  Parameters: "参数说明",
  Preconditions: "前置条件",
  Examples: "使用示例",
  "Tools used": "使用工具",
  "Decision guidance": "操作建议"
};
export function sectionKey(raw: string) {
  return (Object.keys(headings).find((key) => headings[key] === raw.trim()) ?? raw.trim()).toLowerCase();
}
export function localizeGuide(body: string, language?: string) {
  if (!language?.startsWith("zh") && !language?.startsWith("en")) return body;
  let fence = "";
  return body
    .split("\n")
    .map((line) => {
      const marker = line.match(/^\s*(\x60{3,}|~{3,})/u)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = "";
        return line;
      }
      if (fence) return line;
      const key = line.match(/^\*\*([^*]+)\*\*$/)?.[1];
      if (language.startsWith("en")) {
        const english = Object.keys(headings).find((k) => headings[k] === key);
        if (english) return "**" + english + "**";
        if (line === "优先采用") return "Prefer:";
        if (line === "避免") return "Avoid:";
        if (line === "根据相关经验整理") return "(derived from policy)";
        if (line === "根据已完成的对话整理") return "(from successful RawTurns)";
        return line
          .replace(/^- 输入　/, "- Input: ")
          .replace(/^  预期结果　/, "  Expected: ")
          .replace(/^(- \x60[^\x60]+\x60: [^ ]+)（必填）/, "$1 (required)")
          .replace(/^(\d+\. \*\*)观察到的操作 (\d+)\*\*/, "$1Observed action $2**");
      }
      if (key && headings[key]) return "**" + headings[key] + "**";
      if (line === "Prefer:") return "优先采用";
      if (line === "Avoid:") return "避免";
      if (line === "(derived from policy)") return "根据相关经验整理";
      if (line === "(from successful RawTurns)") return "根据已完成的对话整理";
      return line
        .replace(/^- Input: /, "- 输入　")
        .replace(/^  Expected: /, "  预期结果　")
        .replace(/^(- \x60[^\x60]+\x60: [^ ]+) \(required\)/, "$1（必填）")
        .replace(/^(\d+\. \*\*)Observed action (\d+)\*\*/, "$1观察到的操作 $2**");
    })
    .join("\n");
}

/** Existing drafts keep their creation language. Only infer for old structured guides. */
export function savedSkillLanguage(row?: MemoryRow) {
  if (!row) return;
  const i = row.properties.internal_info;
  const skill = isRecord(i.skill) ? i.skill : {};
  const verification = isRecord(skill.verification)
    ? skill.verification
    : isRecord(i.verification)
      ? i.verification
      : {};
  const recorded = text(i.contentLanguage, verification.draftLanguage);
  if (recorded.startsWith("zh")) return "zh" as const;
  if (recorded.startsWith("en")) return "en" as const;
  const p = isRecord(skill.procedure_json) ? skill.procedure_json : {};
  const prose = [
    p.summary,
    p.retrievalBlurb,
    p.triggerContext,
    ...(Array.isArray(p.steps) ? p.steps.map((step) => (isRecord(step) ? step.body : step)) : [])
  ]
    .filter((v) => typeof v === "string")
    .join(" ")
    .replace(/\x60[^\x60]*\x60|https?:\/\/\S+/gu, "");
  const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = prose.match(/[a-z]{2,}/giu)?.length ?? 0;
  if (han > 0 && han >= words) return "zh" as const;
  if (words > 0) return "en" as const;
  return undefined;
}

export function generatedSkillTitle(language: string, identifiers: unknown[], ...candidates: unknown[]): string {
  const zh = language.startsWith("zh");
  for (const candidate of candidates) {
    const title = cleanTitle(candidate, zh ? "zh-CN" : "en-US");
    if (title && !identifiers.includes(title)) return title;
  }
  return zh ? "技能接入中" : "Setting up skill";
}

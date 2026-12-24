import type { MemoryRow } from "../types.js";
import { isRecord } from "../utils/json.js";
import { localizeGuide } from "./skill-display.js";
import { cleanTitle, text } from "./skill-presentation.js";

/** Only consider old structured, generated guides without an explicit creation language.
 * Do not use this migration heuristic on new generations or to gate skill evolution.
 */
export function legacyGuideFields(row: MemoryRow) {
  const i = row.properties.internal_info;
  if (
    !i.generated_by_memory_base ||
    i.read_only ||
    i.external_evidence_candidate ||
    i.contentLanguage ||
    i.displaySchemaVersion ||
    i.human_modified ||
    !isRecord(i.skill) ||
    i.skill.invocation_guide !== row.memoryValue
  )
    return;
  const skill = i.skill;
  if (
    [i.verification, skill.verification].some((v) => isRecord(v) && (v.draftLanguage || v.method === "human_revision"))
  )
    return;
  const p = skill.procedure_json;
  if (!isRecord(p) || !Array.isArray(p.steps) || !p.steps.length) return;
  const values = new Set<string>();
  function include(value: unknown) {
    if (typeof value === "string" && value.trim() && row.memoryValue.includes(value)) values.add(value);
  }
  include(p.summary);
  include(p.retrievalBlurb);
  include(p.triggerContext);
  for (const step of p.steps)
    if (isRecord(step)) {
      include(step.title);
      include(step.body);
    }
  for (const item of Array.isArray(p.parameters) ? p.parameters : []) if (isRecord(item)) include(item.description);
  const guidance = isRecord(p.decisionGuidance) ? p.decisionGuidance : {};
  for (const list of [p.preconditions, guidance.preference, guidance.antiPattern]) {
    if (Array.isArray(list)) list.forEach(include);
  }
  let zh = 0,
    en = 0;
  for (const value of values) {
    const prose = value.replace(/\x60[^\x60]*\x60|https?:\/\/\S+|"[^"]*"|\S*[\\/]\S*/gu, "");
    const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0;
    if (han >= 6) zh++;
    else if (!han && (prose.match(/\b[a-z]{2,}\b/giu)?.length ?? 0) >= 5) en++;
  }
  if (Math.min(en, zh) < 2 || Math.abs(en - zh) > 1) return;
  const snippets = [...values].sort((a, b) => b.length - a.length);
  if (snippets.join("").length > 12000) return;
  return snippets;
}

/** Preserve the entire structure, invocation ID, references, and literal command examples. */
export function rebuildGuide(row: MemoryRow, parts: string[], output: Record<string, unknown>, language: "zh" | "en") {
  const translated = output.fields;
  const title = cleanTitle(output.title, language === "zh" ? "zh-CN" : "en-US");
  if (!title || !Array.isArray(translated) || translated.length !== parts.length) return;
  const replacements = new Map<string, string>();
  for (const [index, original] of parts.entries()) {
    const value = text(translated[index]);
    if (!value || value.length > original.length * 4 + 64 || /[\r\n]/u.test(value)) return;
    const literals = original.match(/\x60[^\x60]*\x60|https?:\/\/\S+|(?:^|\s)--?[a-z][\w-]*|\B\/[\w/.-]+/giu) ?? [];
    if (literals.some((literal) => !value.includes(literal.trim()))) return;
    replacements.set(original, value);
  }
  const internal = row.properties.internal_info;
  if (!isRecord(internal.skill) || !isRecord(internal.skill.procedure_json)) return;
  const original = internal.skill.procedure_json;
  const sub = (v: unknown) => (typeof v === "string" ? (replacements.get(v) ?? v) : v);
  const procedure = { ...original };
  for (const key of ["summary", "retrievalBlurb", "triggerContext"])
    if (key in procedure) procedure[key] = sub(procedure[key]);
  for (const key of ["steps", "parameters"]) {
    const items = procedure[key];
    if (Array.isArray(items))
      procedure[key] = items.map((item) => {
        if (!isRecord(item)) return item;
        const result = { ...item };
        for (const field of key === "steps" ? ["title", "body"] : ["description"])
          if (field in result) result[field] = sub(result[field]);
        return result;
      });
  }
  if (Array.isArray(procedure.preconditions)) procedure.preconditions = procedure.preconditions.map(sub);
  if (isRecord(procedure.decisionGuidance)) {
    const next = { ...procedure.decisionGuidance };
    for (const key of ["preference", "antiPattern"]) if (Array.isArray(next[key])) next[key] = next[key].map(sub);
    procedure.decisionGuidance = next;
  }
  const lines = row.memoryValue.split("\n");
  if (!lines[0]?.startsWith("# ")) return;
  lines[0] = "# " + title;
  const replaced = lines.map((line, n) => {
    if (!n || line.startsWith("- Input:") || line.startsWith("  Expected:")) return line;
    if (replacements.has(line)) return replacements.get(line)!;
    const step = line.match(/^(\d+\. \*\*)(.+?)(\*\* - )(.+)$/u);
    if (step) return step[1] + String(sub(step[2])) + step[3] + String(sub(step[4]));
    if (line.startsWith("- ")) {
      const start = line.indexOf(" - ");
      if (start >= 0 && line.startsWith("- " + String.fromCharCode(96)))
        return line.slice(0, start + 3) + String(sub(line.slice(start + 3)));
      return "- " + String(sub(line.slice(2)));
    }
    return line;
  });
  return { procedure, body: localizeGuide(replaced.join("\n"), language), title };
}

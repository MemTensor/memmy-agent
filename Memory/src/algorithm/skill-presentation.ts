import { parseSkillFrontmatter, recordedHash } from "@memmy/agent-source-core";
import { isRecord } from "../utils/json.js";
import type { MemoryRow } from "../types.js";

export const locales = ["zh-CN", "en-US"] as const;
export type Locale = (typeof locales)[number];
export type Pair = Partial<Record<Locale, string>>;
export type Presentation = { displayTitle: Pair; displayDescription: Pair };
export type Baseline = { title: string; description: string; triggerContext: string; body: string };
export type DisplayInput = {
  name: string;
  title: string;
  description: string;
  triggerContext: string;
  body: string;
  native: Presentation;
  baseline: Baseline;
  hash: string;
  edited: boolean;
  language: "zh" | "en" | null;
};
export const displayInstruction =
  'Also return displayTitle and displayDescription, each an object with "zh-CN" and "en-US" strings. Write an independent, complete task goal as a short title (6–16 Chinese characters / 3–8 English words), plus one sentence explaining the purpose in each language. No identifier, markdown, steps, truncation or unsupported outcomes.';
export const contentInstruction =
  "Use the requested content language for prose, including additions and edits. Keep technical terms, code, commands, paths, product names, parameters, quotes and original UI text intact. The two display fields have their own languages.";

export function text(...values: unknown[]) {
  return values.find((v): v is string => typeof v === "string" && !!v.trim())?.trim() ?? "";
}
function fields(value: unknown) {
  return isRecord(value) ? value : {};
}
export function cleanTitle(value: unknown, locale: Locale) {
  const title =
    text(value)
      .replace(/^#{1,6}\s+/u, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
      .replace(/[*~\x60]/gu, "")
      .split(/\s+(?:[—|]|[-]{1,2})\s+/u)[0]
      ?.trim() ?? "";
  if (
    title.length < 2 ||
    /[\r\n]|…|\.{2,}|[。！？!?，,；;]$|^\d+[.)、]|^[\w]+(?:[-_][\w]+)+$/u.test(title) ||
    /^(?:技能接入中|setting up skill|使用说明|概述|适用场景|操作步骤|说明|简介|技能|技能说明|操作指南|步骤|overview|instructions?|description|when to use|usage|procedure|steps|examples?|skill|readme)$/iu.test(
      title
    )
  )
    return "";
  if (
    locale === "zh-CN"
      ? !/\p{Script=Han}/u.test(title) || Array.from(title).length > 24
      : /[\p{Script=Han}]/u.test(title) || !/[a-z]/iu.test(title) || title.length > 48
  )
    return "";
  return title;
}
export function validPresentation(value: unknown): Presentation {
  const data = fields(value),
    titles = fields(data.displayTitle),
    descriptions = fields(data.displayDescription);
  const result: Presentation = { displayTitle: {}, displayDescription: {} };
  for (const locale of locales) {
    const title = cleanTitle(titles[locale], locale);
    const desc = text(descriptions[locale]);
    if (title && title !== desc) result.displayTitle[locale] = title;
    if (
      desc &&
      desc.length <= 600 &&
      !/[\r\n]/.test(desc) &&
      (locale === "zh-CN" ? /\p{Script=Han}/u.test(desc) : !/\p{Script=Han}/u.test(desc))
    ) {
      result.displayDescription[locale] = desc;
    }
  }
  return result;
}
export function completeDisplay(value: Presentation) {
  return locales.every((locale) => value.displayTitle[locale] && value.displayDescription[locale]);
}
export function mergeDisplay(...items: Presentation[]) {
  const result: Presentation = { displayTitle: {}, displayDescription: {} };
  for (const item of items) {
    Object.assign(result.displayTitle, item.displayTitle);
    Object.assign(result.displayDescription, item.displayDescription);
  }
  return result;
}

function normalize(value: string) {
  return value
    .normalize("NFKC")
    .replace(/(?:https?:\/\/|(?:[a-z]:)?[\\/]|~\/|\.\.?\/)[^\s，。；]+/giu, "◊")
    .replace(/(?:^|\s)(--?[\w-]+)(?:=|\s+)[^\s]+/gu, " $1")
    .replace(/[\w-]+\.[a-z0-9]{1,8}\b/giu, "◊")
    .replace(/[\p{P}\s*~\x60>]+/gu, "")
    .toLowerCase();
}
export function displayInput(body: string, memory?: MemoryRow): DisplayInput {
  const internal = fields(memory?.properties.internal_info);
  const info = memory?.info ?? {},
    skill = fields(internal.skill);
  const procedure = fields(skill.procedure_json);
  const original = parseSkillFrontmatter(body).data;
  const edited = fields(internal.external_evidence_candidate).human_modified === true;
  const external = !memory || internal.read_only === true;
  const prose = body
    .replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\n---[ \t]*(?:\r?\n|$)/u, "")
    .replace(/^\s*(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gmu, "")
    .trim();
  const heading = prose.match(/^#\s+([^\n]+)/mu)?.[1]?.trim();
  const name = external
    ? text(original.name, info.name, skill.name, internal.name, info.title)
    : text(info.name, skill.name, internal.name, info.title);
  const title = text(edited || external ? heading : info.title, heading, original.title);
  const first = prose
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !/^(?:#|---|[-*]\s|>|\d+[.)]|[|])/.test(line));
  const description = text(
    original.description,
    external ? internal.skill_description : procedure.retrievalBlurb,
    !external && procedure.summary,
    !external && info.summary,
    first
  );
  const triggerContext = text(procedure.triggerContext, procedure.trigger_context, original.triggerContext);
  const native = edited
    ? validPresentation({})
    : mergeDisplay(
        ...[
          original,
          fields(original.metadata),
          fields(fields(original.metadata).memmy),
          procedure,
          skill,
          internal,
          info
        ].map(validPresentation)
      );
  const effective = prose.replace(
    /^#{2,}\s*(?:When to use|Procedure|Parameters|Preconditions|Examples|Tools used|Decision guidance|适用场景|操作步骤|参数说明|前置条件|使用示例|使用工具|操作建议)\s*$/gimu,
    ""
  );
  const baseline = {
    title: normalize(title),
    description: normalize(description),
    triggerContext: normalize(triggerContext),
    body: normalize(effective)
  };
  const hash = recordedHash(
    JSON.stringify(internal.external_evidence_candidate ? baseline : [title, description, triggerContext, prose])
  );
  const language = /\p{Script=Han}/u.test(description || prose)
    ? "zh"
    : /[a-z]{2}/iu.test(description || prose)
      ? "en"
      : null;
  return {
    name,
    title,
    description,
    triggerContext,
    native,
    baseline,
    hash,
    edited,
    language,
    body: prose.slice(0, 1800)
  };
}

export function extractedDisplay(input: DisplayInput) {
  const { name, title, description } = input;
  const displayTitle: Pair = {},
    displayDescription: Pair = {};
  for (const lang of locales) {
    const shortName = /^[a-z]{2,14}(?:-[a-z]{2,14}){1,2}$/i.test(name) ? name.replaceAll("-", " ") : name;
    const candidate = cleanTitle(title, lang) || cleanTitle(shortName, lang);
    if (candidate && candidate !== description) displayTitle[lang] = candidate;
    if (description && description.length <= 500 && /\p{Script=Han}/u.test(description) === (lang === "zh-CN"))
      displayDescription[lang] = description;
    if (!description && !input.body.replace(/^#.*$/gm, "").trim())
      displayDescription[lang] = lang === "zh-CN" ? "暂无描述" : "No description";
  }
  return validPresentation(mergeDisplay({ displayTitle, displayDescription }, input.native));
}

export function storedPresentation(row: { title: string; description: string }) {
  const parse = (json: string): unknown => {
    try {
      return JSON.parse(json);
    } catch {
      return {};
    }
  };
  return validPresentation({ displayTitle: parse(row.title), displayDescription: parse(row.description) });
}

/** Ukkonen band, capped at k. Unicode code points count as one edit. */
export function changedBy(a: string, b: string, k: number): boolean {
  if (k <= 0) return true;
  if (a === b) return false;
  const x = Array.from(a),
    y = Array.from(b);
  let n = x.length,
    m = y.length,
    offset = 0;
  if (Math.abs(n - m) >= k) return true;
  while (offset < n && offset < m && x[offset] === y[offset]) offset++;
  while (n > offset && m > offset && x[n - 1] === y[m - 1]) {
    n--;
    m--;
  }
  n -= offset;
  m -= offset;
  if (Math.max(n, m) < k) return false;
  let upper = Math.abs(n - m);
  for (let i = 0; i < Math.min(n, m) && upper < k; i++) if (x[i + offset] !== y[i + offset]) upper++;
  if (upper < k) return false;
  let prev = new Int32Array(m + 2),
    next = new Int32Array(m + 2);
  for (let j = 0; j <= m; j++) prev[j] = Math.min(k, j);
  for (let i = 1; i <= n; i++) {
    const lo = Math.max(1, i - k + 1),
      hi = Math.min(m, i + k - 1);
    next[lo - 1] = lo === 1 ? i : k;
    let best = k;
    for (let j = lo; j <= hi; j++) {
      const value = Math.min(
        prev[j]! + 1,
        next[j - 1]! + 1,
        prev[j - 1]! + Number(x[offset + i - 1] !== y[offset + j - 1])
      );
      next[j] = value;
      best = Math.min(best, value);
    }
    if (best >= k) return true;
    next[hi + 1] = k;
    [prev, next] = [next, prev];
  }
  return prev[m]! >= k;
}
export function needsDisplayRefresh(before: Baseline, after: Baseline) {
  for (const field of ["title", "description", "triggerContext"] as const) {
    if (changedBy(before[field], after[field], Math.max(2, Math.ceil(Array.from(before[field]).length * 0.3))))
      return true;
  }
  return changedBy(before.body, after.body, Math.max(20, Math.ceil(Array.from(before.body).length * 0.15)));
}

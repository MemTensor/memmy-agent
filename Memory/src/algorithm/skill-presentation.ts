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
  /** Only external purpose prose can be promoted. The other fields remain model context. */
  purposeCandidates: string[];
  retrieval: string[];
  heading: string;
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
export const displayRuleVersion = 1;
export type DisplayIssue = {
  field: keyof Presentation;
  locale: Locale;
  reason:
    | "missing"
    | "type"
    | "empty"
    | "placeholder"
    | "length"
    | "format"
    | "truncated"
    | "language"
    | "same_as_title"
    | "retrieval"
    | "examples";
  characters?: number;
};
const placeholders =
  /^(?:技能接入中|setting up skill|展示信息补全失败|skill details unavailable|接入待核实|setup pending verification|暂无描述|no description|技能|skill)$/iu;
const examples =
  /常见(?:查询|问法|请求)|用户可能(?:会)?(?:问|说|输入)|(?:查询|问句|用户请求)示例|(?:处理如|涵盖)[“"‘']|(?:example|sample|common|typical) (?:queries|prompts|requests)|users? (?:may|might) (?:ask|say)|[?？].+[?？]/iu;
const retrieval =
  /(?:^|[。.!！？?]\s*)(?:当(?:用户|需要|遇到).{0,360}(?:时(?:触发|使用|调用|启用)|触发此)|(?:适用场景|触发条件|触发词|使用场景)[：:]|(?:please )?use (?:this|the) (?:skill|tool|workflow) (?:when|if|to)|when (?:the )?user[s]? (?:ask|need|want)|triggers? (?:on|when)|when to use\b)|<\/?(?:response-annotations|current_user_request|memmy_memory_context|system|tool_call)\b/iu;
const sameText = (a: string, b: string) => a.replace(/\s+/gu, " ").trim() === b.replace(/\s+/gu, " ").trim();

function issue(
  raw: unknown,
  value: string,
  locale: Locale,
  title: boolean
): DisplayIssue["reason"] | undefined {
  if (raw === undefined || raw === null) return "missing";
  if (typeof raw !== "string") return "type";
  if (!value) return "empty";
  if (placeholders.test(value)) return "placeholder";
  if (/…|\.{3}/u.test(value)) return "truncated";
  if (/[\r\n]|^\s*(?:[-*>]\s|\d+[.)、])|(?:^|\s)1[.)、].+2[.)、]/u.test(value)) return "format";
  if (Array.from(value).length > (title ? (locale === "zh-CN" ? 24 : 48) : 600)) return "length";
  if (
    locale === "zh-CN"
      ? !/\p{Script=Han}/u.test(value)
      : /\p{Script=Han}/u.test(value) || !/[a-z]/iu.test(value)
  )
    return "language";
  if (examples.test(value)) return "examples";
  if (retrieval.test(value)) return "retrieval";
  if (
    title
      ? !cleanTitle(value, locale) || /^[\da-f]{8,}$|[a-z\d]{24,}|_\w+_/iu.test(value)
      : /^[\w]+(?:[-_][\w]+){2,}$|^(?:#|---|\||\x60{3})|(?:步骤\s*1|step 1).+(?:步骤\s*2|step 2)/iu.test(value)
  )
    return "format";
}

/** Issues contain no model text. A rejected description never removes an independent title. */
export function inspectDisplay(value: unknown, references: string[] = []) {
  const data = fields(value);
  const copy: Presentation = { displayTitle: {}, displayDescription: {} };
  const issues: DisplayIssue[] = [];
  for (const locale of locales) {
    for (const field of ["displayTitle", "displayDescription"] as const) {
      const pair = data[field];
      const raw = fields(pair)[locale];
      const title = field === "displayTitle";
      const candidate = title ? cleanTitle(raw, locale) || text(raw) : text(raw);
      let reason = pair != null && !isRecord(pair) ? ("type" as const) : issue(raw, candidate, locale, title);
      if (!reason && !title) {
        if (sameText(candidate, copy.displayTitle[locale] ?? "")) reason = "same_as_title";
        else if (references.some((ref) => sameText(candidate, ref))) reason = "retrieval";
      }
      if (reason) issues.push({ field, locale, reason, characters: Array.from(candidate).length });
      else copy[field][locale] = candidate;
    }
  }
  return { copy, issues };
}
export function validPresentation(value: unknown): Presentation {
  return inspectDisplay(value).copy;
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
  // Keep hash and edit comparison inputs identical across presentation rule upgrades.
  const firstParagraph = prose
    .split(/\r?\n\s*\r?\n/u)
    .map((block) => block.replace(/^#+[^\n]*(?:\n|$)/gmu, "").trim())
    .find((block) => block && !/^(?:---|[-*]\s|>|\d+[.)]|[|])/u.test(block));
  // Importers also copy the file's description to retrievalBlurb. Its independent
  // frontmatter provenance survives that copy, subject to the same prose checks.
  const originalPurposes = external
    ? [original.description, internal.skill_description].map((v) => text(v)).filter(Boolean)
    : [];
  const purposeCandidates = external && firstParagraph ? [...originalPurposes, firstParagraph] : originalPurposes;
  const retrieval = [procedure.retrievalBlurb, procedure.retrieval_blurb, triggerContext]
    .map((v) => text(v))
    .filter((ref) => !!ref && !originalPurposes.some((purpose) => sameText(purpose, ref)));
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
    purposeCandidates,
    retrieval,
    heading: heading ?? "",
    native,
    baseline,
    hash,
    edited,
    language,
    body: prose.slice(0, 1800)
  };
}

function readableName(name: string) {
  if (/^[a-z]{2,14}(?:[-_][a-z]{2,14}){1,2}$/i.test(name)) return name.replace(/[-_]/g, " ");
  return /^[\da-f]{8,}$|[a-z\d]{24,}|[_/\\]|(?:-[\w]+){2,}/iu.test(name) ? "" : name;
}

export function extractedDisplay(input: DisplayInput) {
  const displayTitle: Pair = {},
    displayDescription: Pair = {};
  for (const locale of locales) {
    for (const raw of [input.title, input.heading, readableName(input.name)]) {
      const candidate = cleanTitle(raw, locale);
      if (candidate && candidate !== input.description && !issue(raw, candidate, locale, true)) {
        displayTitle[locale] = candidate;
        break;
      }
    }
    for (const candidate of input.purposeCandidates) {
      if (
        candidate !== displayTitle[locale] &&
        !issue(candidate, candidate, locale, false) &&
        !input.retrieval.some((ref) => sameText(candidate, ref))
      ) {
        displayDescription[locale] = candidate;
        break;
      }
    }
  }
  return validPresentation(mergeDisplay({ displayTitle, displayDescription }, input.native));
}

/** An object mentioned verbatim in context can label the card, never count as a completed title. */
export function temporaryObject(input: DisplayInput) {
  const words = input.name.split(/[-_]+/u);
  const context = [input.title, input.heading, input.description, input.triggerContext, input.body].join(
    "\n"
  );
  for (const match of context.matchAll(/\b[A-Z][A-Za-z0-9]*(?: [A-Z][A-Za-z0-9]*){1,5}\b/gu)) {
    const tokens = match[0].toLowerCase().split(" ");
    if (tokens.every((word, i) => words[i]?.toLowerCase() === word) && match[0].length <= 48) return match[0];
  }
  return "";
}

export function storedPresentation(row: { title: string; description: string }, references: string[] = []) {
  const parse = (json: string): unknown => {
    try {
      return JSON.parse(json);
    } catch {
      return {};
    }
  };
  return inspectDisplay(
    { displayTitle: parse(row.title), displayDescription: parse(row.description) },
    references
  ).copy;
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

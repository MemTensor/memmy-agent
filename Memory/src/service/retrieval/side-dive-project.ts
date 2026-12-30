import { pinyin } from "pinyin-pro";
import type { SideDiveMetrics } from "./side-dive-recall.js";

// Match entire identifiers (including alternating letters and digits). Bare
// quantities, calendar components and durations are not project identifiers.
const codePattern = /(?<![a-z0-9_-])[a-z]{1,8}[-_]?\d[a-z0-9]*(?:[-_][a-z0-9]+)*(?![a-z0-9_-])/gi;
const topicPattern = /周报|日报|月报|季报|年报|投标|归档|交付|交接|包装(?:验收)?|入场|方案|验收|发货|合同|工单|订单|票据/gu;
const projectPattern = /([\p{Script=Han}]{2,16}?)\s*项目/gu;
const unique = (values: string[]) => [...new Set(values)];
const topics = (text: string) => unique(text.match(topicPattern) ?? []);
export function codes(text: string): string[] {
  const http = Array.from(text.matchAll(/(?:\bhttp\b|错误码|状态码)\s*[:：]?\s*([45]\d{2})(?!\d)/gi), m => m[1]!);
  return http.concat([...text.matchAll(codePattern)].flatMap(match => {
    const code = match[0];
    // Keep short interleaved codes (P5A73) but not a lone version like v2.
    return /\d.*\d/.test(code) ? [code.toLowerCase()] : [];
  }));
}

function projectNames(text: string) {
  return unique([...text.matchAll(projectPattern)].flatMap(m => {
    const name = m[1]!.replace(/^.*分站的?/u, "");
    const bare = name.replace(/^(?:帮我|请|查询|查找|整理|回忆|写下|关于|把|给|为|在|和|与|及|或)+/u, "");
    return name.length >= 2 ? [bare.length >= 2 ? bare : name] : [];
  }));
}

// Compare whole syllable sequences. At most one syllable may differ by
// tone OR a final nasal. No edit distance, fuzzy substring or name rewrite.
function reading(name: string) {
  const syllables = pinyin(name, { type: "array", toneType: "num" });
  return syllables.every(s => /^[a-zü]+[0-5]?$/u.test(s)) ? syllables : [];
}
function soundMatch(a: string[], b: string[]) {
  if (!a.length || a.length !== b.length) return;
  let near = false;
  for (const [i, left] of a.entries()) {
    const right = b[i]!;
    if (left === right) continue;
    const tone = (s: string) => s.replace(/\d$/, "");
    const nasal = (s: string) => s.replace(/(a|e|i)ng(?=\d?$)/, "$1n");
    if (near || (tone(left) !== tone(right) && nasal(left) !== nasal(right))) return;
    near = true;
  }
  return near ? "near" : "same";
}

export function requestedName(query: string) {
  const explicit = projectNames(query)[0];
  if (explicit) return explicit;
  // The station is an independent clue, never part of a bare project name.
  const subject = query.replace(/[\p{Script=Han}]{2,10}分站的?/gu, " ").trim();
  const prefix = subject.split(/周报|日报|月报|交接|包装|投标|归档|交付|代号|编号/u, 1)[0]!;
  if (prefix === subject) return;
  return prefix.match(/^([\p{Script=Han}]{2,8}?)\s*(?:(?:之前|上次|以前|最终|确认|确定|定|的)\s*)*$/u)?.[1];
}

function identifiers(query: string) {
  const result: { topic?: string; values: string[] }[] = [];
  let last = 0;
  for (const match of query.matchAll(topicPattern)) {
    const prefix = !result.length ? codes(query.slice(last, match.index)) : [];
    last = match.index + match[0].length;
    const rest = query.slice(last).split(topicPattern, 1)[0]!;
    result.push({ topic: match[0], values: [...prefix, ...codes(rest)] });
  }
  return result.length ? result : [{ values: codes(query) }];
}

// A code has to belong to the requested topic in this passage, not
// elsewhere in the document. Independently requested topics can proceed.
function matchesIdentifier(text: string, requested: ReturnType<typeof identifiers>, name?: string) {
  if (name && projectNames(text).some(n => n !== name)) return false;
  const clauses = text.split(/[。！？；;\n]/u);
  const heading = name && clauses[0]?.startsWith(name + "项目") &&
    !codes(clauses[0]).length && !topics(clauses[0]).length && projectNames(text).length === 1;
  return clauses.some((clause, i) => {
    if (name && !clause.includes(name) && !(i === 1 && heading)) return false;
    const actual = identifiers(clause);
    return requested.some(want => actual.some(item =>
      (!want.topic || item.topic === want.topic) && (want.values.length
        ? item.values.some(code => want.values.includes(code))
        : !!want.topic && item.values.length > 0)));
  });
}

export function projectGuard(query: string, texts: string[], spoken: boolean, metrics: SideDiveMetrics) {
  const name = requestedName(query);
  const expected = codes(query);
  const identifiersInQuery = expected.length ? identifiers(query) : [];
  const requestedTopics = topics(query);
  let scope = query;
  let selected: string | undefined;
  let unresolved = false;
  let rivals: string[] = [];
  let independent: string[] = [];
  if (spoken && name) {
    const names = unique(texts.flatMap(projectNames));
    const requested = projectNames(query);
    const alternatives = (project: string) => {
      const target = reading(project);
      return names.filter(n => {
        if (n.length !== project.length) return false;
        if (n === project) return true;
        const match = soundMatch(target, reading(n));
        if (match === "near") metrics.projectNear = 1;
        return !!match;
      });
    };
    // Never apply a station or identifier from one project to a different
    // one. A separate, unambiguous project is usable in either order.
    if (requested.length > 1) {
      for (const project of requested) {
        const candidates = alternatives(project);
        if (candidates.some(n => n !== project)) rivals.push(...candidates);
        else if (candidates.includes(project)) independent.push(project);
      }
      if (rivals.length) {
        unresolved = true;
        metrics.projectCollision = metrics.ambiguousProject = 1;
      }
    }
    if (!unresolved) rivals = alternatives(name);
    const collision = rivals.some(n => n !== name);
    const stations = [...query.matchAll(/([\p{Script=Han}]{2,10}分站)/gu)]
      .map(m => m[1]!.split("项目").at(-1)!.replace(/^(?:的|在|是)/u, ""));
    if (!unresolved && (collision || (stations.length && rivals.length))) {
      if (collision) metrics.projectCollision = 1;
      const spelling = [...query.matchAll(/(?:用字|写作|写的是|字是|明确为|[\p{Script=Han}]{2,4}的)[：:\s]*([\p{Script=Han}])(?=$|[\s，,。]|字)/gu)]
        .map(m => m[1]!);
      const clues = [...stations, ...expected, ...spelling];
      const supported = !clues.length ? [] : rivals.filter(n => {
        const own = texts.filter(text => {
          const found = projectNames(text);
          return found.length === 1 && found[0] === n;
        });
        return own.some(t => !requestedTopics.length || requestedTopics.some(topic => t.includes(topic))) &&
          spelling.every(char => n.includes(char)) &&
          stations.every(station => own.some(t => t.includes(station))) &&
          expected.every(code => {
            const requests = identifiersInQuery.filter(item => item.values.includes(code))
              .map(item => ({ topic: item.topic, values: [code] }));
            return own.some(t => matchesIdentifier(t, requests, n));
          });
      });
      if (supported.length === 1 && !/撤销|改为|换成|作废|不要|排除|不对/u.test(query)) {
        selected = supported[0]!;
        // Only narrow local eligibility. BGE and keyword lookup keep the original query.
        scope = selected + "项目 " + query.slice(query.indexOf(name) + name.length).replace(/^\s*项目/u, "");
        metrics.projectResolved = 1;
      } else {
        unresolved = true;
        metrics.ambiguousProject = 1;
        independent = [];
      }
    }
  }
  const accept = (text: string, linked = false) => {
    if (unresolved) {
      return independent.some(n => text.includes(n + "项目")) && !rivals.some(n => text.includes(n)) &&
        (!requestedTopics.length || requestedTopics.some(t => text.includes(t))) &&
        (!expected.length || matchesIdentifier(text, identifiersInQuery));
    }
    if (selected) {
      if (rivals.some(n => n !== selected && text.includes(n))) return false;
      const projects = projectNames(text);
      if (projects.some(n => n !== selected) || (!linked && !projects.includes(selected))) return false;
      if (requestedTopics.length && !requestedTopics.some(t => text.includes(t))) return false;
    }
    if (!expected.length) return true;
    if (!codes(text).length && /(?:参见|另见|详见|见|归档在)\s*《[^》]+》/u.test(text))
      return (!name || text.includes(selected ?? name)) && (!requestedTopics.length || requestedTopics.some(t => text.includes(t)));
    return matchesIdentifier(text, identifiersInQuery, linked ? undefined : selected ?? name);
  };
  return { scope, accept, unresolved };
}

import type { Document } from "./side-dive-fields.js";
import { attachmentName, bodyStart } from "./side-dive-passages.js";

type Calendar = { year?: number; month: number; day?: number };
type Target = Calendar & { year: number };
type Kind = "relative" | "weekday" | "recent_weekday" | "explicit" | "month_day" | "month";
export type DatePlan = {
  target: Target;
  kind: Kind;
  subject: string;
  keywords: string[];
  conflict: boolean;
};

const pad = (n: number) => String(n).padStart(2, "0");
const local = (date: Date): Target => ({ year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() });
const relative = /今天|今日|今早|今晨|今晚|昨天|昨日|昨晚|昨早|(?<!大)前天|\b(?:today|yesterday)\b|上个?月|(?<![下上])(?:本|这|上)?(?:周|星期)[一二三四五六日天]/gi;
// Consume the whole year first so that a different year cannot also match
// the requested month/day suffix. Do not turn arbitrary four-digit IDs into dates.
const calendar = /(?<![\da-z])(?:(?:(19\d\d|20\d\d)\s*[-/.年]\s*)?(\d{1,2})\s*[月./-]\s*(\d{1,2})(?:\s*[日号])?|(19\d\d|20\d\d)\s*[-/年]\s*(\d{1,2})月?|(\d{1,2})月|((?:19|20)\d{6}|\d{6}|\d{4}))(?!\d)/gi;

function dates(text: string, file = false) {
  const result: (Calendar & { raw: string })[] = [];
  for (const match of text.matchAll(calendar)) {
    const [raw, y, m, d, ym, mm, monthOnly, digits] = match;
    const before = text.slice(Math.max(0, match.index! - 10), match.index);
    const after = text.slice(match.index! + raw!.length, match.index! + raw!.length + 10);
    if (/^\d{1,2}[.-]\d{1,2}$/.test(raw!) && (/\d[.-]$/.test(before) || /^[.-]\d/.test(after))) continue;
    if (!y && !ym && !/月|日|号/.test(raw!) && (/(?:金额|报价|费用|单价|价格|编号|代号|订单|版本|[¥￥$])\s*[:：]?\s*$/.test(before) ||
        /^\s*(?:元|万元|块|美元|人民币|%|个|笔|ms\b|MB\b)/i.test(after))) continue;
    if (digits && !file && !/(?:^|[\s（(【_-])$|日期[:：]?$/.test(before) && !/^(?:会议|记录|纪要|[-_])/.test(after)) continue;
    if (digits && !file && /^[a-z0-9]/i.test(after)) continue;
    const year = digits && digits.length > 4 ? Number(digits.length === 6 ? "20" + digits.slice(0, 2) : digits.slice(0, 4))
      : y || ym ? Number(y || ym) : undefined;
    const month = Number(digits ? digits.slice(-4, -2) : m || mm || monthOnly);
    const day = digits ? Number(digits.slice(-2)) : d ? Number(d) : undefined;
    if (month < 1 || month > 12 || (day != null && (!day || day > new Date(year ?? 2000, month, 0).getDate()))) continue;
    result.push({ year, month, day, raw: raw! });
  }
  return result;
}

function resolveRelative(token: string, now: Date): { target: Target; kind: Kind } {
  const day = new Date(now);
  if (/^上个?月$/.test(token)) {
    day.setDate(1);
    day.setMonth(day.getMonth() - 1);
    return { target: { year: day.getFullYear(), month: day.getMonth() + 1 }, kind: "month" };
  }
  if (/周|星期/.test(token)) {
    const weekday = "一二三四五六日".indexOf(token.slice(-1).replace("天", "日"));
    const distance = weekday - (day.getDay() + 6) % 7;
    const bare = !/^[本这上]/.test(token);
    day.setDate(day.getDate() + distance - (token.startsWith("上") || (bare && distance > 0) ? 7 : 0));
    return { target: local(day), kind: bare ? "recent_weekday" : "weekday" };
  }
  day.setDate(day.getDate() - (token === "前天" ? 2 : /昨|yesterday/i.test(token) ? 1 : 0));
  return { target: local(day), kind: "relative" };
}

function inferYear(value: Calendar, now: Date): Target {
  const { month, day } = value;
  if (value.year) return { year: value.year, month, day };
  const today = local(now);
  let year = today.year - Number(month > today.month || (month === today.month && (day ?? 1) > today.day!));
  while (day && new Date(year, month, 0).getDate() < day) year--;
  return { year, month, day };
}

function matches(target: Target, value: Calendar) {
  return (!value.year || target.year === value.year) && target.month === value.month &&
    (target.day == null || target.day === value.day);
}

// Expand lexical terms only. A tool may preserve a relative phrase while
// supplying a mistaken conversion. Resolve the original phrase locally.
export function datePlan(query: string, now = new Date()): DatePlan | undefined {
  const tokens = query.match(relative) ?? [];
  if (tokens.length > 1) return;
  const explicit = dates(query);
  let target: Target, kind: Kind;
  if (tokens[0]) {
    ({ target, kind } = resolveRelative(tokens[0], now));
  } else {
    const value = explicit.find(e => e.year && e.day) ?? explicit.find(e => e.day) ?? explicit[0];
    if (!value) return;
    target = inferYear(value, now);
    kind = !value.day ? "month" : value.year ? "explicit" : "month_day";
  }
  const conflict = explicit.some(e => (e.year && e.year !== target.year) || e.month !== target.month ||
    (e.day != null && e.day !== target.day));
  if (conflict && (!tokens.length || explicit.length > 1)) return;
  let subject = query.replace(relative, " ");
  for (const e of explicit) subject = subject.replace(e.raw, " ");
  subject = subject.trim().replace(/^(?:上午|下午|早上|中午|晚上)(?:和|与|的|\s)+/u, "").trim();
  const { year, month, day } = target;
  const mm = pad(month), yyyy = String(year);
  const keywords = [yyyy, mm, month + "月"];
  if (day) {
    const dd = pad(day);
    keywords.push(dd, mm + dd, yyyy.slice(2) + mm + dd, yyyy + mm + dd, month + "月" + day + "日", month + "月" + day + "号");
  }
  return { kind, subject, target, keywords, conflict };
}

export function dateSignal(plan: DatePlan, doc: Pick<Document, "fields" | "createdAt">) {
  let source = "none", weight = 0;
  const other = new Set<string>();
  const consider = (text: string, file: boolean) => {
    for (const date of dates(text, file)) {
      if (matches(plan.target, date)) {
        const strength = file ? 4 : date.year ? 3 : 2;
        if (weight < strength) { weight = strength; source = file ? "attachment" : "body"; }
      } else if (date.day || !plan.target.day) {
        other.add([date.year, date.month, date.day].join("-"));
      }
    }
  };
  for (const field of doc.fields) {
    const name = field.fieldType === "userText" && attachmentName(field.text);
    if (name) consider(name, true);
    consider(field.text.slice(bodyStart(field.text)), false);
  }
  if (!weight) {
    if (other.size) weight = -1;
    else {
      const created = new Date(doc.createdAt);
      if (matches(plan.target, local(created))) { weight = 1; source = "created"; }
    }
  }
  // Retain the existing exact relative-day exclusion only for a single
  // unambiguous contradiction. A deadline alongside an event is not a veto.
  const exclude = plan.kind === "relative" && !plan.conflict && weight < 0 && other.size === 1;
  if (plan.kind === "recent_weekday" || plan.conflict) weight *= 0.5;
  return { source, weight, conflict: other.size > 0, exclude };
}

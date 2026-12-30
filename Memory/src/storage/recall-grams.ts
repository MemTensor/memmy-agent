import { recallValues } from "./recall-values.js";

export type GramTable = "recall_grams_v1" | "recall_grams_v2" | "recall_grams_v3";

function addLegacyPairs(pairs: Set<string>, text: string): void {
  for (const match of text.matchAll(/[A-Za-z0-9]+|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    const run = match[0].toLowerCase();
    for (let i = 1; i < run.length; i++) pairs.add(run.slice(i - 1, i + 1));
  }
}

const han = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ascii = /[a-z0-9]/;

// FTS5's ASCII tokenizer splits on ASCII punctuation and spaces. Keep the
// old plain pairs, and give every other atom an injective, longer spelling.
// Iterate code points, not UTF-16 halves. Reset the window for each scalar.
function addPairs(pairs: Set<string>, text: string): void {
  let older = "";
  let prev = "";
  for (const ch of text) {
    const cur = ch >= "A" && ch <= "Z" ? ch.toLowerCase() : ch;
    if (prev) {
      const a = ascii.test(prev);
      const b = ascii.test(cur);
      if ((a && b) || (han.test(prev) && han.test(cur))) {
        pairs.add(prev + cur);
      } else if (a || b) {
        pairs.add("x" + prev.codePointAt(0)!.toString(16) + "z" + cur.codePointAt(0)!.toString(16));
        if (b && ascii.test(older) && /[._:-]/.test(prev)) {
          pairs.add("t" + older + prev.charCodeAt(0).toString(16) + cur);
        }
      }
    }
    older = prev;
    prev = cur;
  }
}

export interface GramSource {
  id: string;
  memory_key: string | null;
  memory_value: string;
  tags_json: string;
  searchable_info: string;
  searchable_properties: string;
}

export function encodeGrams(row: GramSource): string {
  const pairs = new Set<string>();
  const values = recallValues(row.searchable_info, row.searchable_properties, row.tags_json);
  addPairs(pairs, row.id);
  if (row.memory_key) addPairs(pairs, row.memory_key);
  addPairs(pairs, row.memory_value);
  for (const field of [values.tags, values.info, values.properties]) {
    for (const value of field) addPairs(pairs, value);
  }
  return [...pairs].join(" ");
}

export function bigramMatch(terms: readonly string[], table: GramTable = "recall_grams_v3"): string | undefined {
  const branches: string[] = [];
  const all = new Set<string>();
  for (const term of new Set(terms)) {
    // The original postings cover CJK and two-letter ASCII searches only.
    // An unsupported OR branch invalidates the entire prefilter.
    if (term.length > 128 || term.includes("\0")) return;
    if (table === "recall_grams_v1" && !/^(?:[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}|[A-Za-z0-9]{2})$/.test(term)) return;
    const pairs = new Set<string>();
    if (table === "recall_grams_v3") addPairs(pairs, term);
    else addLegacyPairs(pairs, term);
    for (const pair of pairs) all.add(pair);
    if (!pairs.size || all.size > 512) return;
    branches.push("(" + [...pairs].map(pair => '"' + pair + '"').join(" AND ") + ")");
  }
  return branches.length ? branches.join(" OR ") : undefined;
}

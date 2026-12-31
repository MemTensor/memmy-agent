import stem from "wink-porter2-stemmer";

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
// English stop words are filtered before Porter2 stemming, as in Codex's BM25 tokenizer.
const stopWords = new Set((
  "i me my myself we our ours ourselves you you're you've you'll you'd your yours yourself yourselves " +
  "he him his himself she she's her hers herself it it's its itself they them their theirs themselves " +
  "what which who whom this that that'll these those am is are was were be been being have has had having " +
  "do does did doing a an the and but if or because as until while of at by for with about against between " +
  "into through during before after above below to from up down in out on off over under again further " +
  "then once here there when where why how all any both each few more most other some such no nor not " +
  "only own same so than too very s t can will just don don't should should've now d ll m o re ve y ain " +
  "aren aren't couldn couldn't didn didn't doesn doesn't hadn hadn't hasn hasn't haven haven't isn isn't " +
  "ma mightn mightn't mustn mustn't needn needn't shan shan't shouldn shouldn't wasn wasn't weren weren't " +
  "won won't wouldn wouldn't"
).split(" "));

const CHARACTER_WEIGHT = 0.5;
const K1 = 1.2;
const B = 0.75;

function terms(text: string): string[] {
  const normalized = text.replace(/([a-z])([A-Z])/gu, "$1 $2").normalize("NFKD")
    .replace(/\p{M}/gu, "").replace(/’/gu, "'").toLowerCase();
  const result: string[] = [];
  for (const [part] of normalized.matchAll(/\p{Script=Han}+|[a-z0-9]+(?:'[a-z]+)?/gu)) {
    if (/^\p{Script=Han}/u.test(part)) {
      // Count single characters once, even when ICU also segments them as words.
      // They retain partial matches for names and compounds with varying boundaries.
      for (const { segment } of segmenter.segment(part)) {
        if (!/^\p{Script=Han}$/u.test(segment)) result.push(segment);
      }
      for (const char of part) result.push(char);
    } else if (!stopWords.has(part)) {
      result.push(/^[a-z']{3,64}$/u.test(part) ? stem(part) : part);
    }
  }
  return result;
}

type Posting = { name: string; score: number };

/** Immutable search metadata only. Schema activation stays in the session's ToolDiscovery. */
export class ToolSearchIndex {
  private readonly postings = new Map<string, Posting[]>();

  constructor(private readonly documents: Map<string, string>) {
    const lengths = new Map<string, number>();
    let total = 0;
    for (const [name, text] of documents) {
      const counts = new Map<string, number>();
      const tokens = terms(text);
      for (const term of tokens) {
        counts.set(term, (counts.get(term) ?? 0) + 1);
      }
      lengths.set(name, tokens.length);
      total += tokens.length;
      for (const [term, frequency] of counts) {
        const list = this.postings.get(term) ?? [];
        list.push({ name, score: frequency });
        this.postings.set(term, list);
      }
    }

    // Fold BM25's document statistics into each posting once, outside the query path.
    const average = total / documents.size || 1;
    for (const [term, list] of this.postings) {
      const idf = Math.log1p((documents.size - list.length + 0.5) / (list.length + 0.5));
      const weight = /^\p{Script=Han}$/u.test(term) ? CHARACTER_WEIGHT : 1;
      for (const posting of list) {
        const tf = posting.score;
        const norm = 1 - B + B * lengths.get(posting.name)! / average;
        posting.score = weight * idf * tf * (K1 + 1) / (tf + K1 * norm);
      }
    }
  }

  matches(documents: Map<string, string>): boolean {
    if (documents.size !== this.documents.size) return false;
    for (const [name, text] of documents) {
      if (this.documents.get(name) !== text) return false;
    }
    return true;
  }

  search(query: string): string[] {
    const scores = new Map<string, number>();
    for (const term of new Set(terms(query))) {
      for (const { name, score } of this.postings.get(term) ?? []) {
        scores.set(name, (scores.get(name) ?? 0) + score);
      }
    }
    return [...scores].sort(([a, left], [b, right]) => right - left || a.localeCompare(b)).map(([name]) => name);
  }
}

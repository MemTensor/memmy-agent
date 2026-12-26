/**
 * Hide secrets before delivering back.
 *
 * <p>The executor's Agent brings commands and output into the run verbatim, and those may contain her own keys,
 * tokens and passwords. Progress and results all pass through here before upload: matched fragments are
 * replaced with {@link REDACTED} and the number of replacements is counted, so both sides see "N possible secrets
 * were hidden before delivery" in the assist session.</p>
 *
 * <p>The rules only recognize credentials with a definite shape, preferring to miss one over damaging ordinary
 * text: for example `sk-` followed by fewer than 20 characters does not count, and `password` counts only when it
 * appears in an assignment or key-value pair. Redacted text no longer contains the original, and processing it
 * again does not double-count.</p>
 */

/** The text substituted in place of a secret: both sides see it in the assist session and know it was hidden there. */
export const REDACTED = "[已隐藏]";

export interface RedactionResult {
  text: string;
  /** How many places were replaced. */
  count: number;
}

/** One rule: either the whole match is replaced with {@link REDACTED}, or only the matching part is replaced. */
interface RedactionRule {
  pattern: RegExp;
  /** Keep the first captured group (the `Authorization: Bearer ` prefix, for example) and replace only the rest. */
  keep?: number;
  /**
   * Which kind of credential matched: only used in the "where a secret may be" hint and does not take part in the
   * replacement.
   */
  kind: string;
}

/**
 * Rules are ordered so the longer and more specific ones replace first: PEM blocks are consumed whole, and the
 * rest are recognized by prefix. Key-value rules come last so a value already replaced with {@link REDACTED} is not
 * counted twice.
 */
const RULES: readonly RedactionRule[] = [
  // PEM private key: the whole span from BEGIN to END no matter how many lines it covers.
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, kind: "私钥" },
  // AWS access key (starts with AKIA/ASIA, 20 characters total).
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, kind: "AWS 访问密钥" },
  // GitHub tokens of every kind: ghp_/gho_/ghu_/ghs_/ghr_ plus the fine-grained github_pat_.
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu, kind: "GitHub 令牌" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, kind: "GitHub 令牌" },
  // OpenAI / Anthropic keys: sk-, sk-ant-, sk-proj-. Fewer than 20 characters after it does not count, to avoid
  // clobbering words like `sk-learn`.
  { pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/gu, kind: "API Key" },
  // Slack's xox family.
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/gu, kind: "Slack 令牌" },
  // GitLab personal access token.
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/gu, kind: "GitLab 令牌" },
  // Google API key: AIza plus 35 characters.
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu, kind: "Google API Key" },
  // JWT: three base64url segments, the first starting with eyJ (`{"`).
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/gu, kind: "JWT" },
  // Credentials in request headers: keep the header name and auth scheme, hide only the value.
  { pattern: /\b(Authorization\s*:\s*(?:Bearer|Basic|Token|Digest)?\s*)([^\s"',;]+)/giu, keep: 1, kind: "Authorization 头" },
  { pattern: /\b(Cookie\s*:\s*)([^\n\r]+)/giu, keep: 1, kind: "Cookie 头" },
  { pattern: /\b(Set-Cookie\s*:\s*)([^\n\r]+)/giu, keep: 1, kind: "Cookie 头" },
  // Assignments and key-value pairs: PASSWORD=…, *_TOKEN=…, *_SECRET=…, *_API_KEY=…, password: …, with case-insensitive
  // key names.
  {
    pattern: /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET))(["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/giu,
    keep: 2,
    kind: "密码或令牌赋值"
  }
];

/** A marker already substituted takes no further rules: it holds no credential itself but blocks value matches. */
function alreadyRedacted(value: string): boolean {
  return value === REDACTED || value.startsWith(REDACTED);
}

/**
 * One suspected credential detected: position, length, kind. Used only to point out where to remove something, never
 * carrying the original.
 */
export interface SecretHit {
  /** Start position within the text that was passed in. */
  index: number;
  length: number;
  /** Which kind, for example "private key" or "GitHub token". */
  kind: string;
}

/**
 * Detect without replacing: returns the hit positions and kinds. Used before sending a request to block requests
 * carrying secrets. The rules are exactly the same set as {@link redactSecrets}; of overlapping hits only the
 * earliest is kept, so one place is never reported twice.
 */
export function findSecrets(input: string): SecretHit[] {
  if (!input) return [];
  const hits: SecretHit[] = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    for (const match of input.matchAll(rule.pattern)) {
      if (typeof match.index !== "number" || !match[0]) continue;
      hits.push({ index: match.index, length: match[0].length, kind: rule.kind });
    }
  }
  hits.sort((left, right) => left.index - right.index || right.length - left.length);
  const merged: SecretHit[] = [];
  for (const hit of hits) {
    const last = merged[merged.length - 1];
    if (last && hit.index < last.index + last.length) continue;
    merged.push(hit);
  }
  return merged;
}

/**
 * Hide credentials inside a piece of text. Returns the replaced text and the number of replacements.
 * `count` only counts replacements that actually contained the original: a matched value that is already
 * {@link REDACTED} is not counted again.
 */
export function redactSecrets(input: string): RedactionResult {
  let text = input;
  let count = 0;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    text = text.replace(rule.pattern, (match: string, ...groups: unknown[]) => {
      const keep = rule.keep ?? 0;
      const kept = keep > 0 ? groups.slice(0, keep).map((value) => String(value ?? "")).join("") : "";
      const rest = keep > 0 ? match.slice(kept.length) : match;
      if (alreadyRedacted(rest.trim())) return match;
      count += 1;
      return keep > 0 ? `${kept}${REDACTED}` : REDACTED;
    });
  }
  return { text, count };
}

/**
 * One item in a run: only fields that can carry the original are processed (description, thinking, command and output);
 * the name and status stay as they are.
 */
export interface RedactableTranscriptItem {
  kind: string;
  [key: string]: unknown;
}

export interface RedactTranscriptResult<T> {
  items: T[];
  count: number;
}

/**
 * Hide credentials in a run transcript. Tool call names (`rm -rf ~/x`, `reading ~/.ssh/id_rsa`) and statuses are
 * left alone: they are part of "how far it got" and the UI has to display them as given; cases where the command
 * carries a token are covered by the input field.
 */
export function redactTranscript<T extends RedactableTranscriptItem>(items: readonly T[]): RedactTranscriptResult<T> {
  let count = 0;
  const redacted = items.map((item) => {
    if (item.kind === "text" || item.kind === "thinking" || item.kind === "user") {
      const text = typeof item.text === "string" ? item.text : "";
      const result = redactSecrets(text);
      count += result.count;
      return result.count ? { ...item, text: result.text } : item;
    }
    if (item.kind === "tool") {
      const input = typeof item.input === "string" ? item.input : "";
      const output = typeof item.output === "string" ? item.output : "";
      const redactedInput = redactSecrets(input);
      const redactedOutput = redactSecrets(output);
      count += redactedInput.count + redactedOutput.count;
      if (!redactedInput.count && !redactedOutput.count) return item;
      return {
        ...item,
        ...(redactedInput.count ? { input: redactedInput.text } : {}),
        ...(redactedOutput.count ? { output: redactedOutput.text } : {})
      };
    }
    return item;
  });
  return { items: redacted, count };
}

/** A list of steps (the summary): what was done and the output, both passages processed. */
export function redactSteps(steps: ReadonlyArray<{ text: string; output?: string }>): {
  steps: Array<{ text: string; output?: string }>;
  count: number;
} {
  let count = 0;
  const result = steps.map((step) => {
    const text = redactSecrets(step.text);
    const output = step.output === undefined ? null : redactSecrets(step.output);
    count += text.count + (output?.count ?? 0);
    if (!text.count && !output?.count) return step;
    return { text: text.text, ...(output?.count ? { output: output.text } : step.output === undefined ? {} : { output: step.output }) };
  });
  return { steps: result, count };
}

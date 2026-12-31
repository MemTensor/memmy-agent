import type { ReactNode } from "react";

// Project memory text is written as light Markdown (inline code and bold) without a full renderer.
const INLINE_TOKEN = /(`+)([^`]+?)\1|\*\*([^*]+?)\*\*/g;
const SENTENCE_END = new Set(["。", "！", "？", "!", "?"]);
const SENTENCE_CLOSER = new Set(["”", "」", "』", "）", ")", "】", "»"]);

export function inlineNodes(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  INLINE_TOKEN.lastIndex = 0;
  while ((match = INLINE_TOKEN.exec(text))) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    if (match[1]) nodes.push(<code key={key++}>{match[2]}</code>);
    else nodes.push(<strong key={key++}>{match[3]}</strong>);
    last = INLINE_TOKEN.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function InlineText({ text }: { text: string }) {
  return <>{inlineNodes(text)}</>;
}

function sentencesOf(block: string) {
  const sentences: string[] = [];
  let current = "";
  let code = false;
  let pendingEnd = false;
  for (const char of block) {
    if (pendingEnd) {
      if (SENTENCE_CLOSER.has(char) || SENTENCE_END.has(char)) {
        current += char;
        continue;
      }
      const sentence = current.trim();
      if (sentence) sentences.push(sentence);
      current = "";
      pendingEnd = false;
    }
    current += char;
    if (char === "`") code = !code;
    else if (!code && SENTENCE_END.has(char)) pendingEnd = true;
  }
  const last = current.trim();
  if (last) sentences.push(last);
  return sentences;
}

/** Break a dense model-written paragraph into readable lines, keeping every word intact. */
export function proseParagraphs(text: string, maxLength = 110) {
  const blocks = text.split(/\n+/).map((block) => block.trim()).filter(Boolean);
  const paragraphs: string[] = [];
  for (const block of blocks) {
    const sentences = sentencesOf(block);
    let current = "";
    for (const sentence of sentences) {
      if (current && current.length + sentence.length > maxLength) {
        paragraphs.push(current);
        current = sentence;
      } else {
        current += sentence;
      }
    }
    if (current) paragraphs.push(current);
  }
  return paragraphs.length ? paragraphs : [text];
}

/** Numbered steps from a card field, or null when the field is prose rather than a list. */
export function parseSteps(text: string): string[] | null {
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const steps: string[] = [];
  for (const line of lines) {
    const match = /^\d+\s*[.、)]\s*(.*)$/u.exec(line);
    if (!match?.[1]?.trim()) return null;
    steps.push(match[1].trim());
  }
  return steps;
}

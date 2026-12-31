import { createHash } from "node:crypto";
import type { LinkedL1Summary } from "../memory-adapter.js";
import { frontmatterValue } from "./rollup.js";

/** CH keeps the uploaded activity in the same document when L1 replaces its display fields. */
const documentParts = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)([\s\S]*)$/u;
const displayField = /^(?:title|description|summary_state):/u;
const evidenceHeading = "## Recording evidence\n\n";

export function markdownEvidenceHash(source: string): string {
  return createHash("sha256").update(source.replace(/\r\n/gu, "\n")).digest("hex");
}

function displayBody(title: string, text: string): string {
  const heading = title.replace(/[\r\n]+/gu, " ").replace(/[\\`*_[\]<>#]/gu, "\\$&");
  return `\n# ${heading}\n\n## Memory summary\n\n${text}\n\n${evidenceHeading}`;
}

/** Recover the original upload input, even after raw-event retention expires. */
export function sourceMarkdown(markdown: string): string {
  if (!markdown.includes("\nl1_source_fields: ")) return markdown;
  const parts = documentParts.exec(markdown);
  const encoded = parts?.[1].match(/^l1_source_fields: (.+)$/mu)?.[1];
  if (!parts || !encoded) return markdown;
  let saved;
  try { saved = JSON.parse(encoded); } catch { return ""; }
  if (!Array.isArray(saved) || !Array.isArray(saved[0]) || typeof saved[1] !== "string") return "";
  const title = frontmatterValue(markdown, "title") ?? "";
  const summary = frontmatterValue(markdown, "description") ?? "";
  const prefix = displayBody(title, summary);
  if (!parts[3].startsWith(prefix)) return "";
  const header = parts[1].split(/\r?\n/u).filter(line =>
    !/^(?:title|description|summary_state|evidence_revision|l1_evidence_hash|l1_memory_id|l1_source_fields):/u.test(line));
  for (const field of saved[0]) {
    if (!Array.isArray(field) || !Number.isSafeInteger(field[0]) || field[0] < 0 || field[0] > header.length
      || typeof field[1] !== "string" || !displayField.test(field[1]) || /[\r\n]/u.test(field[1])) return "";
    header.splice(field[0], 0, field[1]);
  }
  return `---\n${header.join("\n")}\n---${parts[2]}${saved[1]}${parts[3].slice(prefix.length)}`;
}

export function withL1Summary(source: string, { revision, memoryId, title, text }: LinkedL1Summary): string {
  const parts = documentParts.exec(source);
  if (!parts) throw new Error("Computer History Markdown has no frontmatter");
  // Keep old prose and all subordinate sections readable. Save only the original
  // field lines and leading headings needed to reconstruct the evidence.
  const opening = parts[3].match(/^\s*(?:# [^\r\n]*\r?\n\s*)?(?:## Memory summary[ \t]*\r?\n\s*)?/u)![0];
  const lines = parts[1].split(/\r?\n/u);
  const fields = lines.flatMap((line, index) => displayField.test(line) ? [[index, line]] : []);
  const header = lines.filter(line => !displayField.test(line));
  header.push(`title: ${JSON.stringify(title)}`, `description: ${JSON.stringify(text)}`, "summary_state: ready",
    `evidence_revision: ${revision}`, `l1_evidence_hash: ${markdownEvidenceHash(source)}`, `l1_memory_id: ${JSON.stringify(memoryId)}`, `l1_source_fields: ${JSON.stringify([fields, opening])}`);
  return `---\n${header.join("\n")}\n---${parts[2]}${displayBody(title, text)}${parts[3].slice(opening.length)}`;
}

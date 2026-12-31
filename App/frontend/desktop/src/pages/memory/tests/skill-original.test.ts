import { expect, it } from "vitest";
import { frontMatter, previewHeight } from "../skill-original.js";

it.each([
  "\uFEFF---\r\nname: 'pdf' # keep quotes\r\nmetadata:\r\n  tags: [pdf, file]\r\n...\r\n",
  "---\n- first\n- second\n---\n",
  "---\ndescription: |\n  before\n  ---\n  after\n---\n"
])("keeps the exact YAML prefix, including its delimiters and line endings", (header) => {
  expect(frontMatter(header + "# Heading\n---\nbody")).toBe(header);
});

it.each([
  "---\nname: unclosed",
  "---\nname: [unclosed\n---\nKeep this sentence.",
  "---\njust a paragraph\n---\nText",
  "---\n---\nParagraph",
  "Ordinary text\n---\nname: elsewhere\n---",
  "~~~yaml\n---\nname: code\n---\n~~~"
])("falls back to the entire Markdown document for %s", (text) => {
  expect(frontMatter(text)).toBe("");
});

it("reserves the action only when content overflows, even by a fraction of a line", () => {
  expect(previewHeight(55, 120, 30)).toBeNull();
  expect(previewHeight(120, 120, 30)).toBeNull();
  expect(previewHeight(120.25, 120, 30)).toBe(90);
  expect(previewHeight(140, 120, 30)).toBe(90);
  expect(previewHeight(100, 15, 30)).toBe(0);
});

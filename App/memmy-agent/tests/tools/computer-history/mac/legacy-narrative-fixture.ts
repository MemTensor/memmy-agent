/** Minimal legacy file shape used by upgrade, coverage and recovery fixtures. */
export function applyNarrative(markdown: string, narrative: { title: string; description: string; body: string }): string {
  const frontmatter = markdown.match(/^---\n([\s\S]*?)\n---/u)![1].split("\n")
    .filter(line => !/^(?:title|description|summary_state):/u.test(line));
  const citations = markdown.match(/^## Citations$[\s\S]*/mu)?.[0] ?? "";
  return ["---", ...frontmatter, "title: " + JSON.stringify(narrative.title),
    "description: " + JSON.stringify(narrative.description), "summary_state: ready", "---", "",
    "# " + narrative.title, "", narrative.body, "", citations].join("\n");
}

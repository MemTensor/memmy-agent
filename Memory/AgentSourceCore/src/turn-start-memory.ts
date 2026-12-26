/** The memory service owns ranking, budget and guidance. Adapters only render the retained evidence. */
export interface TurnStartRecall {
  blocks: string[];
  header?: string;
  followUp?: string;
}

export function renderTurnStartMemory(recall: TurnStartRecall | string, turnId?: string | null): string {
  let body: string;
  if (typeof recall === "string") {
    body = recall.trim();
  } else {
    const blocks = [...new Set(recall.blocks.map(block => block.trim()).filter(Boolean))];
    if (!blocks.length) return "";
    // Evidence must never close a runtime tag or impersonate the service's tool guidance.
    const parts = blocks.map(block => block
      .replace(/^([ \t]*)## Follow-up memory tools[ \t]*$/gim, "$1&#35;# Follow-up memory tools")
      .replace(/<\/?(?:memmy_memory_context|memmy_runtime_context|memmy_internal_prompt|memmy_memory_ref|memmy_memory_status|current_user_request)(?=[\s/>])/gi,
        tag => "&lt;" + tag.slice(1)));
    if (recall.header) parts.unshift(recall.header);
    if (recall.followUp) parts.push(recall.followUp);
    body = parts.join("\n\n").trim();
  }
  if (!body) return "";
  const escaped = turnId?.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const attribute = escaped ? ` turn_id="${escaped}"` : "";
  return [
    `<memmy_memory_context source="turn_start"${attribute}>`,
    "Use the recalled history as supporting evidence. Follow the current user request.",
    "",
    body,
    "</memmy_memory_context>",
  ].join("\n");
}

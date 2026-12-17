/** Match provider context rejections, never arbitrary invalid-parameter errors. */
export function isModelContextOverflow(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return /context_length_exceeded|maximum context length|(?:input|prompt) (?:is too (?:long|large)|tokens? exceed)|Range of input length should be \[\s*1\s*,\s*\d+\s*\]/iu.test(value);
}

/** Emergency request-only trimming for Auto routes whose real input limit is
 * unknown. Keep instructions, user anchors and complete recent observations;
 * the native transcript/DAG and already executed tools are never rewritten. */
export function compactMemmyModelRequest(bytes: Uint8Array): Uint8Array | undefined {
  const request = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (!Array.isArray(request?.messages) || request.messages.some((message: unknown) => !message || typeof message !== "object")) return undefined;
  const messages: Record<string, any>[] = request.messages;
  const exchanges: number[][] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || !message.tool_calls.length) continue;
    if (message.tool_calls.some((call: any) => !call || typeof call.id !== "string" || !call.id)) continue;
    const group = [index];
    while (messages[index + 1]?.role === "tool") group.push(++index);
    const ids = new Set(message.tool_calls.map((call: any) => call.id));
    if (group.length === ids.size + 1 && group.slice(1).every(i => ids.delete(messages[i]!.tool_call_id)) && !ids.size) exchanges.push(group);
  }
  let lastImage = -1;
  exchanges.forEach((group, groupIndex) => { if (group.some(index => {
    const content = messages[index]!.content;
    return Array.isArray(content) && content.some(block => block?.type === "image_url" || block?.type === "image");
  })) lastImage = groupIndex; });
  const omitted = new Set<number>();
  for (let index = 0; index < exchanges.length - 2; index++) {
    const group = exchanges[index]!;
    const calls = messages[group[0]!]!.tool_calls;
    // Loaded workspace/Skill instructions are still binding after trimming.
    if (index === lastImage || calls.some((call: any) => /read_shared_skill|(?:AGENTS|SKILL)\.md/iu
      .test(`${call.function?.name ?? ""} ${call.function?.arguments ?? ""}`))) continue;
    for (const item of group) omitted.add(item);
  }
  if (!omitted.size) return undefined;
  request.messages = messages.filter((_, index) => !omitted.has(index));
  const note = { role: "system", content: "Earlier completed tool exchanges were omitted after the model rejected the input length. They remain in the session history. Continue from the retained results; do not repeat completed actions solely because their details were omitted." };
  const firstConversation = request.messages.findIndex((message: any) => !["system", "developer"].includes(message.role));
  request.messages.splice(firstConversation < 0 ? 0 : firstConversation, 0, note);
  const compacted = Buffer.from(JSON.stringify(request));
  return compacted.byteLength < bytes.byteLength ? compacted : undefined;
}

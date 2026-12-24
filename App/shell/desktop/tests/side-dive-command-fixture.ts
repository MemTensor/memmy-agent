import { AppEventQueue } from "../src/main/side-dive/app-events.js";
import { feedbackHistory } from "../src/main/side-dive/feedback.js";
import { commandStream, parsePlan, type Connect, type Planner, type Request, type StreamItem } from "../src/main/side-dive/model-protocol.js";
import { motionParts } from "../src/main/side-dive/temporal.js";

// A transport fixture. Real parsers, queue, turn ownership and provider
// validation run here without launching a desktop session or taking input.
function packets(r: Request, corrected = false, stateless = false) {
  const feedback = feedbackHistory(r.recentCommands ?? [], r.submissionID, r.preceding, false);
  return [
    { role: "system", content: stateless && corrected ? "commands\nrepair" : "commands" },
    { role: "user", content: [
      ...motionParts(r.liveHistory),
      { type: "text", text: JSON.stringify({ ...(r.partialSpeech ? { speechHypothesis: r.instruction } : { request: r.instruction, reviewedSpeech: r.reviewedSpeech }),
        state: r.pendingAction ? undefined : r.view?.text, feedback, previousWindows: r.previousWindows,
        pendingAction: r.pendingAction, corrected: !stateless && corrected || undefined }) },
      ...(r.view?.image ? [{ type: "image_url", image_url: { url: r.view.image } }] : []),
    ] },
  ];
}

export function commandFixture(connect: Connect): Planner {
  return async function* (request, signal, withdraw) {
    const queue = new AppEventQueue(request.view, request.captureTime, request.mousePosition);
    const continuation = !!request.view && !!request.recentCommands?.length;
    let structured = false;
    const frames = commandStream<StreamItem[]>({
      connect, signal, fast: false, messages: (corrected, mode) => packets(request, corrected, mode === "stateless"),
      localTurn: request.submissionID ? {
        submissionID: request.submissionID,
        speechID: request.speechID, freshVisual: request.freshVisual, later: request.later,
        continuation: continuation ? () => packets(request) : undefined,
        allowAssistantText: continuation ? true : undefined,
      } : undefined,
      assistantText: continuation ? text => [{ plan: parsePlan(JSON.stringify({ op: "done", text })) }] : undefined,
      parse(record) {
        const value = JSON.parse(record);
        structured ||= value.type?.startsWith("computer.") === true;
        const items: StreamItem[] = [];
        if (value.type === "computer.commands") {
          for (const { id, plan, groupIDs } of queue.accept(value, withdraw))
            items.push({ commandID: id, plan, ...(groupIDs && { groupIDs }) });
        } else if (value.type?.startsWith("computer.")) {
          const item = queue.submit(value);
          if (item) items.push(item);
        } else {
          if (!queue.complete) throw Error("Interrupted command group");
          items.push({ plan: parsePlan(record) });
        }
        if (queue.ended) return { plan: [{ cancelled: true, ...(queue.requestedHangup && { hangup: true }) }], end: true };
        return { plan: items.length || queue.sawCancellation ? items : undefined,
          end: items.some(item => item.plan?.steps.some(step => step.op === "done" || step.op === "ask")) };
      },
      complete: () => queue.complete,
      allowCorrection: () => !structured && !request.speechID && !request.partialSpeech,
    });
    let published = false;
    for await (const { plan, tokens, responseID } of frames) {
      if (tokens) yield { tokens };
      for (const item of plan ?? []) {
        published = true;
        if (request.partialSpeech) yield { speechProposal: item.plan };
        else yield responseID && !item.commandID ? { ...item, responseID } : item;
      }
    }
    if (queue.sawCancellation && !published) yield { cancelled: true };
  };
}

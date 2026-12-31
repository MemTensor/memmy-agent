import { expect, it } from "vitest";
import { ScheduleTurn } from "../../../src/integrations/channels/providers/websocket/schedule-turn.js";

it.each(["cancel", "denied", "interrupted", "error"])("preserves %s without publishing partial artifacts", phase => {
  const turn = new ScheduleTurn("chat", "id");
  turn.consume({ event: "message_accepted", client_request_id: "id" });
  turn.consume({ event: "turn_end", turn_id: "other", status: "stop" });
  turn.consume({ event: "turn_end", turn_id: "id", status: phase, error: "detail" });
  expect(turn.finished).toBe(true);
  expect(turn.observation()).toEqual({ sessionId: "chat", turnId: "id", phase, summary: "detail" });
});

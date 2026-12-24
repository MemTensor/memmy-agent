import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { SpeechStream } from "../../src/main/side-dive-memmy/speech.js";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../../src/main/side-dive-memmy/models.js", () => ({ websocket: connect }));

function cloudStream() {
  const socket = new EventEmitter();
  connect.mockReturnValueOnce(socket);
  const stream = new SpeechStream({
    accountId: "test", credential: "test", region: "intl",
    apiBase: "https://example.invalid", asrUrl: "wss://example.invalid/api/agentAsr/stream",
  }, () => true);
  const events: unknown[] = [];
  stream.on("message", data => events.push(JSON.parse(data)));
  const send = (frame: object) => socket.emit("message", JSON.stringify({ sentenceId: 0, ...frame }), false);
  return { send, events };
}

describe("Memmy cloud speech frames", () => {
  it("does not mistake malformed revisions for withdrawals or consume a sentence ID without text", () => {
    const { send, events } = cloudStream();
    send({ type: "partial", text: "use" });
    send({ type: "partial" });
    send({ type: "partial", text: null });
    send({ type: "sentence" });
    send({ type: "sentence", text: 42 });
    send({ type: "sentence", text: "use the second one" });
    send({ type: "partial", text: "late" });
    send({ type: "sentence", text: "duplicate" });
    expect(events).toEqual([
      { type: "partial", text: "use" },
      { type: "final", text: "use the second one" },
    ]);
  });

  it("keeps explicit empty revisions and a confirmed empty sentence", () => {
    const { send, events } = cloudStream();
    send({ type: "partial", text: "use" });
    send({ type: "partial", text: "" });
    send({ type: "sentence", text: "" });
    send({ type: "sentence", text: "late" });
    expect(events).toEqual([
      { type: "partial", text: "use" },
      { type: "partial", text: "" },
      { type: "final", text: "" },
    ]);
  });
});

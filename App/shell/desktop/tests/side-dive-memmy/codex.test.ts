import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { exchange, negotiate, readCodex } from "../../src/main/side-dive-memmy/codex.js";
import { digest } from "../../src/main/side-dive-memmy/settings.js";
import { NativeContext } from "../../src/main/side-dive/native-context.js";

// All signals, credentials and SDP here belong to fixtures. Never invoke a local installation.
const signal = () => new AbortController().signal;
const grant = { profile: digest("fixture"), token: "dummy-session", workspace: "test-space" };
const sdp = [
  "v=0",
  "m=audio 9",
  "m=video 9",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "a=rtpmap:111 opus/48000/2",
  "a=rtpmap:98 H264/90000",
  "a=fingerprint:sha-256 test",
].join("\r\n");
const success = () => Response.json({ transport: { type: "webrtc", sdp } });

describe("Mac Codex selection", () => {
  it.runIf(process.platform !== "win32")(
    "uses private app-server stdio with an explicit login check",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "memmy-codex-"));
      const fixture = join(dir, "fixture");
      const payload = Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: grant.workspace } }),
      ).toString("base64url");
      function install(loggedIn: boolean) {
        writeFileSync(
          fixture,
          `#!/bin/sh
[ "$*" = "app-server --listen stdio://" ] || exit 1
while IFS= read -r request; do
  case "$request" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"initialized"'*) : ;;
    *'"method":"account/read"'*) echo '{"id":2,"result":{"account":${loggedIn ? '{"type":"chatgpt"}' : "null"},"userId":"test"}}' ;;
    *'"method":"getAuthStatus"'*'"includeToken":true'*) echo '{"id":3,"result":{"authMethod":"chatgpt","authToken":"test.${payload}.test"}}' ;;
    *) exit 2 ;;
  esac
done
`,
          { mode: 0o700 },
        );
      }
      try {
        await expect(readCodex(signal(), false, fixture)).rejects.toThrow("codexMissing");
        install(false);
        await expect(readCodex(signal(), false, fixture)).rejects.toThrow("codexLogin");
        install(true);
        const session = await readCodex(signal(), false, fixture);
        expect(session.profile).toBe(digest("codex", grant.workspace, "test"));
        expect(session.workspace).toBe(grant.workspace);
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );
  it("only sends the selected session to the fixed realtime service", async () => {
    const request = vi.fn(async (url: RequestInfo | URL, options?: RequestInit) => {
      expect(url).toBe("https://chatgpt.com/realtime/sd");
      expect(options?.redirect).toBe("error");
      const headers = new Headers(options?.headers);
      expect(headers.get("authorization")).toBe("Bearer " + grant.token);
      expect(headers.get("chatgpt-account-id")).toBe(grant.workspace);
      const payload = JSON.parse(String(options?.body));
      expect(payload.transport).toEqual({ type: "webrtc", sdp });
      expect(payload.session).toMatchObject({
        model: "sd-fast",
        type: "skydive",
        computer: { platform: "macos", drawing: { supported: ["canvas", "canvas.list"] } },
      });
      expect(options?.body).not.toContain(grant.token);
      return success();
    });
    const result = await negotiate(sdp, signal(), undefined, async () => grant, request);
    expect(result).toEqual({ answer: sdp, profile: grant.profile });
    expect(request).toHaveBeenCalledOnce();
  });
  it("samples the local calendar on each handshake without clock, locale or zone hints", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [date, expected] of [
        [new Date(2026, 11, 27, 0, 1), "2026-12-27, Sunday"],
        [new Date(2027, 0, 1, 23, 59), "2027-01-01, Friday"],
      ] as const) {
        vi.setSystemTime(date);
        await exchange(sdp, grant, signal(), async (_, init) => {
          const args = JSON.parse(String(init?.body)).session.tools[1].parameters.properties;
          const prompt = args.query.description;
          expect(prompt).toContain("Current date: " + expected + ".");
          expect(prompt).toMatch(/FIRST query preserve.*original date expression.*YYYY-MM-DD.*YYYY-MM.*vague/);
          expect(prompt).not.toMatch(/UTC|GMT|[+-]\d{2}:?\d{2}|\d{1,2}:\d{2}|\d{10,}|\w+\/\w+|locale|[a-z]{2}-[A-Z]{2}\b/);
          return success();
        });
      }
    } finally { vi.useRealTimers(); }
  });
  it("binds a snapshot to the SDP answer and rechecks the account before a token refresh", async () => {
    const { offer } = new NativeContext().open(async () => {}, vi.fn());
    const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.session).toMatchObject({ ...offer, model: "sd-fast" });
      expect(init?.body).not.toContain(grant.token);
      return Response.json({ transport: { type: "webrtc", sdp }, session: { id: "test-peer" } });
    });
    const result = await negotiate(sdp, signal(), grant.profile, async () => grant, request, offer);
    expect(result).toEqual({ answer: sdp, profile: grant.profile, sessionID: "test-peer" });
    await expect(exchange(sdp, grant, signal(), async () => success(), offer)).rejects.toThrow("connection");
    const mismatch = vi.fn(async () => new Response(null, { status: 401 }));
    await expect(negotiate(sdp, signal(), grant.profile, async (_, refresh) =>
      refresh ? { ...grant, profile: "other" } : grant, mismatch, offer)).rejects.toThrow("codexAccount");
    expect(mismatch).toHaveBeenCalledOnce();
  });
  it("registers recall on every Codex handshake without taking legacy context from a caller", async () => {
    const context = new NativeContext();
    const initial = context.open(async () => {}, vi.fn());
    initial.created({ id: "a", history: initial.offer.history, state_revision: 0 }, "a");
    const resumed = context.open(async () => {}, vi.fn());
    expect(resumed.offer.history.resume).toBe(true);
    const legacy = vi.fn(() => "legacy preference");
    for (const offer of [undefined, initial.offer, resumed.offer]) {
      if (offer) Object.assign(offer, { readMemory: legacy, realtimeMemory: false,
        replyPicture: { width: 1520, height: 950, cardWidth: 177, cardHeight: 44 } });
      await exchange(sdp, grant, signal(), async (_, init) => {
        const { session } = JSON.parse(String(init?.body));
        expect(session.tools.map((tool: { name: string }) => tool.name)).toEqual(["open_app", "recall_memory", "open_app_and_recall_memory"]);
        const args = session.tools[1].parameters;
        const { query, progress, progressAnchor } = args.properties;
        expect(session.tools[2].parameters).toEqual({ type: "object", required: ["name", "query"],
          properties: { name: session.tools[0].parameters.properties.name, query, progress, progressAnchor } });
        expect(session.tools[2].description).toContain("If history determines the app, call recall_memory first.");
        expect(args.required).toEqual(["query"]);
        expect(Object.keys(args.properties).sort()).toEqual(["mode", "progress", "progressAnchor", "query"]);
        expect(args.properties.progressAnchor.description).toContain('"x,y"');
        if (offer) expect(args.properties.progressAnchor.description).toContain("1520 by 950, origin top left). Reserve 177 by 44 pixels.");
        expect(session).not.toHaveProperty("replyPicture");
        for (const field of Object.values(args.properties))
          expect(field).toEqual({ type: "string", description: expect.any(String) });
        expect(session).not.toHaveProperty("context");
        expect(session).not.toHaveProperty("realtimeMemory");
        expect(session.history).toEqual(offer?.history);
        expect(session.state_snapshot).toEqual(offer?.state_snapshot);
        return Response.json({ transport: { type: "webrtc", sdp }, session: { id: "peer" } });
      }, offer);
    }
    expect(legacy).not.toHaveBeenCalled();
    context.close();
  });
  it("renews once only on unauthorized and stops on account changes", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(success());
    const read = vi.fn(async (_signal: AbortSignal, _refresh?: boolean) => grant);
    await negotiate(sdp, signal(), grant.profile, read, request);
    expect(read.mock.calls.map((x) => x[1])).toEqual([false, true]);
    await expect(negotiate(sdp, signal(), "other-profile", read, request)).rejects.toThrow("codexAccount");
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    [403, "codexPlan"],
    [402, "limit"],
    [429, "limit"],
    [503, "connection"],
  ] as const)("returns an actionable error for %s without replay or provider text", async (status, code) => {
    const request = vi.fn(async () => Response.json({ error: { message: "private detail" } }, { status }));
    await expect(negotiate(sdp, signal(), undefined, async () => grant, request)).rejects.toThrow(code);
    expect(request).toHaveBeenCalledOnce();
  });
  it("distinguishes concurrency from exhausted usage", async () => {
    await expect(
      exchange(sdp, grant, signal(), async () =>
        Response.json({ error: { code: "session_limit" } }, { status: 429 }),
      ),
    ).rejects.toThrow("busy");
  });
  it("does not send partial SDP or reflect an invalid response", async () => {
    const request = vi.fn(async () =>
      Response.json({ transport: { type: "webrtc", sdp: sdp + grant.token } }),
    );
    await expect(exchange("v=0", grant, signal(), request)).rejects.toThrow("connection");
    expect(request).not.toHaveBeenCalled();
    await expect(exchange(sdp, grant, signal(), request)).rejects.toThrow("connection");
  });
});

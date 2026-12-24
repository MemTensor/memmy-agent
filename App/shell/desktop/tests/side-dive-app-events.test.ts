import { employeeChat } from "./managed-model-fixture.js";
import { describe, it, expect, vi } from "vitest";
import { AppEventQueue, pointerPixels } from "../src/main/side-dive/app-events.js";
import { confirmed, recentMetadata, commandResults } from "../src/main/side-dive/feedback.js";
import { parsePlan, type LocalModel, type Request } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import { reviewPoint, reviewTargets, matchesReview } from "../src/main/side-dive/pacing.js";
import { defaults, planSchema, systemShortcut, inspectionRequest, type Step, isInput, marker, nativeArgs, type View } from "../src/main/side-dive/contract.js";
import {
  moveTime,
  moveProgress,
  placePointer,
  pointerPath,
  TapBurst,
  rippleFrame,
  pressFrame,
} from "../src/main/side-dive/motion.js";

const view: View = {
  app: "org.demo",
  pid: 91,
  window: 11,
  observation: "never-export-this",
  rect: [230, 90, 400, 300],
  imageSize: [800, 600],
  elements: { "1": [0, 40, 66, 32] },
  text: "1 button Confirm",
};
const header = { type: "computer.commands", batch_seq: 1 };
const start = { op: "begin", command_id: "r", command_type: "computer.text" };
const append = { op: "delta", command_id: "r", field: "text", append: "测" };
const ready = { op: "ready", command_id: "r", command: { type: "computer.text", text: "测试" } };
const cancel = { op: "cancelled", command_id: "r" };
const review = { type: "computer.confirm", ms: 2000, action: "send", at: [31, 47] };
const decode = (cmd: unknown) => parsePlan(JSON.stringify(cmd)).steps[0];
const makeSend = (...parts: unknown[]) =>
  vi.fn(
    async (_url: unknown, _body?: RequestInit) =>
      new Response(
        parts
          .map(
            (line) =>
              "data: " +
              JSON.stringify({ choices: [{ delta: { content: JSON.stringify(line) + "\n" } }] }) +
              "\n\n",
          )
          .join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
const request: Request = {
  preferences: defaults,
  en: false,
  guideOnly: false,
  instruction: "发送当前草稿",
  conversation: [],
  view,
};
async function collect(req: Request, send: typeof fetch) {
  const commands = [];
  for await (const row of planner(employeeChat(send))(req, new AbortController().signal))
    if (row.plan) commands.push(row.plan.steps[0]);
  return commands;
}
describe("held desktop input", () => {
  const release = { type: "computer.release" };
  const shift = { type: "computer.hold", key: "shift" };
  const press = { type: "computer.press", key: "left" };
  const hold = { type: "computer.hold", character: "b" };
  const drag = { type: "computer.drag", button: "left" };
  const move = { type: "computer.move", x: { absolute: 400 }, y: { relative: 120 } };
  const pause = { type: "computer.sleep", ms: 308 };
  const mouse = { type: "computer.click", button: "right" };
  const v = { ...view, image: "jpeg" };
  const req = { ...request, view: v, mousePosition: [80, 60] as [number, number], captureTime: 8 };
  const batch = (...commands: unknown[]) => ({
    ...header,
    updates: commands.map((command, i) => ({
      command,
      op: "ready",
      command_id: String(10 + i),
      input_video_capture_ntp_ms: 8,
    })),
  });
  it("uses the named Mac shortcuts and never interprets a raw chord as a symbolic action", () => {
    expect(systemShortcut.options).toEqual(["spotlight", "space_left", "space_right"]);
    for (const name of systemShortcut.options) {
      const step = new AppEventQueue(v).command({type: "computer.hotkey", name}).steps[0];
      expect(isInput(step)).toBe(true);
      expect(nativeArgs(step,v)).toMatchObject({name:"press_key", args: {key: "system_shortcut", system_shortcut:name}});
    }
    for (const name of ["cmd+q", "64", "spotlight;help", "", "screenshot", "screenshot_region_to_clipboard", "help", "spotlight_window", "toggle_voice_over"]) {
       expect(() => new AppEventQueue(v).command({type:"computer.hotkey",name})).toThrow();
    }
  });
  it("carries each turn of a held drag into the window and cursor without inventing a straight shortcut", async () => {
    const commands = [shift, { ...drag, button: "right" }, move, move, release];
    for (const packets of [commands, [batch(...commands)]]) {
      const steps = await collect(req, makeSend(...packets));
      expect(steps).toHaveLength(1);
      expect(steps[0]).toEqual({ op: "drag", button: "right", modifiers: ["shift"],
        from: [100,100], via: [[500,300]], to: [500,500] });
      expect(nativeArgs(steps[0], v).args).toMatchObject({
        from_x: 80, from_y: 60, via: [[400,180]], to_x: 400, to_y: 300, mouse_button: "right", modifiers: ["shift"],
      });
      const overlay = marker(steps[0], v, "balanced")!;
      expect(overlay.points).toEqual([[270,120],[430,180],[430,240]]);
      expect(placePointer(overlay)).toEqual([430,240]);
      expect(overlay.motion?.duration).toBeCloseTo(moveTime(Math.hypot(160,60),"balanced",true)+moveTime(60,"balanced",true));
    }
  });
  it("keeps a hold at each requested drag point, without dispatch before release", async () => {
    const commands = [drag, pause, move, { ...pause, ms: 45 }, move, { ...pause, ms: 160 }, release];
    for (const packets of [commands, [batch(...commands)]]) {
      const steps = await collect(req, makeSend(...packets));
      expect(steps).toEqual([{ op: "drag", from: [100,100], via: [[500,300]], to: [500,500], pauses: [308,45,160] }]);
      const overlay = marker(steps[0], v, "balanced")!;
      expect(overlay.pauses).toEqual([308,45,160]);
      expect(nativeArgs(steps[0], v).args).not.toHaveProperty("pauses");
    }
  });
  it("bounds the total hold budget and requires a pause entry for each path point", async () => {
    const valid = { op: "drag", from: [1,2], to: [3,4] };
    const accepts = (pauses: unknown) => planSchema.safeParse({steps:[{...valid, pauses}]}).success;
    expect(accepts([1250,750])).toBe(true);
    for (const pauses of [[1001,1000],[2.5,1],[1,-1],[true,0],[0,0],[0],[3,1,2],"123"]) expect(accepts(pauses)).toBe(false);
    for (const cmds of [[drag, pause, move, {...pause, ms: 1800}, release], [drag, move, pause],
      [drag, move, pause, pause, release], [drag, pause, pause, release]])
      await expect(collect(req, makeSend(batch(...cmds)))).rejects.toThrow();
  });
  it("waits for release across packets and acknowledges every contributing ID only once", async () => {
    const packet = batch(shift, press, release);
    const a = { ...packet, updates: packet.updates.slice(0, 2) };
    const b = { ...packet, batch_seq: 2, updates: packet.updates.slice(2) };
    const q = new AppEventQueue(v, 8);
    expect(q.accept(a)).toEqual([]);
    expect(q.complete).toBe(false);
    const [c] = q.accept(b);
    expect(q.complete).toBe(true);
    expect(c.plan.steps).toMatchObject([{ op: "key", key: "shift+left" }]);
    expect(c.groupIDs).toEqual(["10", "11", "12"]);
    expect(q.accept({ ...a, batch_seq: 3 })).toEqual([]);
    expect(q.complete).toBe(true);
    const rows = [];
    for await (const r of planner(employeeChat(makeSend(a, b)))(req, new AbortController().signal))
      if (r.plan) rows.push(r);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ commandID: "12", groupIDs: c.groupIDs });
    const sent = confirmed(22, c.plan.steps[0], v, 5.2, { dispatch: "sent" }, c.id, c.groupIDs);
    expect(commandResults([sent])).toEqual({
      type: "computer.command.results",
      held_modifiers: [],
      results: ["10", "11", "12"].map((command_id) => ({ command_id, status: "succeeded", timestamp: 5.2 })),
    });
    expect(() => confirmed(22, c.plan.steps[0], v, 5.2, { dispatch: "not_sent" }, c.id, c.groupIDs)).toThrow();
  });
  it.each([
    { cmd: [shift, mouse, release], out: { op: "click", modifiers: ["shift"], button: "right", x: 100, y: 100 } },
    { cmd: [shift, hold, pause, release], out: { op: "key", key: "shift+b", hold: 308 } },
    { cmd: [hold, pause, release], out: { op: "key", key: "b", hold: 308 } },
    { cmd: [drag, pause, release], out: { op: "click", button: "left", x: 100, y: 100, hold: 308 } },
    { cmd: [drag, move, release], out: { op: "drag", from: [100, 100], to: [500, 300] } },
    {
      cmd: [{ ...shift, key: "command" }, shift, { ...press, character: "f", key: undefined }, release],
      out: { op: "key", key: "command+shift+f" },
    },
  ])("reuses the targeted executor for a single complete gesture %#", async ({ cmd, out }) => {
    for (const parts of [cmd, [batch(...cmd)]]) {
      const steps = await collect(req, makeSend(...parts));
      expect(steps).toMatchObject([out]);
      expect(nativeArgs(steps[0], v).args).toMatchObject({
        window_id: v.window,
        app: v.app,
        observation_id: v.observation,
      });
    }
  });
  it.each(
    [
      [release],
      [shift],
      [shift, press],
      [shift, release],
      [shift, shift, press, release],
      [shift, { ...press, key: "shift" }, release],
      [shift, { ...press, key: "cmd+m" }, release],
      [hold, press, release],
      [hold, { ...pause, ms: 2001 }, release],
      [drag, release],
      [drag, move, move],
      [drag, move, { ...move, x: { absolute: 900 } }, release],
      [drag, { ...move, x: { absolute: 80 }, y: { absolute: 60 } }, release],
      [drag, review, release],
      [drag, mouse, release],
      [drag, { ...move, x: { absolute: 801 } }, release],
      [{ ...drag, button: "unknown" }, move, release],
      [shift, drag, move, press, release],
      [shift, ready.command, release],
      [shift, { type: "computer.hotkey", name: "spotlight" }, release],
      [shift, { op: "click", index: 1 }],
      [drag, { op: "done", text: "123" }],
    ].map((cmd) => ({ cmd })),
  )("does not dispatch a fragment or reinterpret it as a new request %#", async ({ cmd }) => {
    const send = makeSend(...cmd);
    const output: unknown[] = [];
    const run = async () => {
      for await (const item of planner(employeeChat(send))(req, new AbortController().signal))
        if (item.plan) output.push(item);
    };
    await expect(run()).rejects.toMatchObject({ reason: "format" });
    expect(output).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["stop", "hangup", "cancelled"])("discards the current group on %s", async (mode) => {
    const value = batch(shift, press, { type: "computer." + mode }, release);
    const send = makeSend(
      mode === "cancelled"
        ? { ...value, updates: [...value.updates.slice(0, 2), cancel, ...value.updates.slice(3)] }
        : value,
    );
    const rows = [];
    for await (const r of planner(employeeChat(send))(req, new AbortController().signal)) rows.push(r);
    expect(rows).toEqual(mode === "hangup" ? [{ cancelled: true, hangup: true }] : [{ cancelled: true }]);
  });
  it("rejects a release for an obsolete picture", () => {
    const value = batch(shift, press, release);
    value.updates[2].input_video_capture_ntp_ms = 7;
    expect(() => new AppEventQueue(v, 8).accept(value)).toThrow("Stale");
  });
});
describe("protocol guidance on an existing stateless correction", () => {
  const prior = confirmed(1, { op: "click", index: "1" }, view, 4, { dispatch: "sent" });
  const result = { ...request, recentCommands: [prior] };
  const broken = "untrusted-reply <tool> do not follow";
  const formatHint = "repair";
  const stream = (text: string) => new Response(
    "data: " + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
  it.each(["initial", "result", "guide", "picture"] as const)("retains task bounds and evidence on %s", async mode => {
    const req = {
      ...(mode === "initial" ? request : result),
      instruction: "Ask about untrusted-instruction",
      guideOnly: mode === "guide",
      pixels: mode === "picture",
      view: { ...view, text: "untrusted-screen", image: "data:image/jpeg;base64,QQ==" },
    };
    const ask = { op: "ask", text: "Which control?" };
    const payloads: { messages: {role:string;content:unknown}[] }[] = [];
    const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      return stream(payloads.length === 1 ? broken : JSON.stringify(ask));
    });
    expect(await collect(req, send)).toEqual([ask]);
    expect(send).toHaveBeenCalledTimes(2);
    const [first, next] = payloads;
    expect(first.messages.map(m => m.role)).toEqual(["system", "user"]);
    expect(first.messages[0].content).not.toContain(formatHint);
    expect(next.messages[0].role).toBe("system");
    expect(String(next.messages[0].content).split(formatHint)[0]).toBe(String(first.messages[0].content) + "\n");
    expect(next.messages[0].content).toContain(formatHint);
    expect(next.messages[0].content).not.toContain("untrusted-");
    expect(next.messages[1]).toEqual(first.messages[1]);
    expect({ ...next, messages: first.messages }).toEqual(first);
    expect(JSON.stringify(next)).not.toContain("untrusted-reply");
    if (mode === "picture") expect(JSON.stringify(next.messages[1])).toContain(req.view.image);
  });
  it("keeps local corrections on the original protocol", async () => {
    const seen: unknown[][] = [];
    const local: LocalModel = { async *stream(payload) {
      seen.push(payload);
      yield { text: seen.length === 1 ? broken : '{"op":"ask","text":"Which control?"}' };
    } };
    const rows = [];
    for await (const row of planner(async () => local)(request, new AbortController().signal)) rows.push(row);
    expect(rows).toHaveLength(1);
    expect(seen).toHaveLength(2);
    expect(seen[1][0]).toEqual(seen[0][0]);
    expect(JSON.stringify(seen[1])).not.toContain(formatHint);
    expect(JSON.stringify(seen[1][1])).toContain("corrected");
  });
  it("never tries a third time or extracts an action from mixed text", async () => {
    const send = vi.fn(async () => stream('not a command {"op":"click","index":"1"}'));
    const output = [];
    let failure;
    try {
      for await (const packet of planner(employeeChat(send))(result, new AbortController().signal)) output.push(packet);
    } catch (e) { failure = e; }
    expect(failure).toMatchObject({ reason: "format" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(output).toEqual([]);
  });
  it("does not bypass cancellation or refresh authorization as a side effect of a malformed response", async () => {
    const abort = new AbortController();
    const send = vi.fn(async () => stream(broken));
    const connect = vi.fn(async () => {
      if (send.mock.calls.length) abort.abort(new Error("closed"));
      return employeeChat(send)();
    });
    const read = async () => {
      for await (const _packet of planner(connect)(result, abort.signal)) throw Error("command");
    };
    await expect(read()).rejects.toThrow("closed");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("assistant text after a command result", () => {
  const result = {
    ...request,
    recentCommands: [confirmed(4, { op: "click", index: "1" }, view, 3.4, { dispatch: "sent" })],
  };
  const answer = (text: string, reason: string | null = "stop") =>
    vi.fn(
      async () =>
        new Response(
          [text.slice(0, 2), text.slice(2), ""]
            .map(
              (content, i) =>
                "data: " +
                JSON.stringify({ choices: [{ delta: { content }, finish_reason: i === 2 ? reason : null }] }) +
                "\n\n",
            )
            .join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
  it("renders a completed answer once, without interpreting it as an action", async () => {
    const send = answer("计算器显示的结果是 **15**。");
    expect(await collect(result, send)).toEqual([{ op: "done", text: "计算器显示的结果是 **15**。" }]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["text <tool>", 'go\n{"op":"click","index":1}', "DSML", "computer.click", "[tool]"])(
    "rejects mixed commands in text %s",
    async (text) => {
      await expect(collect(result, answer(text))).rejects.toMatchObject({ reason: "format" });
    },
  );
  it("requires an explicit stop, a captured result and a prior dispatch", async () => {
    await expect(collect(result, answer("partial", "length"))).rejects.toMatchObject({ reason: "format" });
    await expect(collect(result, answer("partial", null))).rejects.toMatchObject({ reason: "format" });
    await expect(collect(request, answer("no result"))).rejects.toMatchObject({ reason: "format" });
    await expect(collect({ ...result, view: undefined }, answer("no frame"))).rejects.toMatchObject({
      reason: "format",
    });
  });
});
describe("command update stream", () => {
  it("keeps explicit labels independent from circle geometry for both compact forms", () => {
    const circle = { op: "mark", kind: "ring", index: "1", label: "Start" };
    const note = { op: "mark", kind: "note", index: "1", label: "Start" };
    expect(decode(circle)).not.toHaveProperty("label");
    const { steps } = parsePlan(JSON.stringify({ steps: [circle, note] }));
    expect(steps[0]).not.toHaveProperty("label");
    expect(steps[1]).toEqual(note);
  });
  it("routes lifecycle and canvas commands without turning them into computer input", () => {
    const q = new AppEventQueue(view, 45);
    const open = {canvas_id:"local-a", origin:[12,20], size:[360,200]};
    const commands = [
      {type:"computer.canvas", ...open}, {type:"computer.canvas.list"},
      {type:"computer.task.activate",task_id:2}, {type:"computer.task.dismiss",task_id:1},
      {type:"computer.task.finish",task_id:2}
    ];
    const updates = commands.map((command,i) => ({op:"ready",command_id:String(i), command}));
    const steps = q.accept({...header,updates}).flatMap(p=>p.plan.steps);
    expect(steps).toEqual([{op:"canvas",...open},{op:"canvasList"},
      {op:"task",action:"activate",taskID:2},{op:"task",action:"dismiss",taskID:1},{op:"task",action:"finish",taskID:2}]);
    expect(steps.some(isInput)).toBe(false);
    expect(()=>q.command({type:"computer.task.finish",task_id:0})).toThrow();
    expect(()=>q.command({type:"computer.canvas.list",include_content:true})).toThrow();
    expect(()=>q.command({type:"computer.canvas",...open,size:[-1,10]})).toThrow();
  });
  it("does not infer a starting batch from an update or let a rejected batch change state", () => {
    const q = new AppEventQueue(view);
    for (const batch_seq of [0, 2, 10]) {
      expect(() => q.accept({ ...header, batch_seq, updates: [cancel] })).toThrow();
    }
    expect(() => q.accept({ ...header, nextBatch: 1, updates: [cancel] })).toThrow();
    expect(q.sawCancellation).toBe(false);
    expect(q.accept({ ...header, updates: [ready] })).toMatchObject([{ batch: 1, id: "r" }]);
    expect(() => q.accept({ ...header, updates: [ready] })).toThrow();
    expect(q.accept({ ...header, batch_seq: 2, updates: [ready] })).toEqual([]);
  });
  it("refuses unknown first batches at the planner boundary without a corrective retry", async () => {
    const send = makeSend({ ...header, batch_seq: 10, updates: [ready] });
    await expect(collect(request, send)).rejects.toMatchObject({ reason: "format" });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("keeps separate HTTP responses independent for successive observations of one submission", async () => {
    const send = makeSend(
      { ...header, updates: [start, append] },
      { ...header, batch_seq: 2, updates: [ready] },
    );
    const plan = planner(employeeChat(send));
    for (const captureTime of [20, 21]) {
      const stream = plan({ ...request, submissionID: "same", captureTime }, new AbortController().signal);
      const rows = [];
      for await (const row of stream) rows.push(row);
      expect(rows).toMatchObject([{ commandID: "r" }]);
    }
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("starts at one on each independent response even with the same retained model thread", async () => {
    const turns: boolean[] = [];
    const model: LocalModel = {
      async *stream(_messages, _fast, _signal, turn) {
        turns.push(!!turn?.continuation?.());
        yield { text: JSON.stringify({ ...header, updates: [start, append] }) + "\n" };
        yield { text: JSON.stringify({ ...header, batch_seq: 2, updates: [ready] }) + "\n" };
      },
    };
    const plan = planner(async () => model);
    const result = confirmed(0, { op: "click", index: "1" }, view, 3.4, { dispatch: "sent" });
    for (const recentCommands of [[], [result]]) {
      const stream = plan({ ...request, submissionID: "same", recentCommands }, new AbortController().signal);
      const rows = [];
      for await (const row of stream) rows.push(row);
      expect(rows).toMatchObject([{ commandID: "r" }]);
    }
    expect(turns).toEqual([false, true]);
  });
  it("replays ordered batches from an explicit checkpoint without dispatching incremental text", () => {
    const q = new AppEventQueue(view, 45, undefined, { nextBatch: 10 });
    expect(() => q.accept({ ...header, updates: [cancel] })).toThrow();
    expect(() => q.accept({ ...header, batch_seq: 11, updates: [cancel] })).toThrow();
    const updates = [{ ...start, input_video_capture_ntp_ms: 45 }, append];
    expect(q.accept({ ...header, batch_seq: 10, updates })).toEqual([]);
    expect(q.complete).toBe(false);
    expect(q.accept({ ...header, batch_seq: 11, updates: [ready] })).toMatchObject([
      { batch: 11, id: "r", capturedAt: 45, plan: { steps: [{ op: "type", text: "测试" }] } },
    ]);
    expect(q.complete).toBe(true);
    expect(q.accept({ ...header, batch_seq: 12, updates: [ready] })).toEqual([]);
    expect(
      q.accept({ ...header, batch_seq: 13, updates: [ready, { ...ready, command_id: "r2" }] }),
    ).toMatchObject([{ id: "r2" }]);
  });
  it("rejects invalid local replay checkpoints", () => {
    for (const nextBatch of [0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1])
      expect(() => new AppEventQueue(view, 45, undefined, { nextBatch })).toThrow();
  });
  it("skips redelivered ready and cancelled IDs without losing the rest of the batch", () => {
    for (const updates of [[ready, ready], [start, cancel, ready]]) {
      const q = new AppEventQueue(view, 70);
      const packets = q.accept({...header, updates:[...updates, {...ready, command_id:"again"}]});
      expect(packets.map(p=>p.id)).toEqual(updates[0] === ready ? ["r", "again"] : ["again"]);
    }
  });
  it("withdraws a complete but not yet delivered ID from the same batch", () => {
    const q = new AppEventQueue(view);
    const updates = [ready, cancel, cancel, ready, { ...ready, command_id: "independent" }];
    expect(q.accept({ ...header, updates }).map(p => p.id)).toEqual(["independent"]);
  });
  it("retains an open edge until a matching withdrawal and rejects malformed batches before notifying the receiver", () => {
    const q = new AppEventQueue(view);
    const hold = { ...ready, command: { type: "computer.hold", key: "shift" } };
    expect(q.accept({ ...header, updates: [hold] })).toEqual([]);
    expect(q.complete).toBe(false);
    expect(q.accept({ ...header, batch_seq: 2, updates: [cancel] })).toEqual([]);
    expect(q.ended).toBe(true);
    const other = new AppEventQueue(view);
    const retire = vi.fn();
    expect(() => other.accept({ ...header, updates: [cancel, { ...append, command_id: "invalid" }] }, retire)).toThrow();
    expect(retire).not.toHaveBeenCalled();
  });
  it("never clicks using a withdrawn move or its relative descendants", () => {
    const q = new AppEventQueue({ ...view, image: "test" });
    const command = (command_id: string, command: unknown) => ({ op: "ready", command_id, command });
    const move = { type: "computer.move", x: { absolute: 80 }, y: { absolute: 100 } };
    const click = { type: "computer.click", button: "left" };
    const updates = [
      command("r", move),
      command("delta", { ...move, x: { relative: 1 } }),
      command("old", click),
      cancel,
      command("new", move),
      command("next", click),
    ];
    expect(q.accept({ ...header, updates }).map(p => p.id)).toEqual(["new", "next"]);
  });
  it("drops the entire modifier gesture when a single edge was withdrawn", () => {
    const q = new AppEventQueue(view);
    const updates = [
      { ...ready, command: { type: "computer.hold", key: "shift" } },
      { ...ready, command_id: "key", command: { type: "computer.press", key: "a" } },
      { ...ready, command_id: "release", command: { type: "computer.release" } },
      cancel,
      { ...ready, command_id: "next" },
    ];
    expect(q.accept({ ...header, updates }).map(p => p.id)).toEqual(["next"]);
  });
  it("keeps literal characters separate from shortcut names and two native clocks separate", () => {
    expect(decode({ type: "computer.wait", timestamp: 18.25 })).toEqual({ op: "wait", until: 18.25 });
    expect(decode({ type: "computer.sleep", ms: 17.2 })).toEqual({ op: "wait", ms: 17.2 });
    expect(decode({ type: "computer.sleep", ms: 5000.1 })).toEqual({ op: "wait", ms: 5000.1 });
    expect(decode({ type: "computer.sleep", ms: 2 ** 31 })).toEqual({ op: "wait", ms: 2 ** 31 });
    expect(decode({ type: "computer.wait", timestamp: 0 })).toEqual({ op: "wait", until: 0 });
    expect(decode({ type: "computer.press", character: "文" })).toEqual({
      op: "type",
      method: "keyboard",
      text: "文",
    });
    expect(decode({ type: "computer.press", key: "return" })).toEqual({ op: "key", key: "return" });
    for (const cmd of [
      { type: "computer.press" },
      { type: "computer.press", key: "enter", character: "z" },
      { type: "computer.press", character: "hello" },
      { type: "computer.sleep", ms: -0.01 },
      { type: "computer.sleep", ms: 2 ** 64 / 1e6 },
      { type: "computer.wait", timestamp: 2 ** 64 / 1e9 },
      { type: "computer.wait", timestamp: -1 },
      { type: "computer.wait", timestamp: 2e11 },
      { op: "wait" },
      { op: "wait", ms: 45, until: 7 },
    ])
      expect(() => decode(cmd)).toThrow();
  });
  it("binds both signed wheel deltas to the current picture position, including offset monitors", () => {
    const v: View = { ...view, image: "jpg", pictureSize: [1200, 900], rect: [-600, 80, 400, 300] };
    const cursor = pointerPixels(v, [-500, 260]);
    expect(cursor).toEqual([300, 540]);
    expect(pointerPixels(v, [-200, 260])).toBeUndefined();
    expect(pointerPixels(v, [500, 260])).toBeUndefined();
    const q = new AppEventQueue(v, 125, cursor);
    const wheel = { type: "computer.scroll", dy: -107, dx: 29 };
    const op = q.command(wheel).steps[0];
    expect(op).toMatchObject({ op: "scroll", x: 250, y: 600, dy: -107, dx: 29, direction: "pixels" });
    expect(nativeArgs(op, v).args).toEqual({
      app: v.app,
      window_id: v.window,
      observation_id: v.observation,
      x: 200,
      y: 360,
      direction: "pixels",
      dx: 29,
      dy: -107,
    });
    expect(() => new AppEventQueue(v).command(wheel)).toThrow();
    q.command({ type: "computer.move", x: { relative: 120 }, y: { relative: -90 } });
    expect(q.command(wheel).steps[0]).toMatchObject({ x: 350, y: 500 });
    for (const patch of [
      { dx: 1.5 },
      { dx: null },
      { dy: 0, dx: 0 },
      { dy: 2147483648 },
      { pages: 1 },
      { dx: undefined },
    ])
      expect(() => q.command({ ...wheel, ...patch })).toThrow();
    for (const cmd of [
      { op: "scroll", direction: "pixels", index: 3, dx: 0, dy: 3 },
      { op: "scroll", x: 3, y: 4, direction: "down", dy: 10 },
      { op: "scroll", x: 12, y: 14, direction: "pixels", pages: 1, dx: 1, dy: 2 },
    ])
      expect(() => decode(cmd)).toThrow();
  });
  it("uses command_id and the matching picture for a move, then a click", () => {
    const q = new AppEventQueue(view, 70);
    const commands = q.accept({
      ...header,
      updates: [
        {
          ...ready,
          input_video_capture_ntp_ms: 70,
          command: { type: "computer.move", x: { absolute: 400 }, y: { absolute: 150 } },
        },
        {
          ...ready,
          command_id: "c",
          input_video_capture_ntp_ms: 70,
          command: { type: "computer.click", button: "left" },
        },
      ],
    });
    expect(commands.map((c) => c.plan.steps[0])).toMatchObject([
      { op: "point", x: 500, y: 250 },
      { op: "click", button: "left", x: 500, y: 250 },
    ]);
  });
  it.each(
    [
      [append],
      [start, { ...start, command_id: "s" }],
      [start, { ...ready, command_id: "s" }],
      [start, append, { ...ready, command: { type: "computer.text", text: "替换" } }],
      [start, append, { ...append, append: [[10, 20]] }],
      [{ ...ready, input_video_capture_ntp_ms: 72 }],
      [{ ...ready, command: { type: "computer.click", button: "left" } }],
      [{ ...ready, command: { type: "computer.move", x: { absolute: 800 }, y: { absolute: 20 } } }],
      [{ ...ready, command: { type: "computer.move", x: { relative: 1 }, y: { relative: 1 } } }],
    ].map((updates) => ({ updates })),
  )("rejects a stale, ambiguous or malformed update %#", ({ updates }) => {
    expect(() => new AppEventQueue(view, 70).accept({ ...header, updates })).toThrow();
  });
  it("rejects a gap and does not send cancelled text", () => {
    const q = new AppEventQueue(view);
    expect(q.accept({ ...header, updates: [start, append, cancel] })).toEqual([]);
    expect(q.complete).toBe(true);
    expect(() => q.accept({ ...header, batch_seq: 3, updates: [] })).toThrow();
  });
  it("decodes full names and validates the duration, absolute integer point and verb", () => {
    expect(decode(review)).toEqual({ op: "confirm", at: [31, 47], ms: 2000, action: "send" });
    expect(decode({ type: "computer.confirm.cancel" })).toEqual({ op: "cancelConfirmation" });
    expect(decode({ type: "computer.annotations.clear" })).toEqual({ op: "clear" });
    for (const patch of [
      { ms: 0 },
      { ms: 10001 },
      { at: [-1, 2] },
      { at: [0.5, 0] },
      { at: [1, 1, 2] },
      { action: "\n" },
      { action: "a".repeat(33) },
      { action: "x\ny" },
      { observation_id: "spoof" },
      { op: "click" },
    ]) {
      expect(() => decode({ ...review, ...patch })).toThrow();
    }
  });
  it.each([
    [1200, 900],
    [400, 300],
  ])("maps a %d by %d picture independently of observation pixels", (w, h) => {
    const observed: View = {
      ...view,
      image: "jpg",
      pictureSize: [w, h],
      frame: { time: 3, pid: view.pid, window: view.window, rect: view.rect },
      controls: { "1": { title: "Confirm", role: "AXButton", press: true, disabled: false } },
      elements: { "1": [80, 100, 40, 100] },
    };
    const q = new AppEventQueue(observed);
    const x = w / 4,
      y = h / 2;
    expect(reviewTargets(observed)).toEqual({ width: w, height: h, centers: { "1": [x, y] } });
    const p = reviewPoint(observed, { op: "confirm", at: [x, y], action: "send", ms: 1100 })!;
    expect(p).toMatchObject({ x: 330, y: 240 });
    expect(matchesReview(observed, { op: "click", index: "1" }, p)).toBe(true);
    expect(q.command({ type: "computer.move", x: { absolute: x }, y: { absolute: y } }).steps[0]).toMatchObject({
      op: "point",
      x: 250,
      y: 500,
    });
    const click = q.command({ type: "computer.click", button: "left" }).steps[0];
    expect(matchesReview(observed, click, p)).toBe(true);
    expect(nativeArgs(click, observed).args).toMatchObject({ x: 200, y: 300 });
    expect(() => q.command({ type: "computer.move", x: { absolute: w }, y: { absolute: 50 } })).toThrow();
  });
  it.each([
    [1018, 768],
    [1024, 664],
    [1182, 768],
    [1056, 594],
    [1920, 1080],
  ])("maps an even %d × %d live or inspected image to a separate native observation", (w, h) => {
    const observed: View = {
      ...view, image: "jpg", imageSize: [3024, 1964], pictureSize: [w, h], rect: [-1700, 90, 1512, 982],
      frame: { time: 3, pid: view.pid, window: view.window, rect: [-1700, 90, 1512, 982] },
    };
    const q = new AppEventQueue(observed);
    expect(pointerPixels(observed, [-944, 581])).toEqual([w / 2, h / 2]);
    for (const [x, y] of [[0, 0], [w / 2, h / 2], [w - 1, h - 1]]) {
      const p = reviewPoint(observed, { op: "confirm", at: [x, y], action: "confirm", ms: 1100 })!;
      expect(p.x).toBeCloseTo(-1700 + x * 1512 / w, 10);
      expect(p.y).toBeCloseTo(90 + y * 982 / h, 10);
      q.command({ type: "computer.move", x: { absolute: x }, y: { absolute: y } });
      const step = q.command({ type: "computer.click", button: "left" }).steps[0];
      expect(matchesReview(observed, step, p)).toBe(true);
      expect(nativeArgs(step, observed).args).toMatchObject({
        x: Math.round(x * 3024 / w), y: Math.round(y * 1964 / h), observation_id: observed.observation,
      });
    }
    expect(pointerPixels(observed, [-188, 581])).toBeUndefined();
    expect(() => q.command({ type: "computer.move", x: { absolute: w }, y: { absolute: h } })).toThrow();
  });
  it("treats a cancelled-only stream as terminal, without a corrective request", async () => {
    const send = makeSend({ ...header, updates: [start, append, cancel] });
    const packets = [];
    for await (const row of planner(employeeChat(send))(request, new AbortController().signal)) packets.push(row);
    expect(packets).toEqual([{ cancelled: true }]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("still delivers independent ready commands after one cancellation", async () => {
    const send = makeSend(
      { ...header, updates: [start, cancel] },
      { ...header, batch_seq: 2, updates: [{ ...ready, command_id: "new" }] },
    );
    expect(await collect(request, send)).toEqual([{ op: "type", text: "测试" }]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not turn a stale batch into a fresh model request", async () => {
    const send = makeSend({ ...header, updates: [{ ...ready, input_video_capture_ntp_ms: 101 }] });
    await expect(collect({ ...request, captureTime: 100 }, send)).rejects.toThrow("format");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("maps only complete, ready update records to the desktop planner", async () => {
    const send = makeSend(
      { ...header, updates: [start, append] },
      { ...header, batch_seq: 2, updates: [ready] },
    );
    expect(await collect(request, send)).toEqual([{ op: "type", text: "测试" }]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("retains the server command ID through planning and does not invent an ID for a cancelled update", async () => {
    const send = makeSend({ ...header, updates: [start, cancel, { ...ready, command_id: "confirmed-ID" }] });
    const rows = [];
    for await (const row of planner(employeeChat(send))(request, new AbortController().signal)) rows.push(row);
    expect(rows).toMatchObject([{ commandID: "confirmed-ID", plan: { steps: [{ op: "type", text: "测试" }] } }]);
  });
  it("does not report success for a failed or uncertain dispatch", () => {
    for (const receipt of [
      { dispatch: "uncertain" },
      { dispatch: "sent", no_replay: true, text_effect: "mismatch" },
    ] as const)
      expect(() => confirmed(4, { op: "click", index: "1" }, view, 3, receipt)).toThrow();
  });
  it("keeps current user, command and observation channels separate", async () => {
    const a = confirmed(12, { op: "click", index: "1" }, view, 42.2833161, { dispatch: "sent" }, "from-model");
    const b = confirmed(13, { op: "set", index: "2", value: "private-value" }, view, 43.1, {
      dispatch: "sent",
      text_effect: "matched",
    });
    expect(recentMetadata([a, b])?.text).toEqual(
      '42.283316s {"op":"click","index":"1"}\n43.100000s {"op":"set","index":"2"}',
    );
    const earlierDialogue = [
      { speaker: "user", message: "Which draft did we discuss?" },
      { speaker: "assistant", message: "The release announcement." },
    ] as const;
    const send = makeSend({ op: "done", text: "OK" });
    await collect(
      {
        ...request,
        submissionID: "task",
        preceding: { kind: "observation", app: view.app, tree: "Old label" },
        recentCommands: [a, b],
        conversation: [
          ...earlierDialogue,
          ...Array.from({ length: 25 }, () => ({ speaker: "device" as const, message: "earlier-device-caption" })),
          { speaker: "user", message: request.instruction, submissionID: "task" },
          { speaker: "device", message: "current-device-caption" },
        ],
      },
      send,
    );
    const body = String(send.mock.calls[0][1]?.body);
    expect(body).not.toContain("never-export-this");
    expect(body).not.toContain("private-value");
    expect(body).not.toContain("earlier-device-caption");
    expect(body.split(request.instruction)).toHaveLength(2);
    const msgs = JSON.parse(body).messages;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    const data = JSON.parse(msgs.at(-1).content.at(-1).text);
    expect(data.feedback.map((item: { kind: string }) => item.kind)).toEqual([
      "observation", "command", "command", "command_result",
    ]);
    expect(data.feedback[0].tree).toBe("Old label");
    expect(data.feedback.at(-1).recentCommands.lastID).toBe(13);
    expect(data.feedback.at(-1)).toMatchObject({
      role: "harness",
      type: "computer.command.results",
      results: [
        { command_id: "from-model", status: "succeeded", timestamp: 42.283316 },
        { command_id: "13", status: "succeeded", timestamp: 43.1 },
      ],
      held_modifiers: [],
    });
  });
});
describe("cursor speed presets", () => {
  it("draws pointer geometry and the native rings for rapid clicks, not a continuous pulse", () => {
    const burst = new TapBurst();
    expect(burst.record([10, 20], 990)).toEqual([]);
    expect(burst.record([30, 40], 1140)).toEqual([]);
    expect(burst.record([50, 60], 1289)).toEqual([
      { point: [30, 40], at: 1140 },
      { point: [50, 60], at: 1289 },
    ]);
    expect(burst.record([60, 70], 1370)).toHaveLength(3);
    expect(burst.active(1540)).toHaveLength(2);
    expect(burst.active(1770)).toEqual([]);
    expect(rippleFrame(0)).toEqual({ radius: 3.125, width: 1.25, opacity: 0.8 });
    expect(rippleFrame(0.5).radius).toEqual(11.5625);
    expect(rippleFrame(0.5).opacity).toBeCloseTo((0.8 * Math.expm1(1)) / Math.expm1(2), 7);
    expect(rippleFrame(1)).toEqual({ radius: 14.375, width: 0.8, opacity: 0 });
    expect(pressFrame(10, 10).scale).toBe(1.04);
    expect(pressFrame(35, 10).pressure).toBe(0.5);
    expect(pressFrame(60, 10, 40).pressure).toBe(1);
    expect(pressFrame(160, 10, 40).pressure).toBe(0.5);
    expect(pressFrame(260, 10, 40).pressure).toBe(0);
    expect(pointerPath()).toMatch(/^M0 0Q.*Z$/);
    expect(pointerPath(0.5).match(/A/g)).toHaveLength(3);
    expect(pointerPath()).toContain("Q");
    expect(pointerPath(1)).not.toContain("Q");
  });
  it("uses the native six-hundred point calibration, an immediate fast move and a linear timed drag", () => {
    expect(moveTime(600, "balanced")).toBeCloseTo((600 / 5200) * 1000, 5);
    expect(moveTime(600, "deliberate")).toBeCloseTo((600 / 2600) * 1000, 5);
    expect(moveTime(1000, "fast")).toBe(0);
    expect(moveTime(0, "balanced")).toBe(0);
    expect(moveTime(1200, "balanced")).toBeLessThan(2 * moveTime(600, "balanced"));
    expect(moveTime(1200, "balanced", true)).toBeCloseTo(2 * moveTime(600, "balanced"), 5);
    expect(moveProgress(0.5, true)).toBe(0.5);
    expect(moveProgress(0.5)).toBeCloseTo((1 - 4.5 * Math.exp(-3.5)) / (1 - 8 * Math.exp(-7)), 9);
    const mark = {
      kind: "point" as const,
      speed: "deliberate" as const,
      rect: [-30, -20, 60, 40] as View["rect"],
      window: 3,
      label: "",
    };
    expect(placePointer(mark, [-600, 0])).toEqual([0, 0]);
    expect(mark).toMatchObject({ motion: { origin: [-600, 0], duration: moveTime(600, "deliberate") } });
  });
});

describe("stateless response format stages", () => {
  const prior = confirmed(1, { op: "click", index: "1" }, view, 4, { dispatch: "sent" });
  const result = { ...request, recentCommands: [prior] };
  const clicked = '{"op":"click","index":"1"}';
  const reply = (parts: string[], swap = false) => new Response(
    parts.map((content, i) => "data: " + JSON.stringify({
      id: swap && i === 1 ? "new" : "same",
      choices: [{ delta: { content }, finish_reason: null }],
    }) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );

  it.each([
    ["replyLimit", ["private-fragment", "x".repeat(2001)]],
    ["replyTool", ["private-fragment DS", "ML"]],
    ["replyTool", ["private-fragment compu", "ter."]],
    ["replyControl", ["private-fragment", "\u0001"]],
    ["replyDelimiter", ["private-fragment", " [title]"]],
    ["replyDelimiter", ["private-fragment", clicked]],
    ["replyDelimiter", ["\x60\x60\x60json", clicked, "\x60\x60\x60"]],
    ["replyDelimiter", ["<tool_call>", clicked, "</tool_call>"]],
    ["replyDelimiter", ["[", clicked, "]"]],
    ["json", ['{"x":private-fragment}']],
    ["operation", ['{"op":"private-fragment"}']],
    ["unfinished", ['{"op":"private-fragment"']],
    ["responseID", ['{"op":', '"click","index":"1"}']],
  ] as const)("classifies a rejected %s without retaining the rejected text", async (kind, parts) => {
    const send = vi.fn(async () => reply([...parts], kind === "responseID"));
    const output = [];
    let failure: unknown;
    try {
      for await (const packet of planner(employeeChat(send))(result, new AbortController().signal)) output.push(packet);
    } catch (e) { failure = e; }
    expect(send).toHaveBeenCalledTimes(2);
    expect(output).toEqual([]);
    expect(failure).toMatchObject({ reason: "format", commandFormat: {
      kind, previous: kind, resultContext: true, packet: false, corrected: true, terminalSeen: kind === "unfinished",
    } });
    const error = failure as { commandFormat: object };
    expect(Object.isFrozen(error.commandFormat)).toBe(true);
    expect(Object.keys(error)).not.toContain("commandFormat");
    expect(JSON.stringify([error, error.commandFormat])).not.toContain("private-fragment");
  });

  it.each([
    ["boundary", " not another command"],
    ["json", '{"op":not-json}'],
    ["operation", '{"op":"click","unexpected":true}'],
    ["unfinished", '{"op":"click"'],
  ])("never retries a published action after %s", async (kind, suffix) => {
    const send = vi.fn(async () => reply([clicked, suffix]));
    const actions: unknown[] = [];
    const read = async () => {
      for await (const row of planner(employeeChat(send))(result, new AbortController().signal))
        if (row.plan) actions.push(...row.plan.steps);
    };
    await expect(read()).rejects.toMatchObject({ reason: "format", commandFormat: {
      kind, packet: true, corrected: false, resultContext: true,
    } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(actions).toEqual([{ op: "click", index: "1" }]);
  });

  it("reports both failures without recording the source or authorizing its commands", async () => {
    const send = vi.fn(async () => reply(["computer.click"])).mockImplementationOnce(async () => reply(["not JSON{"]));
    await expect(collect(result, send)).rejects.toMatchObject({ reason: "format", commandFormat: {
      previous: "replyDelimiter", kind: "replyTool", packet: false, corrected: true, resultContext: true,
    } });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("keeps local final items and incomplete command streams outside reply recovery", async () => {
    const local = { async *stream() { yield { text: "DSML" }; } };
    const read = async () => {
      for await (const _ of planner(async () => local)(result, new AbortController().signal)) throw Error("command");
    };
    await expect(read()).rejects.not.toHaveProperty("commandFormat");
    const send = vi.fn(async () => reply([JSON.stringify({ ...header, updates: [start] })]));
    await expect(collect(result, send)).rejects.toMatchObject({ reason: "format", commandFormat: {
      kind: "unfinished", packet: false, corrected: false,
    } });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("SideDive inspection availability", () => {
  const detail: View = {
    ...view, videoPicture: true, image: "data:image/jpeg;base64,QQ==", imageSize: [1280, 720],
    pictureSize: [1280, 720], frame: {
      pid: view.pid, window: view.window, rect: view.rect, generation: 3, revision: 6, captureTime: 37, time: 10,
      pictureSize: [1280,720], inspectionSize: [1920,1080],
    },
  };
  const input: Request = { ...request, view: detail, captureTime: 37, instruction: "Check the image", pixels: true };
  it("announces an available inspection and preserves its read-only identity through streaming", async () => {
    const send = makeSend({ type: "computer.inspect" });
    const [op] = await collect(input, send);
    expect(op).toMatchObject({ op: "observe", image: true, app: view.app, window: view.window });
    expect((op as Step)[inspectionRequest]).toBe(true);
    expect(isInput(op)).toBe(false);
    expect(JSON.stringify(op)).not.toContain("inspect");
    const { messages } = JSON.parse(String(send.mock.calls[0][1]!.body));
    expect(JSON.stringify(messages)).not.toContain("never-export-this");
  });
  it("does not accept a model-selected target, size or extra keys", () => {
    for (const key of ["inspection", "pid", "app", "window", "rect", "display", "source", "captureTime"])
      expect(() => decode({ type: "computer.inspect", [key]: 7 })).toThrow();
    expect(() => decode({ op: "observe", inspection: true })).toThrow();
    expect((decode({ op: "observe", image: true }) as Step)[inspectionRequest]).toBeUndefined();
  });
});

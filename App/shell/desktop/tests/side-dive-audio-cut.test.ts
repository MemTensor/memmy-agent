// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  document.body.firstElementChild?.dispatchEvent(new Event("beforeunload"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  "erase", "submit", "resume", "escape", "composition", "startup", "second handoff", "long draft",
  "empty composition", "ordinary whitespace", "capture gap", "slow startup", "startup overflow",
] as const)("keeps only current worklet packets across %s", async transition => {
  const scope = document.createElement("div");
  document.body.replaceChildren(scope);
  scope.innerHTML = readFileSync("src/main/side-dive.html", "utf8").split("<body>")[1].split("</body>")[0];
  type Message = { data: unknown };
  type Packet = { packet: ArrayBuffer };
  type Worklet = { process(inputs: Float32Array[][]): boolean };
  const packets: Packet[] = [], cuts: unknown[] = [], received: number[][] = [];
  const input = {
    onmessage: undefined as ((event: Message) => void) | undefined,
    postMessage: (value: Packet) => packets.push(value),
  };
  const output = {
    onmessage: undefined as ((event: Message) => void) | undefined,
    postMessage: (value: unknown) => cuts.push(value),
  };
  const pcm = readFileSync("src/main/side-dive-pcm.js", "utf8");
  let worklet!: Worklet;
  new Function("AudioWorkletProcessor", "registerProcessor", pcm)(
    class { port = input; },
    (name: string, implementation: new () => Worklet) => {
      expect(name).toBe("side-dive-pcm");
      worklet = new implementation();
    },
  );
  const audio = (level: number, count = 640) => worklet.process([[new Float32Array(count).fill(level)]]);
  const relay = () => { for (const data of packets.splice(0)) output.onmessage?.({ data }); };
  const acknowledge = () => { for (const data of cuts.splice(0)) input.onmessage?.({ data }); };
  const chain = { connect: () => chain };
  const track = Object.assign(new EventTarget(), { stop: vi.fn(), readyState: "live", muted: false });
  const getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("location", new URL("file:///side-dive.html"));
  vi.stubGlobal("AudioContext", class {
    audioWorklet = { addModule: async () => {} };
    createGain() { return { gain: { value: 0 } }; }
    createMediaStreamSource() { return chain; }
    async resume() {}
    async close() {}
  });
  vi.stubGlobal("AudioWorkletNode", class { port = output; disconnect() {} });
  const listeners = new Map<string, (event: unknown, payload?: unknown) => void>(), actions: string[] = [];
  const ipcRenderer = {
    on(channel: string, listener: (event: unknown, payload?: unknown) => void) { listeners.set(channel, listener); },
    send(channel: string, payload: unknown) {
      if (channel === "side-dive:panel") actions.push(payload as string);
      if (channel === "side-dive:pcm") {
        const samples = new Int16Array((payload as Uint8Array).buffer);
        received.push([samples.length, Math.min(...samples), Math.max(...samples)]);
      }
    },
  };
  const preload = buildSync({
    entryPoints: ["src/preload/side-dive-preload.cts"], write: false, bundle: true,
    target: "node22", platform: "node", format: "cjs", external: ["electron"],
  });
  new Function("require", "window", preload.outputFiles[0].text)((name: string) => {
    if (name !== "electron") throw Error(name);
    return { ipcRenderer };
  }, scope);
  scope.dispatchEvent(new Event("DOMContentLoaded"));
  const display = (listening: boolean) => listeners.get("side-dive:state")!({}, {
    phase: "ready", caption: "", listening, partial: "", busy: false, hasMarks: false,
    usage: 0, en: false, canResume: listening,
  });
  const draft = document.getElementById("draft") as HTMLTextAreaElement;
  const edit = (text: string) => {
    draft.value = text;
    draft.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const key = (key: string) => draft.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const clean = [[640, 8191, 8191]];
  display(false);
  document.getElementById("mic")!.click();
  await vi.waitFor(() => expect(actions).toContain("listen"));
  vi.useFakeTimers();
  if (transition === "slow startup" || transition === "startup overflow") {
    const overflow = transition === "startup overflow";
    const count = overflow ? 751 : 247;
    for (let i = 0; i < count; i++) {
      audio(0.25);
      relay();
      vi.advanceTimersByTime(40);
    }
    expect(received).toEqual([]);
    expect(actions.filter(a => a === "microphone")).toHaveLength(overflow ? 1 : 0);
    display(true);
    expect(received).toEqual(overflow ? [] : Array(count).fill(clean[0]));
    return;
  }
  const starting = transition === "startup";
  if (!starting) {
    audio(0.25);
    relay();
    expect(received).toEqual([]);
    display(true);
    expect(received.splice(0)).toEqual(clean);
  }
  if (transition === "capture gap") {
    audio(-0.5);
    audio(-0.5, 128);
    track.muted = true;
    track.dispatchEvent(new Event("mute"));
    await vi.advanceTimersByTimeAsync(10000);
    expect(document.getElementById("caption")!.textContent).toContain("恢复");
    track.muted = false;
    track.dispatchEvent(new Event("unmute"));
    relay();
    expect(received).toEqual([]);
    expect(document.getElementById("caption")!.textContent).toContain("恢复");
    acknowledge();
    audio(0.25);
    relay();
    expect(received).toEqual(clean);
    expect(document.getElementById("caption")!.textContent).toBe("正在听…");
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(actions).not.toContain("microphone");
    expect(actions.filter(a => a === "capture-status")).toHaveLength(2);
    return;
  }
  if (transition === "ordinary whitespace" || transition === "empty composition") {
    audio(0.25, 256);
    if (transition === "ordinary whitespace") edit(" ");
    else {
      draft.dispatchEvent(new Event("compositionstart"));
      draft.dispatchEvent(new Event("compositionend"));
    }
    acknowledge();
    audio(0.25, 384);
    relay();
    expect(received).toEqual(clean);
    return;
  }

  if (transition === "composition") draft.dispatchEvent(new Event("compositionstart"));
  if (transition === "long draft") edit("x".repeat(8001));
  else if (transition !== "resume") edit("replacement");
  // Delay a full packet and leave a second one partially filled in the producer.
  audio(-0.75);
  audio(-0.5, 256);
  if (starting || transition === "erase" || transition === "second handoff") edit("");
  if (transition === "composition") {
    draft.value = "";
    draft.dispatchEvent(new Event("compositionend"));
  }
  if (transition === "long draft") edit("");
  if (transition === "submit") key("Enter");
  if (transition === "resume") document.getElementById("resume")!.click();
  if (transition === "escape") {
    key("Escape");
    vi.advanceTimersByTime(1001);
  }
  if (transition === "second handoff") {
    acknowledge();
    edit("another");
    audio(-0.25);
    edit("");
  }
  expect(draft.value).toBe("");
  relay();
  if (starting) {
    expect(actions).not.toContain("buffered-speech");
    display(true);
  }
  expect.soft(received.splice(0), "delayed old packet").toEqual([]);
  acknowledge();
  audio(0.25, 384);
  relay();
  expect.soft(received.splice(0), "mixed old and new samples").toEqual([]);
  audio(0.25, 256);
  relay();
  expect.soft(received.splice(0), "first clean packet").toEqual(clean);
  expect(actions.filter(v => v === "submit" || v === "resume")).toEqual(
    transition === "submit" || transition === "resume" ? [transition] : [],
  );
  expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it("timestamps the end of each packet at the audio worklet, including partial quantum boundaries", () => {
  const frames: number[] = [];
  let worklet!: { process(inputs: Float32Array[][]): boolean };
  const clock = {
    currentFrame: 1760,
    AudioWorkletProcessor: class {
      port = { postMessage: (packet: { endFrame: number }) => frames.push(packet.endFrame) };
    },
    registerProcessor(_: string, Processor: new () => typeof worklet) { worklet = new Processor(); },
  };
  runInNewContext(readFileSync("src/main/side-dive-pcm.js", "utf8"), clock);
  for (const count of [192, 768, 320]) {
    worklet.process([[new Float32Array(count)]]);
    clock.currentFrame += count;
  }
  expect(frames).toEqual([2400, 3040]);
});

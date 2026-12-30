// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSync } from "esbuild";

afterEach(()=>{
  window.dispatchEvent(new Event("beforeunload"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a microphone generation separate from typed text, and stops only on two plain Esc presses",async()=>{
  const html = readFileSync(resolve("src/main/side-dive.html"), "utf8");
  document.body.innerHTML = html.split("<body>")[1].split("</body>")[0];
  const bundle = buildSync({entryPoints: [resolve("src/preload/side-dive-preload.cts")],
    write: false, bundle: true, target: "node22", platform:"node", format:"cjs", external:["electron"]});
  const events: string[]=[];
  const controlActions: unknown[]=[];
  const stops: unknown[]=[];
  const handlers=new Map<string,(event:unknown,payload?:unknown)=>void>();
  const samples:number[]=[];
  const settings:unknown[]=[];
  const ipcRenderer={
    on(channel:string,fn:(event:unknown,payload?:unknown)=>void){handlers.set(channel,fn);},
    send(channel:string,payload:unknown,value?:unknown){
      if(channel==="side-dive:panel" && payload==="audio-settings")settings.push(value);
      if(channel==="side-dive:panel" && payload==="stop")stops.push(value);
      if(channel==="side-dive:panel" && (payload==="control-settings" || payload==="recheck-control"))
        controlActions.push([payload, value]);
      if(channel==="side-dive:pcm")samples.push((payload as Uint8Array)[0]);
      if(channel==="side-dive:panel")events.push(payload as string);
    }
  };
  const ended=vi.fn();
  const stream={getAudioTracks:()=>[{addEventListener:vi.fn(), getSettings:()=>({
    echoCancellation:true,noiseSuppression:false,autoGainControl:false,voiceIsolation:false,
    deviceId:"private-device-id",groupId:"private-group"
  })}],getTracks:()=>[{stop:ended}]};
  const getUserMedia = vi.fn(async () => stream);
  vi.stubGlobal("navigator",{mediaDevices:{getUserMedia}});
  vi.stubGlobal("location",new URL("file:///side-dive.html"));
  const chain={connect:()=>chain};
  const workers:Array<{cut:number;onmessage?:(event:unknown)=>void}>=[];
  vi.stubGlobal("AudioContext",class {
    audioWorklet={addModule:async()=>{}};
    createGain(){return {gain:{value:0}}}
    createMediaStreamSource(){return chain}
    async resume(){}
    async close(){}
  });
  vi.stubGlobal("AudioWorkletNode",class{
    port = { cut: 0, postMessage(value: number) { this.cut = value; } };
    constructor(){workers.push(this.port)}
    disconnect(){}
  });
  new Function("require",bundle.outputFiles[0].text)((name:string)=>{
    if (name!=="electron")throw Error(name);
    return {ipcRenderer};
  });
  window.dispatchEvent(new Event("DOMContentLoaded"));
  const display=(listening:boolean)=>handlers.get("side-dive:state")!({},{
    phase:"ready", caption:"", listening, partial:"", busy:false,hasMarks:false,usage:0,en:false,canResume:false
  });
  for (const en of [false, true]) {
    const base = { phase: "paused", caption: "Previous reply", listening: true, partial: "",
      busy: true, hasMarks: false, usage: 0, en, canResume: true, repeatSpeech: true };
    const state = (extra: object) => handlers.get("side-dive:state")!({}, { ...base, ...extra });
    const clear = document.getElementById("clear")!;
    const warning = document.getElementById("networkWarning")!;
    const network = { phase: "acting", canResume: false, repeatSpeech: false, memoryStatus: "acting",
      networkUnstable: true, caption: en ? "Working" : "正在操作" };
    state(network);
    expect(warning.hidden).toBe(false);
    expect(warning.previousElementSibling).toBe(document.getElementById("answer"));
    expect(warning.textContent?.trim()).toBe(en ? "Slow connection" : "网络不稳定");
    expect(document.getElementById("caption")!.textContent).toBe(network.caption);
    for (const higher of [{ phase: "paused" }, { reviewId: 1 }, { phase: "error" }, { reconnecting: true },
      { repeatSpeech: true }, { canResume: true }, { networkUnstable: false }]) {
      state({ ...network, ...higher });
      expect(warning.hidden).toBe(true);
    }
    state({ hasMarks: true });
    expect(clear.hidden).toBe(false);
    state({ phase: "acting", hasMarks: true, canResume: false });
    expect(clear.hidden).toBe(false);
    expect(document.getElementById("dots")!.hidden).toBe(false);
    const down = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
    clear.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    state({ phase: "done", busy: false, hasMarks: true, listening: false, canResume: false, caption: "" });
    expect(clear.hidden).toBe(false);
    expect(document.getElementById("answer")!.hidden).toBe(true);
    expect(document.getElementById("controls")!.contains(clear)).toBe(false);
    expect(clear.textContent?.trim()).toBe(en ? "Clear all annotations" : "清除全部屏幕标注");
    expect(clear.title).toContain(en ? "keep the conversation" : "保留对话记录");
    expect(clear.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    state({ phase: "done", busy: false, hasMarks: true, listening: false, canResume: false, caption: "Done" });
    expect(document.getElementById("answer")!.hidden).toBe(false);
    expect(document.getElementById("caption")!.textContent).toBe("Done");
    clear.click();
    expect(events.at(-1)).toBe("clear");
    state({ phase: "done", busy: false, hasMarks: false });
    expect(clear.hidden).toBe(true);
    state({ busy: false, phase: "ready", canResume: false });
    expect(document.getElementById("caption")!.textContent).toBe(en ? "Please repeat the full request" : "请重新说一遍完整指令");
    expect(document.getElementById("resume")!.hidden).toBe(true);
    state({});
    expect(document.getElementById("caption")!.textContent).toBe(en
      ? "Task paused. Repeat the last part or select Resume" : "原任务已暂停，请重说刚才那句或点「继续」");
    expect(document.getElementById("answer")!.hidden).toBe(false);
    expect(document.getElementById("resume")!.hidden).toBe(false);
    state({ partial: "new request" });
    expect(document.getElementById("caption")!.textContent).toBe("new request");
    state({ listening: false });
    expect(document.getElementById("caption")!.textContent).toBe("Previous reply");
    for (const phase of ["thinking", "looking", "acting"]) {
      const caption = en ? "Working…" : "正在处理…";
      const work = { phase, caption, canResume: false, repeatSpeech: false, reply: { text: caption, voiceTurn: 1 } };
      state(work);
      expect(document.getElementById("caption")!.textContent).toBe(caption);
      state({ ...work, heard: "new words" });
      expect(document.getElementById("caption")!.textContent).toBe("new words");
      state({ ...work, caption: "", reply: undefined });
      expect(document.getElementById("caption")!.textContent).toBe(caption);
    }
    state({ reviewId: 3 });
    expect(document.getElementById("caption")!.textContent).toBe("Previous reply");
    const control = document.getElementById("controlSettings")!;
    const error = { phase: "error", caption: "Device control", canResume: false, busy: false, repeatSpeech: false };
    state(error);
    control.click();
    expect(control.hidden).toBe(true);
    state({ ...error, controlPermissionId: 12, heard: "earlier transcript" });
    expect(control.hidden).toBe(false);
    expect(control.textContent).toBe(en ? "Manage permissions" : "管理权限");
    expect(document.getElementById("caption")!.textContent).toBe("Device control");
    control.click();
    window.dispatchEvent(new Event("focus"));
    state({ ...error, controlPermissionId: 12, partial: "new request" });
    expect(control.hidden).toBe(true);
    control.click();
    state({ ...error, listening: false });
    expect(control.hidden).toBe(true);
    expect(controlActions.splice(0)).toEqual([["control-settings", 12], ["recheck-control", 12]]);
  }
  const answer = document.getElementById("answer")!;
  const preview = (busy: boolean, previewReply?: true) => handlers.get("side-dive:state")!({}, {
    phase: busy ? "thinking" : "done", busy, caption: busy && !previewReply ? "正在思考…" : "", listening: false,
    partial: "", hasMarks: false, usage: 0, en: false, canResume: false,
  });
  preview(true);
  const close = document.getElementById("close")!;
  expect(events).toContain("editor-visible");
  vi.useFakeTimers();
  const hint = () => handlers.get("side-dive:close-hint")!({});
  hint();
  expect(close.classList.contains("hint")).toBe(true);
  vi.advanceTimersByTime(1199);
  hint();
  vi.advanceTimersByTime(1199);
  expect(close.classList.contains("hint")).toBe(true);
  vi.advanceTimersByTime(1);
  expect(close.classList.contains("hint")).toBe(false);
  hint();
  expect(events).not.toContain("stop");
  expect(events).not.toContain("hide");
  preview(false);
  expect(close.classList.contains("hint")).toBe(false);
  vi.useRealTimers();
  preview(true);
  expect(answer.hidden).toBe(true);
  expect(document.getElementById("caption")!.textContent).toBe("");
  preview(true, true);
  expect(answer.hidden).toBe(true);
  expect(document.getElementById("dots")!.hidden).toBe(true);
  expect(document.getElementById("stop")!.hidden).toBe(false);
  expect(document.getElementById("caption")!.textContent).toBe("");
  preview(false);
  expect(close.classList.contains("hint")).toBe(false);
  hint();
  expect(close.classList.contains("hint")).toBe(false);
  expect(answer.hidden).toBe(true);
  expect(document.getElementById("dots")!.hidden).toBe(true);
  expect(document.getElementById("stop")!.hidden).toBe(true);
  for (const en of [false, true]) {
    for (const stopShortcut of [true, undefined]) {
      handlers.get("side-dive:state")!({}, {
        phase: "acting", caption: "", listening: false, partial: "", busy: true, hasMarks: false,
        usage: 0, en, canResume: false, stopShortcut,
      });
      hint();
      expect(close.classList.contains("hint")).toBe(false);
      expect(close.title).toBe(en ? "Stop and hide composer" : "停止并收起输入栏");
      expect(close.getAttribute("aria-label")).toBe(close.title);
      for (const name of ["stop", "smallStop"]) {
        const control = document.getElementById(name)!;
        expect(control.title).toContain(stopShortcut ? "⌘⇧." : "Esc");
        expect(control.getAttribute("aria-label")).toBe(control.title);
      }
    }
  }
  display(false);
  const draft=document.getElementById("draft") as HTMLTextAreaElement;
  const mic=document.getElementById("mic")!;
  const meter = () => mic.matches(".live.meter");
  expect(mic.querySelectorAll(".waveform rect")).toHaveLength(5);
  const press=(options: KeyboardEventInit={})=>draft.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Escape",...options}));
  const type=(value:string)=>{draft.value=value;draft.dispatchEvent(new Event("input"))};
  const packet=(value:number)=>({data:{cut:workers.at(-1)?.cut,level:0.3,packet:new Uint8Array([value,0]).buffer}});
  const bar = document.getElementById("bar")!;
  const commandD = (options: KeyboardEventInit = {}) =>
    press({ key: "d", code: "KeyD", metaKey: true, cancelable: true, ...options });
  const globalVoice = () => handlers.get("side-dive:toggle-voice")!({});
  for (const modifier of ["shiftKey", "altKey", "ctrlKey"]) {
    expect(commandD({ [modifier]: true })).toBe(true);
    expect(getUserMedia).not.toHaveBeenCalled();
  }
  commandD({ repeat: true });
  expect(getUserMedia).not.toHaveBeenCalled();
  handlers.get("side-dive:restore")!({}, "先核对一下");
  for (const toggle of [commandD, globalVoice, () => mic.click()]) {
    toggle();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(draft.value).toBe("先核对一下");
    expect(bar.hidden).toBe(false);
    expect(events).not.toContain("submit");
  }
  expect(mic.title).toContain("草稿");
  expect(mic.getAttribute("aria-label")).toBe(mic.title);
  type("");
  expect(commandD()).toBe(false);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  await vi.waitFor(()=>expect(events).toContain("listen"));
  expect(getUserMedia).toHaveBeenCalledWith({ video: false, audio: {
    channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false,
    voiceIsolation: { ideal: true },
  } });
  expect(settings).toEqual([{echoCancellation:true,noiseSuppression:false,autoGainControl:false,voiceIsolation:false}]);
  const previous=workers[0].onmessage!;
  expect(meter()).toBe(false);
  previous(packet(1));
  const queued = (n: number) => ({ data: { cut: workers.at(-1)?.cut, level: 0.3, packet: new Int16Array(640).fill(n).buffer } });
  previous(queued(360));
  expect(events).not.toContain("buffered-speech");
  previous(queued(361));
  previous(queued(700));
  expect(events.filter(e => e === "buffered-speech")).toHaveLength(1);
  expect(samples).toEqual([]);
  expect(meter()).toBe(false);
  type("重新开始");
  previous(packet(2));
  press({key:"Enter"});
  display(true);
  globalVoice();
  expect(bar.hidden).toBe(false);
  commandD({ repeat: true });
  expect(bar.hidden).toBe(false);
  previous(packet(3));
  expect(meter()).toBe(true);
  expect(samples).toEqual([3]);
  expect(events).toContain("submit");
  type("取消这句");
  globalVoice();
  expect(bar.hidden).toBe(false);
  expect(draft.value).toBe("取消这句");
  expect(mic.matches(":disabled")).toBe(false);
  mic.click();
  expect(events).toContain("mute");
  type("");
  expect(meter()).toBe(false);
  display(false);
  mic.click();
  await vi.waitFor(()=>expect(events.filter(e=>e==="listen")).toHaveLength(2));
  previous(packet(4));
  expect(mic.classList.contains("meter")).toBe(false);
  const current=workers[1].onmessage!;
  current(packet(5));
  current(queued(700));
  expect(events.filter(e => e === "buffered-speech")).toHaveLength(2);
  expect(samples).toEqual([3]);
  vi.useFakeTimers();
  vi.setSystemTime(50);
  type("取消这句");
  press();
  current(packet(6));
  expect(draft.value).toBe("");
  expect(events).not.toContain("stop");
  vi.advanceTimersByTime(1001);
  display(true);
  current(packet(7));
  expect(meter()).toBe(true);
  expect(samples).toEqual([3,7]);
  for(const key of ["shiftKey","altKey","ctrlKey","metaKey","repeat","isComposing"]){
    press({[key]:true});
    vi.advanceTimersByTime(20);
  }
  press();
  press();
  expect(events).not.toContain("stop");
  vi.advanceTimersByTime(1000);
  press();
  expect(events.filter(e=>e==="stop")).toHaveLength(1);
  expect(ended).toHaveBeenCalledTimes(2);
  // Hardware takeover can render a different control beneath the pointer
  // before release. Test the real preload with and without a trailing click.
  for (const name of ["stop", "smallStop"]) {
    const control = document.getElementById(name)!;
    const n = stops.length;
    control.dispatchEvent(new PointerEvent("pointerdown", { button: 2, isPrimary: true }));
    expect(stops.length).toBe(n);
    control.dispatchEvent(new PointerEvent("pointerdown", { button: 0, isPrimary: true, cancelable: true }));
    expect(stops.length).toBe(n + 1);
    display(false);
    document.dispatchEvent(new PointerEvent("pointerup", { button: 0, isPrimary: true }));
    control.dispatchEvent(new MouseEvent("click", { detail: 1 }));
    expect(stops.length).toBe(n + 1);
    control.click();
    expect(stops.length).toBe(n + 2);
  }
  preview(true);
  hint();
  expect(close.classList.contains("hint")).toBe(true);
  handlers.get("side-dive:menu")!({}, true);
  expect(close.classList.contains("hint")).toBe(false);
  handlers.get("side-dive:menu")!({}, false);
  close.click();
  expect(events.filter(e => e === "hide")).toHaveLength(1);
  current(packet(8));
  expect(meter()).toBe(false);
  expect(samples).toEqual([3,7]);
});

it("keeps the first-use arrow through autofocus and dismisses it once without submitting", () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("file:///side-dive.html"));
  const html = readFileSync(resolve("src/main/side-dive.html"), "utf8");
  const bundle = buildSync({
    entryPoints: [resolve("src/preload/side-dive-preload.cts")], write: false, bundle: true,
    target: "node22", platform: "node", format: "cjs", external: ["electron"],
  });
  for (const action of ["pointer", "input", "composition", "voice", "timeout", "restored"]) {
    document.body.innerHTML = html.split("<body>")[1].split("</body>")[0];
    const scope = Object.assign(new EventTarget(), { innerWidth: 509, innerHeight: 112 });
    const handlers = new Map<string, (event: object, value?: unknown) => void>();
    const ipcRenderer = { on: handlers.set.bind(handlers), send: vi.fn() };
    new Function("require", "window", bundle.outputFiles[0].text)(() => ({ ipcRenderer }), scope);
    scope.dispatchEvent(new Event("DOMContentLoaded"));
    const fire = (name: string, value?: unknown) => handlers.get("side-dive:" + name)!({}, value);
    const state = { phase: "ready", caption: "", busy: false, listening: false };
    const draft = document.getElementById("draft") as HTMLTextAreaElement;
    const hint = document.getElementById("inputHint")!;
    fire("state", state);
    expect(hint.hidden).toBe(true);
    if (action === "restored") fire("restore", "保留草稿");
    fire("input-hint");
    fire("focus");
    expect(document.activeElement).toBe(draft);
    expect(draft.value).toBe(action === "restored" ? "保留草稿" : "");
    expect(hint.hidden).toBe(action === "restored");
    if (action === "pointer") draft.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    if (action === "input") {
      draft.value = "帮我看看";
      draft.dispatchEvent(new Event("input"));
    }
    if (action === "composition") draft.dispatchEvent(new Event("compositionstart"));
    if (action === "voice") fire("state", { ...state, listening: true });
    if (action === "timeout") {
      vi.advanceTimersByTime(4999);
      expect(hint.hidden).toBe(false);
      expect(draft.value).toBe("");
      vi.advanceTimersByTime(1);
    }
    expect(hint.hidden, action).toBe(true);
    fire("state", state);
    fire("input-hint");
    expect(hint.hidden).toBe(true);
    expect(ipcRenderer.send.mock.calls.some(([, command]) => command === "submit")).toBe(false);
    scope.dispatchEvent(new Event("beforeunload"));
  }
});

it("checks the current visible composer before reusing an input mode and retires late audio tracks", async () => {
  const source = readFileSync(resolve("src/main/side-dive.html"), "utf8").split("<body>")[1].split("</body>")[0];
  const bundle = buildSync({ entryPoints: [resolve("src/preload/side-dive-preload.cts")],
    write: false, bundle: true, target: "node22", platform: "node", format: "cjs", external: ["electron"] });
  vi.stubGlobal("location", new URL("file:///side-dive.html"));
  const chain = { connect: () => chain };
  vi.stubGlobal("AudioContext", class {
    audioWorklet = { addModule: async () => {} };
    createGain() { return { gain: { value: 0 } }; }
    createMediaStreamSource() { return chain; }
    async resume() {}
    async close() {}
  });
  vi.stubGlobal("AudioWorkletNode", class { port = {}; disconnect() {} });
  const focus = vi.spyOn(document, "hasFocus");
  const visibility = vi.spyOn(document, "visibilityState", "get");
  for (const scenario of ["orb", "editor", "invalid", "hidden", "blurred", "busy", "draft", "edited", "menu",
    "late-cancel", "late-key", "late-blur", "late-typing", "late-menu", "late-stop", "late-hide", "late-composition", "late-unload"]) {
    const scope = new EventTarget();
    const handlers = new Map<string, (event: object, value?: unknown) => void>();
    const calls: unknown[][] = [];
    const ipcRenderer = {
      on: (event: string, fn: (e: object, value?: unknown) => void) => handlers.set(event, fn),
      send: (event: string, ...args: unknown[]) => { if (event === "side-dive:panel") calls.push(args); },
    };
    const stop = vi.fn();
    let release!: () => void;
    const getUserMedia = vi.fn(() => new Promise((resolve) => {
      const track = Object.assign(new EventTarget(), { stop });
      release = () => resolve({ getAudioTracks: () => [track], getTracks: () => [track] });
    }));
    focus.mockReturnValue(scenario !== "blurred");
    visibility.mockReturnValue(scenario === "hidden" ? "hidden" : "visible");
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    document.body.innerHTML = source;
    new Function("require", "window", bundle.outputFiles[0].text)((id: string) => {
      if (id !== "electron") throw Error(id);
      return { ipcRenderer };
    }, scope);
    scope.dispatchEvent(new Event("DOMContentLoaded"));
    const fire = (event: string, payload?: unknown) => handlers.get("side-dive:" + event)!({}, payload);
    const en = scenario === "orb" || scenario === "late-cancel";
    const state = (listening: boolean, extra: object = {}) => fire("state", { phase: "ready", caption: "", listening, partial: "",
      busy: scenario === "busy", hasMarks: false, usage: 0, en, canResume: false, ...extra });
    const draft = document.getElementById("draft") as HTMLTextAreaElement;
    const type = (value: string) => { draft.value = value; draft.dispatchEvent(new Event("input")); };
    state(false);
    fire("focus");
    if (scenario === "menu") fire("menu", true);
    if (scenario === "draft") fire("restore", "Keep me");
    if (scenario === "edited") { type("a"); type(""); }
    expect(getUserMedia).not.toHaveBeenCalled();
    const mode = scenario === "invalid" ? "text" : ["orb", "late-key", "late-cancel"].includes(scenario) ? "voice" : "voiceWithEditor";
    fire("reopen-voice", mode);
    fire("reopen-voice", "voice");
    const expected = scenario === "orb" || scenario === "editor" || scenario.startsWith("late-");
    expect(getUserMedia, scenario).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) {
      expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: expect.any(Object), video: false }));
      expect(document.getElementById("bar")!.hidden).toBe(mode === "voice");
      const orb = document.getElementById("orb")!;
      const orbEvents = () => calls.filter(([name]) => name === "voice-orb");
      expect(orbEvents()).toEqual([]);
      const mic = document.getElementById("mic")!;
      expect(document.getElementById("caption")!.textContent).toBe(en ? "Connecting…" : "连接中…");
      expect(orb.title).toBe(en ? "Expand voice input" : "展开语音输入");
      expect(mic.title).toBe(en ? "Cancel voice connection" : "取消语音连接");
      for (const control of [orb, mic]) {
        expect(control.getAttribute("aria-label")).toBe(control.title);
        expect(control.getAttribute("aria-describedby")).toBe("caption");
      }
      if (scenario === "late-cancel" || scenario === "late-key") {
        if (scenario === "late-cancel") {
          orb.click();
          expect(document.getElementById("bar")!.hidden).toBe(false);
          expect(calls.some(([name]) => name === "mute")).toBe(false);
          mic.click();
        } else fire("toggle-voice");
        expect(calls.filter(([name]) => name === "mute" || name === "stop")).toEqual([["mute", undefined]]);
        expect(mic.hasAttribute("aria-describedby")).toBe(false);
        expect(mic.title).toContain("⌘D");
      }
      if (scenario === "late-blur") scope.dispatchEvent(new Event("blur"));
      if (scenario === "late-typing") type("Keep me");
      if (scenario === "late-menu") fire("menu", true);
      if (scenario === "late-composition") draft.dispatchEvent(new Event("compositionstart"));
      if (scenario === "late-stop") document.getElementById("stop")!.click();
      if (scenario === "late-hide") document.getElementById("close")!.click();
      if (scenario === "late-unload") scope.dispatchEvent(new Event("beforeunload"));
      release();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (scenario.startsWith("late-")) {
        expect(stop).toHaveBeenCalledOnce();
        expect(calls.some(([name]) => name === "listen")).toBe(false);
      } else {
        expect(calls.filter(([name]) => name === "listen")).toEqual([["listen", "reopen"]]);
        const caption = document.getElementById("caption")!;
        state(true, { connecting: true, caption: "Previous reply" });
        expect(caption.textContent).toBe(en ? "Connecting…" : "连接中…");
        expect(mic.title).toBe(en ? "Cancel voice connection" : "取消语音连接");
        for (const control of [orb, mic]) expect(control.getAttribute("aria-describedby")).toBe("caption");
        state(true, { reconnecting: true });
        expect(caption.textContent).toBe(en ? "Reconnecting microphone…" : "语音正在重连…");
        state(true);
        expect(caption.textContent).toBe(en ? "Listening…" : "正在听…");
        expect(document.getElementById("bar")!.hidden).toBe(mode === "voice");
        expect(document.getElementById("orb")!.hidden).toBe(mode === "voiceWithEditor");
        expect(mic.getAttribute("aria-pressed")).toBe("true");
        expect(mic.title).toBe(en ? "Mute the microphone" : "静音");
        expect(orb.title).toContain("⌘D");
        if (scenario === "orb") {
          expect(orbEvents()).toEqual([["voice-orb", true]]);
          focus.mockReturnValue(false);
          fire("expand-voice");
          expect(orb.hidden).toBe(false);
          focus.mockReturnValue(true);
          visibility.mockReturnValue("hidden");
          fire("expand-voice");
          expect(orb.hidden).toBe(false);
          visibility.mockReturnValue("visible");
          fire("menu", true);
          fire("expand-voice");
          expect(orb.hidden).toBe(false);
          fire("menu", false);
          fire("expand-voice");
          expect(orbEvents()).toEqual([["voice-orb", true], ["voice-orb", false]]);
          expect(orb.hidden).toBe(true);
          expect(document.getElementById("bar")!.hidden).toBe(false);
          expect(document.activeElement).toBe(draft);
          expect(stop).not.toHaveBeenCalled();
          expect(getUserMedia).toHaveBeenCalledOnce();
          expect(calls.filter(([key]) => key === "listen" || key === "mute" || key === "stop"))
            .toEqual([["listen", "reopen"]]);
          fire("toggle-voice");
          expect(orb.hidden).toBe(false);
          orb.click();
          expect(orb.hidden).toBe(true);
          expect(mic.getAttribute("aria-pressed")).toBe("true");
        } else expect(orbEvents()).toEqual([]);
        for (const control of [orb, mic]) expect(control.hasAttribute("aria-describedby")).toBe(false);
      }
    }
    if (scenario === "draft" || scenario === "late-typing") expect(draft.value).toBe("Keep me");
    scope.dispatchEvent(new Event("beforeunload"));
    expect(stop).toHaveBeenCalledTimes(expected ? 1 : 0);
  }
});

it("shows streamed reply text on the desktop layer and clears it without opening the composer", () => {
  const source = readFileSync(resolve("src/main/side-dive.html"), "utf8").split("<body>")[1].split("</body>")[0];
  document.body.innerHTML = source;
  const bundle = buildSync({ entryPoints: [resolve("src/preload/side-dive-preload.cts")],
    write: false, bundle: true, target: "node22", platform: "node", format: "cjs", external: ["electron"] });
  const scope = new EventTarget();
  const handlers = new Map<string, (event: object, value?: unknown) => void>();
  const ipcRenderer = {
    on: (name: string, fn: (event: object, value?: unknown) => void) => handlers.set(name, fn),
    send: vi.fn(),
  };
  vi.stubGlobal("location", new URL("file:///side-dive.html#marks"));
  new Function("require", "window", bundle.outputFiles[0].text)(() => ({ ipcRenderer }), scope);
  scope.dispatchEvent(new Event("DOMContentLoaded"));
  expect(handlers.has("side-dive:pointer")).toBe(false);
  const reply = document.getElementById("desktop-reply")!;
  const rect = vi.spyOn(reply, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 98, 370, 90));
  const payload = { id: 4, voiceTurn: 1, text: "先打开备忘录", pending: true, en: false, bounds: { x: 30, y: 98, width: 510, height: 280 } };
  const display = (value: unknown) => handlers.get("side-dive:reply")!({}, value);
  display(payload);
  expect(document.getElementById("launcher")!.hidden).toBe(true);
  expect(reply.hidden).toBe(false);
  expect(reply.textContent).toBe(payload.text);
  expect(reply.style.left).toBe("30px");
  expect(reply.style.top).toBe("98px");
  expect(reply.style.maxWidth).toBe("510px");
  expect(reply.getAttribute("aria-busy")).toBe("true");
  const message = reply.querySelector<HTMLElement>(".reply-message")!;
  const reader = reply.querySelector(".reply-portrait use")!;
  expect(reader.getAttribute("href")).toBe("#memmy-reader");
  expect(document.getElementById("memmy-reader")?.getAttribute("clip-path")).toBe("url(#reader-outline)");
  message.scrollTop = 42;
  display({ ...payload, id: 5, text: "先打开备忘录，再选择刚才的项目", pending: false });
  expect(reply.querySelector(".reply-portrait use")).toBe(reader);
  expect(message.scrollTop).toBe(42);
  expect(reply.textContent).toBe("先打开备忘录，再选择刚才的项目");
  expect(reply.getAttribute("aria-busy")).toBe("false");
  rect.mockReturnValue(new DOMRect(-500, 98, 370, 90));
  display({ ...payload, id: 6, voiceTurn: 2, text: reply.textContent });
  expect(message.scrollTop).toBe(0);
  display(null);
  expect(reply.hidden).toBe(true);
  expect(reply.textContent).toBe("");
  expect(ipcRenderer.send.mock.calls).toEqual([
    ["side-dive:overlay-rendered", "reply", 4, true],
    ["side-dive:overlay-rendered", "reply", 5, true],
    ["side-dive:overlay-rendered", "reply", 6, false],
  ]);
});

it("keeps the recordable pointer surface separate from replies, markup, editor and microphone", () => {
  document.body.innerHTML = readFileSync(resolve("src/main/side-dive.html"), "utf8").split("<body>")[1].split("</body>")[0];
  const bundle = buildSync({ entryPoints: [resolve("src/preload/side-dive-preload.cts")],
    write: false, bundle: true, target: "node22", platform: "node", format: "cjs", external: ["electron"] });
  const scope = new EventTarget();
  const handlers = new Map<string, (event: object, value?: unknown) => void>();
  const ipcRenderer = {
    on: (name: string, fn: (event: object, value?: unknown) => void) => handlers.set(name, fn),
    send: vi.fn(),
  };
  vi.stubGlobal("location", new URL("file:///side-dive.html#pointer"));
  new Function("require", "window", bundle.outputFiles[0].text)(() => ({ ipcRenderer }), scope);
  scope.dispatchEvent(new Event("DOMContentLoaded"));
  expect([...handlers.keys()]).toEqual(["side-dive:pointer"]);
  expect(document.body.childElementCount).toBe(0);
  const pointer = handlers.get("side-dive:pointer")!;
  pointer({}, { x: 24, y: 37, phase: "move", text: "must never be displayed" });
  expect(document.body.childElementCount).toBe(1);
  expect(document.body.textContent).toBe("");
  expect(document.querySelector<HTMLElement>(".hand")!.style.top).toBe("13px");
  pointer({});
  expect(document.body.childElementCount).toBe(0);
  expect(ipcRenderer.send).not.toHaveBeenCalled();
});

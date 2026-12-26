import { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { ModelError } from "../model-platform/error.js";
import { sideDiveDiagnostic, sideDiveInputMeter } from "./diagnostics.js";

type SendStats = {
  audioPackets?: number;
  videoPackets?: number;
  videoFrames?: number;
  width?: number;
  height?: number;
  audioSendTotalMs?: number;
  videoSendTotalMs?: number;
  audioLoss?: number;
  videoLoss?: number;
  rttMs?: number;
};

// Runs in a dedicated, sandboxed Chromium document. It gets only the pixels
// and PCM already admitted by SideDive. No getDisplayMedia, microphone
// permissions, provider credentials, employee ticket or node integration.
async function browserPeer(width: number, height: number) {
  const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" });
  const dc = pc.createDataChannel("skydive", { ordered: true });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  // Feed capture samples directly to the Opus sender. Scheduling each
  // packet on a playback clock would turn a single late handoff into
  // permanent lag, even when all subsequent packets arrive on time.
  const { MediaStreamTrackGenerator } = window as unknown as {
    MediaStreamTrackGenerator: new (options: { kind: "audio" }) =>
      MediaStreamTrack & { writable: WritableStream<AudioData> };
  };
  const microphone = new MediaStreamTrackGenerator({ kind: "audio" });
  const writer = microphone.writable.getWriter();
  let samples = 0;
  const video = canvas.captureStream(8);
  const pictureTrack = video.getVideoTracks()[0];
  let mediaEpoch = 0;
  const add = (stream: MediaStream, mime: string) => {
    const track = stream.getTracks()[0];
    if (track.kind === "video") track.contentHint = "detail";
    const tx = pc.addTransceiver(track, { direction: "sendrecv", streams: [stream] });
    const codecs = RTCRtpSender.getCapabilities(track.kind)!.codecs.filter(
      (c) =>
        c.mimeType.toLowerCase() === mime &&
        (mime !== "video/h264" ||
          (/packetization-mode=1/.test(c.sdpFmtpLine ?? "") && /profile-level-id=42e01f/i.test(c.sdpFmtpLine ?? ""))),
    );
    if (!codecs.length) throw Error("Media codec unavailable");
    tx.setCodecPreferences(codecs);
    return tx.sender;
  };
  add(new MediaStream([microphone]), "audio/opus");
  const sender = add(video, "video/h264");
  const messages: string[] = [];
  let bytes = 0,
    firstMessageAt: number | undefined,
    failure: string | undefined,
    failed = false,
    frame: HTMLImageElement | undefined;
  dc.binaryType = "arraybuffer";
  dc.onmessage = ({ data }) => {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (messages.length >= 256 || (bytes += text.length) > 1048576) {
      failure ??= "control_overflow";
      failed = true;
      return;
    }
    firstMessageAt ??= performance.now();
    messages.push(text);
  };
  dc.onclose = () => { failure ??= "control_closed"; failed = true; };
  dc.onerror = () => { failure ??= "control_error"; failed = true; };
  let interruption: ReturnType<typeof setTimeout> | undefined;
  pc.onconnectionstatechange = () => {
    clearTimeout(interruption);
    if (["closed", "failed"].includes(pc.connectionState)) {
      failure ??= pc.connectionState === "closed" ? "rtc_closed" : "rtc_failed";
      failed = true;
    }
    if (pc.connectionState === "disconnected") {
      interruption = setTimeout(() => {
        if (pc.connectionState === "disconnected") {
          failure ??= "rtc_disconnected";
          failed = true;
        }
      }, 4000);
    }
  };
  const draw = () => {
    if (frame) ctx.drawImage(frame, 0, 0);
  };
  setInterval(draw, 150);
  Object.assign(window, {
    sideDivePeer: {
      async answer(sdp: string) {
        await pc.setRemoteDescription({ type: "answer", sdp });
        const params = sender.getParameters();
        params.degradationPreference = "maintain-resolution";
        await sender.setParameters(params);
      },
      send: (text: string) => dc.send(text),
      async history(encoded: string) {
        // Leave room for action receipts while a large archive drains.
        const until = performance.now() + 10000;
        while (dc.readyState === "open" && dc.bufferedAmount > 65536) {
          if (performance.now() >= until) throw Error("History channel stalled");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        dc.send(Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0)));
      },
      async poll() {
        if (!failed && pc.connectionState === "disconnected") return { failed, disconnected: true, messages: [] };
        let grid: number[] | undefined;
        if (!failed && messages.length)
          (await sender.getStats()).forEach((row) => {
            if (row.type === "outbound-rtp" && row.frameWidth) grid = [row.frameWidth, row.frameHeight];
          });
        bytes = 0;
        const queuedMs = firstMessageAt == null ? undefined : Math.round(performance.now() - firstMessageAt);
        firstMessageAt = undefined;
        return { failed, failure, grid, queuedMs, bufferedAmount: dc.bufferedAmount, messages: messages.splice(0) };
      },
      pauseMedia() {
        mediaEpoch++;
        pictureTrack.enabled = microphone.enabled = false;
        frame = undefined;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      },
      async image(uri: string) {
        const epoch = mediaEpoch;
        const img = new Image();
        img.src = uri;
        await img.decode();
        if (epoch !== mediaEpoch) return;
        if (canvas.width !== img.width || canvas.height !== img.height) {
          canvas.width = img.width;
          canvas.height = img.height;
        }
        frame = img;
        draw();
        pictureTrack.enabled = true;
      },
      async audio(data: string) {
        microphone.enabled = true;
        const raw = atob(data);
        const pcm = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) pcm[i] = raw.charCodeAt(i);
        const block = new AudioData({
          format: "s16",
          sampleRate: 16000,
          numberOfChannels: 1,
          numberOfFrames: pcm.length / 2,
          timestamp: Math.round((samples * 1_000_000) / 16000),
          data: pcm,
        });
        samples += block.numberOfFrames;
        try {
          await writer.write(block);
        } finally {
          block.close();
        }
      },
      async stats() {
        const result: SendStats = {};
        // Only aggregate counters leave the sandbox. Never expose SDP,
        // addresses, candidate identifiers or the raw receiver report.
        (await pc.getStats()).forEach((s) => {
          if (s.type === "outbound-rtp" && s.kind === "audio") {
            result.audioPackets = s.packetsSent;
            result.audioSendTotalMs = Math.round(s.totalPacketSendDelay * 1000);
          } else if (s.type === "outbound-rtp" && s.kind === "video") {
            result.videoPackets = s.packetsSent;
            result.videoFrames = s.framesSent;
            result.videoSendTotalMs = Math.round(s.totalPacketSendDelay * 1000);
            result.width = s.frameWidth;
            result.height = s.frameHeight;
          } else if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") {
            result.rttMs = Math.round(s.currentRoundTripTime * 1000);
          } else if (s.type === "remote-inbound-rtp") {
            if (s.kind === "audio") result.audioLoss = s.fractionLost;
            if (s.kind === "video") result.videoLoss = s.fractionLost;
          }
        });
        return result;
      },
    },
  });
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== "complete")
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1500);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") {
          clearTimeout(timer);
          resolve();
        }
      };
    });
  return pc.localDescription!.sdp;
}

export class NativePeer {
  private readonly meter = sideDiveInputMeter();
  private measuring = false;
  private readonly win = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      partition: "sidedive-" + randomUUID(),
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  private call<T>(method: "answer" | "send" | "history" | "poll" | "image" | "audio" | "pauseMedia" | "stats", data = ""): Promise<T> {
    if (this.win.isDestroyed()) return Promise.reject(new ModelError("connection"));
    return this.win.webContents.executeJavaScript("window.sideDivePeer." + method + "(" + JSON.stringify(data) + ")");
  }
  async offer([width, height]: readonly number[] = [960, 640]): Promise<string> {
    const wc = this.win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (e) => e.preventDefault());
    wc.session.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
    await this.win.loadURL(
      "data:text/html," +
        encodeURIComponent('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">'),
    );
    return wc.executeJavaScript("(" + browserPeer.toString() + ")(..." + JSON.stringify([width, height]) + ")", true);
  }
  answer(sdp: string) {
    return this.call<void>("answer", sdp);
  }
  send(event: object) {
    return this.call<void>("send", JSON.stringify(event));
  }
  history(frame: Buffer) {
    return this.call<void>("history", frame.toString("base64"));
  }
  pauseMedia() {
    return this.call<void>("pauseMedia");
  }
  poll() {
    return this.call<{
      failed: boolean;
      failure?: string;
      disconnected?: boolean;
      grid?: [number, number];
      queuedMs?: number;
      bufferedAmount?: number;
      messages: string[];
    }>("poll");
  }
  image(uri: string) {
    if (!/^data:image\/(jpeg|png);base64,/.test(uri)) throw new ModelError("format");
    return this.call<void>("image", uri);
  }
  audio(pcm: Buffer) {
    const sent = this.call<void>("audio", pcm.toString("base64"));
    if (this.meter) void this.measure(pcm);
    return sent;
  }
  // Once per two seconds of submitted audio, independently of incoming
  // commands. Stats must never hold up the writer or the control channel.
  private async measure(pcm: Buffer) {
    try {
      const input = this.meter?.add(pcm);
      if (!input || this.measuring) return;
      this.measuring = true;
      try {
        const stats = await this.call<SendStats>("stats");
        if (!this.win.isDestroyed()) sideDiveDiagnostic("native.transport", { ...input, ...stats });
      } finally {
        this.measuring = false;
      }
    } catch { /* A diagnostic read is optional, including during teardown. */ }
  }
  transportStats() {
    return this.call<SendStats>("stats");
  }
  async stats() {
    const stats = await this.transportStats();
    return [stats.audioPackets, stats.videoPackets, stats.width, stats.height];
  }
  close() {
    if (!this.win.isDestroyed()) this.win.destroy();
  }
}

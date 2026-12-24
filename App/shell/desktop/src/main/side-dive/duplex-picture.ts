import { inputStatus, type InputBoundary } from "./input-boundary.js";
import type { SpokenWindow } from "./live-input.js";
import type { ScreenFeed, Target } from "./watch.js";

export type DuplexPicture = Readonly<{
  image: string;
  origin: SpokenWindow;
  current(): boolean;
  sameSurface(): boolean;
  verifySurface(): Promise<boolean>;
}>;

type Surface = Pick<SpokenWindow, "app" | "pid" | "window" | "launch"> & {
  generation: number;
  controller: AbortController;
};

function sameTarget(target: Pick<Target, "app" | "pid">, current?: Target) {
  return target.app === current?.app && target.pid === current.pid;
}

export function startDuplexPicture(feed: ScreenFeed, signal: AbortSignal, active: () => boolean,
                                   busy: () => boolean) {
  let owner: Surface | undefined;
  let reading = false;
  let revision = 0;
  const retire = () => {
    const previous = owner;
    owner = undefined;
    previous?.controller.abort();
  };
  const invalidate = () => { revision++; retire(); };
  signal.addEventListener("abort", invalidate, { once: true });
  const allowed = (target: Pick<Target, "app" | "pid">) =>
    !signal.aborted && active() && sameTarget(target, feed.target);
  function sameStream(surface: Surface) {
    const notice = feed.change;
    return allowed(surface) && feed.streaming && !notice?.invalidated &&
      (!notice || (notice.pid === surface.pid && notice.window === surface.window &&
        notice.generation === surface.generation));
  }

  return {
    invalidate,
    async sample(): Promise<DuplexPicture | undefined> {
      if (owner && !sameStream(owner)) retire();
      const target = feed.target;
      if (!target || !allowed(target) || reading || !feed.probe || !feed.referenceWindow || !feed.sampleStream) return;
      reading = true;
      const started = revision;
      const eligible = () => started === revision && allowed(target);
      try {
        const [top, grant] = await Promise.all([feed.referenceWindow(target.pid), feed.probe(target.app)]);
        if (!eligible() || !top?.launch || top.pid !== target.pid || top.app !== target.app ||
            !grant?.capture || !grant.accessibility || grant.pid !== top.pid || grant.launch !== top.launch) {
          retire();
          return;
        }
        if (owner && (owner.window !== top.window || owner.launch !== top.launch)) retire();
        const change = feed.change;
        if (!feed.streaming || change?.invalidated || change?.pid !== top.pid || change?.window !== top.window) {
          // An in-flight native operation can keep its active watch.
          if (busy()) return;
          const start = await feed.watch(top.pid, top.window);
          if (!eligible() || !start || start.pid !== top.pid || start.window !== top.window) return;
        }
        const frame = await feed.sampleStream();
        if (!eligible() || !frame?.jpeg || frame.inspection || frame.pid !== top.pid ||
            frame.window !== top.window || frame.generation == null || !frame.revision || !frame.captureTime) return;
        const front = await feed.referenceWindow(top.pid);
        if (!eligible() || front?.pid !== top.pid || front.app !== top.app ||
            front.window !== top.window || front.launch !== top.launch) {
          retire();
          return;
        }
        const { generation, revision, captureTime } = frame;
        if (owner && owner.generation !== generation) retire();
        const surface = owner ??= { app: top.app, pid: top.pid, window: top.window, launch: top.launch,
          generation, controller: new AbortController() };
        const sameSurface = () => {
          if (owner !== surface) return false;
          if (!sameStream(surface)) { retire(); return false; }
          return Math.max(feed.change?.retiredCaptureTime ?? 0, frame.retiredCaptureTime ?? 0) < captureTime;
        };
        const current = () => {
          if (!sameSurface()) return false;
          const newest = feed.change;
          let input: InputBoundary = newest && (newest.inputRevision ?? -1) > (frame.inputRevision ?? -1) ? newest : frame;
          if (feed.input && (feed.input.inputRevision ?? -1) >= (input.inputRevision ?? -1)) input = feed.input;
          // Media uses an authenticated recent sample, not an input ticket.
          // A repaint between the camera sample and audio packet must not
          // stop video. A newer physical input or retired capture still does.
          return inputStatus(frame, input, "pointer") === "ready";
        };
        if (!current()) return;
        return {
          image: "data:image/jpeg;base64," + frame.jpeg,
          origin: { app: surface.app, pid: surface.pid, window: surface.window, launch: surface.launch,
            frame: { generation, revision }, lost: surface.controller.signal },
          current, sameSurface,
          async verifySurface() {
            if (!sameSurface()) return false;
            const pin = await feed.referenceWindow?.(surface.pid);
            if (!sameSurface()) return false;
            if (pin?.app === surface.app && pin.pid === surface.pid && pin.window === surface.window &&
                pin.launch === surface.launch) return true;
            retire();
            return false;
          },
        };
      } finally { reading = false; }
    },
  };
}

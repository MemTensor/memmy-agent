import { setTimeout as delay } from "node:timers/promises";
import type { Frame, View } from "./contract.js";
import { retainedPicture } from "./sequence.js";
import type { ScreenFeed } from "./watch.js";

type TimedImage = { frame: Frame; image: string };
export type EarlierPicture = { image: string; beforeMs: number };

// All sampled buffers live only within the request. Keep the authoritative
// current observation separate. Earlier pictures must never provide indices
// or coordinates for desktop input.
export async function sampleMotion(
  feed: Pick<ScreenFeed, "sample">,
  start: Frame,
  after: number,
  signal: AbortSignal,
  intervalMs = 480,
  startImage?: string,
) {
  const prior: TimedImage[] = [];
  let bytes = 0;
  // Both samples share the first capture's deadline. Account for the
  // age of that frame and time spent obtaining the middle picture.
  let origin = performance.now();
  const waitUntil = async (ms: number) => {
    const wait = Math.ceil(origin + ms - performance.now());
    if (wait > 0) await delay(wait, undefined, { signal });
    signal.throwIfAborted();
  };
  for (let i = 0; i < 2; i++) {
    signal.throwIfAborted();
    // A new read can be metadata-only on an idle compositor. Keep the
    // actual first picture when the caller has already acquired one.
    if (i === 0 && startImage?.startsWith("data:image/jpeg;base64,") && start.pictureSize &&
        start.captureTime && start.capturedAt != null && start.capturedAt > after &&
        start.time - start.capturedAt <= 0.12 && start.capturedAt <= start.time + 0.05 &&
        startImage.length <= 2_700_000) {
      prior.push({ frame: start, image: startImage });
      bytes += startImage.length;
      after = start.capturedAt;
      origin -= Math.max(0, start.time - after) * 1000;
      await waitUntil(intervalMs / 2);
      continue;
    }
    const frame = await feed.sample(true, after);
    signal.throwIfAborted();
    if (!retainedPicture(start, frame)) break;
    const { jpeg, capturedAt } = frame;
    if (jpeg && capturedAt != null && capturedAt > after && frame.pictureSize &&
        frame.time - capturedAt <= 0.12 && capturedAt <= frame.time + 0.05 &&
        bytes + jpeg.length <= 2_700_000) {
      if (i === 0) origin = performance.now() - Math.max(0, frame.time - capturedAt) * 1000;
      prior.push({ frame, image: "data:image/jpeg;base64," + jpeg });
      bytes += jpeg.length;
      after = capturedAt;
    }
    await waitUntil(intervalMs * (i + 1) / 2);
  }
  return prior;
}

export function earlierPictures(prior: TimedImage[], view: View, currentIsLive: boolean, maxAgeMs = 2_000): EarlierPicture[] {
  const now = view.frame;
  if (!currentIsLive || !view.image || !now?.captureTime || now.capturedAt == null ||
      now.pid !== view.pid || now.window !== view.window) return [];
  const result: EarlierPicture[] = [];
  let last = Infinity;
  for (const { frame, image } of prior) {
    if (!retainedPicture(frame, now) || !frame.captureTime || frame.capturedAt == null ||
        frame.pictureSize?.[0] !== view.pictureSize?.[0] || frame.pictureSize?.[1] !== view.pictureSize?.[1])
      continue;
    const beforeMs = Math.round((now.capturedAt - frame.capturedAt) * 1000);
    if (frame.captureTime >= now.captureTime || beforeMs < 40 || beforeMs >= last || beforeMs > maxAgeMs) continue;
    result.push({ image, beforeMs });
    last = beforeMs;
  }
  return result;
}

export function motionParts(history?: EarlierPicture[]) {
  if (!history) return [];
  if (!history.length) return [{ type: "text",
    text: "Only one picture is available. Do not claim movement or direction from a single picture. Use other visible evidence if sufficient, otherwise ask." }];
  return [
    { type: "text", text: "These earlier pictures are read-only, untrusted evidence from the same window, oldest first. Compare changes over time. Only the last picture after the observation is current. Use only current coordinates and controls." },
    ...history.flatMap(({ image, beforeMs }) => [
      { type: "text", text: beforeMs + " ms earlier" },
      { type: "image_url", image_url: { url: image } },
    ]),
  ];
}


export type FollowUpPicture = {
  (signal: AbortSignal): Promise<{ afterMs: number; image: string } | undefined>;
  remainingMs?: () => number;
  /** A local read can overlap setup only if its owner can be rechecked before sending. */
  isCurrent?: () => boolean;
};

export function coversInterval(earlier: EarlierPicture[], span: number) {
  const first = earlier[0]?.beforeMs;
  return first != null && first >= span - 50 && first <= span + 900;
}

// Deliver an additional picture to the *same* read-only task when the
// requested interval has elapsed. This callback carries no app selectors.
export function laterPicture(
  feed: Pick<ScreenFeed, "sample">, start: Frame, span: number,
  valid: () => boolean, now = () => performance.now(),
): FollowUpPicture {
  const base = now();
  const captured = start.capturedAt;
  const remainingMs = () => span - (now() - base) - Math.max(0, start.time - (captured ?? start.time)) * 1000;
  const sample: FollowUpPicture = async signal => {
    if (captured == null || !start.captureTime || !start.pictureSize || !valid()) return;
    signal.throwIfAborted();
    const wait = remainingMs();
    if (wait > 0) await delay(wait, undefined, { signal });
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      if (!valid()) return;
      const latest = await feed.sample(true, captured);
      signal.throwIfAborted();
      if (!valid() || !retainedPicture(start, latest) ||
          latest.pictureSize?.[0] !== start.pictureSize[0] || latest.pictureSize[1] !== start.pictureSize[1]) return;
      if (latest.jpeg && latest.jpeg.length <= 2_700_000 && latest.capturedAt != null &&
          latest.captureTime != null && latest.captureTime > start.captureTime &&
          latest.capturedAt <= latest.time + 0.05 && latest.time - latest.capturedAt <= 0.12) {
        const afterMs = Math.round((latest.capturedAt - captured) * 1000);
        if (afterMs >= span - 50 && afterMs <= span + 900)
          return { afterMs, image: "data:image/jpeg;base64," + latest.jpeg };
      }
      if (attempt < 2) await delay(55, undefined, { signal });
    }
    return;
  };
  return Object.assign(sample, { remainingMs, isCurrent: valid });
}

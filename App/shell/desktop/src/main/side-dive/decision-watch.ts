import type { Frame } from "./contract.js";
import { LiveObservation, type BackgroundDecision, type LivePicture } from "./live-observation.js";
import { samePicture, type DecodePicture } from "./same-picture.js";
import type { FrameNotice, ScreenFeed } from "./watch.js";

// A decision only consumes the session's pictures. Superseding a decision
// does not end the stream or confer the old observation's AX authority.
export class DecisionWatch {
  private readonly live: LiveObservation;
  private readonly owned: boolean;
  private unsubscribe?: () => void;
  private retired = false;
  private checked: number;

  get bound() { return !this.retired && !!this.unsubscribe; }

  constructor(
    private source: Frame,
    private image: string,
    private editor: boolean,
    feed: ScreenFeed,
    private active: () => boolean,
    private invalidate: (newer?: Pick<LivePicture, "generation" | "revision" | "captureTime">) => void,
    private decode?: DecodePicture,
    live?: LiveObservation,
    background?: BackgroundDecision,
  ) {
    this.owned = !live;
    this.live = live ?? new LiveObservation(feed, undefined, active);
    this.checked = source.captureTime ?? 0;
    // A native screenshot without the stream's clock cannot be compared
    // to video. Its original observation and native checks still apply.
    if (source.generation == null || !source.captureTime || !source.revision || source.capturedAt == null) {
      this.stop();
      return;
    }
    if (this.live.start(source, image, undefined, background))
      this.unsubscribe = this.live.subscribeReview(picture => this.compare(picture));
  }

  notice(n?: FrameNotice) {
    // Window lifecycle notices are also handled by the session directly.
    if (!this.retired && n?.generation === this.source.generation) this.live.notice(n);
  }

  private compare(picture?: LivePicture) {
    if (this.retired || !this.active()) return;
    if (picture && picture.pid === this.source.pid && picture.window === this.source.window &&
        picture.generation === this.source.generation && picture.revision >= (this.source.revision ?? 0) &&
        picture.captureTime >= this.checked) {
      if (picture.captureTime === this.checked || picture.image === this.image) {
        this.checked = picture.captureTime;
        return;
      }
      if (this.decode) {
        try {
          const a = this.decode(this.image), b = this.decode(picture.image);
          if (a && b && samePicture(a, b, this.editor)) {
            this.checked = picture.captureTime;
            return;
          }
        } catch {
          // A decode failure cannot prove that an older scene still applies.
        }
      }
    }
    const moving = this.live.motionBoundary();
    this.stop();
    // Distinguish useful new evidence from an unavailable or retired
    // presentation. Only the former can advance the same decision.
    const newer = picture && picture.pid === this.source.pid && picture.window === this.source.window &&
      picture.generation === this.source.generation && picture.captureTime > this.checked &&
      picture.revision > (this.source.revision ?? 0);
    const boundary = moving ?? (newer ? picture : undefined);
    this.invalidate(boundary && boundary.generation === this.source.generation &&
      boundary.captureTime > (this.source.captureTime ?? 0) && boundary.revision > (this.source.revision ?? 0)
      ? { generation: boundary.generation, revision: boundary.revision, captureTime: boundary.captureTime }
      : undefined);
  }

  async beforePublish() {
    if (this.retired || !this.active()) return;
    const picture = await this.live.flush();
    this.compare(picture);
    // A tolerant visual comparison may keep a pending plan alive. Only the
    // exact source pixels can independently confirm a completed transition.
    if (!this.retired && this.active() && picture?.image === this.image) return picture;
  }

  stop() {
    this.retired = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.owned) this.live.cancel();
  }
}

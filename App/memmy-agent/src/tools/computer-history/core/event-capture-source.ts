/** Each consumer owns a subscription and its persisted positions. */
export interface CaptureRange { from: string; through?: string }
export interface CaptureCheckpoint {
  streams: Array<{ id: string; file: string; size: number }>;
  running: boolean;
  /** A confirmed durable boundary with no known coverage gaps in the requested interval. */
  complete?: boolean;
  /** Completeness was evaluated for the requested interval, not the process lifetime. */
  rangeEvaluated?: boolean;
  /** The ordered boundary reached durable storage, independently of interval health. */
  boundaryConfirmed?: boolean;
  limitations: string[];
}
export interface EventCaptureSubscription {
  checkpoint(range?: CaptureRange): Promise<CaptureCheckpoint>;
  release(): Promise<void>;
}
export interface EventCaptureSource {
  acquireEventCapture(directory: string, consentedAt: number, endTime?: () => number): Promise<EventCaptureSubscription>;
}

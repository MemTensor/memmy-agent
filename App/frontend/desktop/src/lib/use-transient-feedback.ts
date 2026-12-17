import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";

export const TRANSIENT_FEEDBACK_MS = 1800;

/** Each operation gets a full display interval, even when its text is unchanged. */
export function useTransientFeedback<T>(durationMs = TRANSIENT_FEEDBACK_MS, initialValue: T | null = null): readonly [T | null, Dispatch<SetStateAction<T | null>>] {
  const [feedback, setFeedback] = useState<{ value: T | null; revision: number }>(() => ({ value: initialValue, revision: 0 }));
  const showFeedback = useCallback<Dispatch<SetStateAction<T | null>>>((next) => {
    setFeedback((current) => ({
      value: typeof next === "function" ? (next as (previous: T | null) => T | null)(current.value) : next,
      revision: current.revision + 1
    }));
  }, []);

  useEffect(() => {
    if (feedback.value === null) return;
    const timer = window.setTimeout(() => {
      setFeedback((current) => current.revision === feedback.revision
        ? { ...current, value: null }
        : current);
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [feedback, durationMs]);

  return [feedback.value, showFeedback];
}

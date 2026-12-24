import { usesSideDiveFullControl } from "./permission-policy.js";
import type { WindowWatch } from "./watch.js";

// Run only on explicit open. The real reader must return a decodable,
// current picture before the microphone, model or local recorder starts.
export async function checkDesktop(
  reader: Pick<WindowWatch, "permissions">,
  desktop: {
    next(signal: AbortSignal, trace: string): Promise<{ current(): boolean } | undefined>;
    reset(): void;
  },
  current: () => boolean,
) {
  try {
    const grants = await reader.permissions();
    if (!current()) return "cancelled";
    if (!grants?.screenRecording) return "unavailable";
    if (!grants.accessibility || (usesSideDiveFullControl() && (!grants.allApplications || !grants.postEventAccess))) return "control";
    const limit = AbortSignal.timeout(5000);
    const sample = await desktop.next(limit, "panel-open");
    if (!current()) return "cancelled";
    if (limit.aborted || !sample?.current()) return "unavailable";
    // Don't send, save or reuse a permission check as a task frame.
    desktop.reset();
    return "verified";
  } catch {
    return current() ? "unavailable" : "cancelled";
  }
}

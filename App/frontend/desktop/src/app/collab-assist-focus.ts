/**
 * Opens a specific assist on the board: when the executor picks an external Agent in the authorization
 * dialog, or opens the assist from a notification, the app switches to that project's board and expands
 * the detail of the assist on the right.
 *
 * Same approach as `taskPickerFor` in `collab-projects-store`: the writer only records a request and the
 * board consumes it when it reads it, so opening the board again later does not show it a second time.
 */
type Listener = () => void;

export interface AssistFocus {
  /** Cloud project id: the board uses it to tell whether the request belongs to the current project. */
  projectId: string;
  threadId: string;
}

let focus: AssistFocus | null = null;
const listeners = new Set<Listener>();

export function subscribeAssistFocus(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAssistFocus(): AssistFocus | null {
  return focus;
}

export function requestAssistFocus(next: AssistFocus): void {
  focus = next;
  for (const listener of listeners) listener();
}

export function consumeAssistFocus(): void {
  if (!focus) return;
  focus = null;
  for (const listener of listeners) listener();
}

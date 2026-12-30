/**
 * The execution note appended in the second step of the guide should not appear anywhere text can be read.
 *
 * The guide used to have the agent call `memmy-project assist ask`, and an execution note for the agent was appended
 * after that sentence when it was sent. The second step now has the guide send the request directly without composing
 * the note, but the entries already sent in the past still carry it: the note means nothing to a person — it consists
 * of command lines, arguments and instructions for the model such as "do not ask back first" — and it looks wrong
 * in one's own bubble, in a task summary, or in the read-only copy a member sees.
 *
 * The session record and the cloud copy keep the original text; it is removed only when displayed, so those older
 * entries become clean at the same time without waiting for the person to resend them.
 */

/** The openings of the note, matched per language: the sentence is followed by two newlines and then this part. */
const HINT_MARKERS = ["（执行提示：", "(Execution note:"];

/**
 * Removes the execution note at the end of the body, keeping only the sentence the person wrote (or the guide
 * prefilled).
 *
 * It truncates only when something precedes the marker: if the whole message is the note, an empty string is
 * returned and the caller draws no bubble. A marker in the middle also truncates at the marker — the note is always
 * appended last, and anything after it means the message was edited by hand, in which case keeping the second half
 * makes it easier to see what was written.
 */
export function withoutDemoGuideHint(text: string): string {
  if (!text) return text;
  let cut = -1;
  for (const marker of HINT_MARKERS) {
    const at = text.indexOf(marker);
    if (at >= 0 && (cut < 0 || at < cut)) cut = at;
  }
  if (cut < 0) return text;
  return text.slice(0, cut).trimEnd();
}

/**
 * Whether this message is nothing but the execution note (nothing is left after stripping it): such messages draw no
 * bubble.
 */
export function isOnlyDemoGuideHint(text: string): boolean {
  return text.trim().length > 0 && withoutDemoGuideHint(text).trim().length === 0;
}

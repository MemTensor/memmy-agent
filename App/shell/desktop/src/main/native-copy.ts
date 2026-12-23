/** Explicitly identifies model instructions, which must preserve their original semantics and cache prefix. */
export function agentInstruction<T extends string>(text: T): T { return text; }
/** Canonical evidence/report text is content, not translated interface controls. Preserve stored provenance. */
export function historyEvidence<T extends string>(text: T): T { return text; }
/** Localized input aliases identify existing OS/browser/data labels; translating them breaks recognition. */
export function recognitionText<T extends string>(text: T): T { return text; }

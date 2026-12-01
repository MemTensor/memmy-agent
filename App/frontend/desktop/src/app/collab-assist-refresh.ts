/**
 * Refresh the assist inbox immediately; the onboarding guide uses it to refresh requests, and the project
 * board uses it to reopen the authorization.
 */
let refresh: ((requestId?: string) => Promise<boolean>) | null = null;

export function registerAssistInboxRefresh(fn: typeof refresh): void {
  refresh = fn;
}

export function requestAssistInboxRefresh(): void {
  void refresh?.();
}

export async function requestAssistAuthorization(requestId: string): Promise<boolean> {
  return refresh?.(requestId) ?? false;
}

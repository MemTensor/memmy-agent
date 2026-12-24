import type { AppRoutePath } from "./routes.js";

const intentKey = "memmy.sideDive.permissionSetup";
const previousIntentKey = "memmy.skyDive.permissionSetup";
export function hasSideDive() {
  return typeof window !== "undefined" && window.memmy?.platform === "darwin" && !!window.memmy.sideDive;
}

// A signed-out BYOK workspace has its own local visit, separate from Memmy accounts.
const visitKey = (userId: string | null, prefix = "memmy.sideDive.visited.") =>
  prefix + (userId ? "account." + userId : "local");
const visitEvent = "memmy:side-dive-visited";
const temporaryVisits = new Set<string>();
export function hasVisitedSideDive(userId: string | null) {
  const key = visitKey(userId);
  if (temporaryVisits.has(key)) return true;
  try {
    return (localStorage.getItem(key) ?? localStorage.getItem(visitKey(userId, "memmy.skyDive.visited."))) === "1";
  } catch {
    return false;
  }
}
export function markSideDiveVisited(userId: string | null) {
  if (hasVisitedSideDive(userId)) return;
  const key = visitKey(userId);
  try {
    localStorage.setItem(key, "1");
  } catch {
    temporaryVisits.add(key);
  }
  window.dispatchEvent(new Event(visitEvent));
}
export function subscribeSideDiveVisits(changed: () => void) {
  window.addEventListener(visitEvent, changed);
  window.addEventListener("storage", changed);
  return () => {
    window.removeEventListener(visitEvent, changed);
    window.removeEventListener("storage", changed);
  };
}

// Login stays in the existing Memmy flow. Only a successful login initiated
// here can resume a cloud choice. Never save or redirect an unrelated login.
let cloudReturn: AppRoutePath | undefined;
export function resumeSideDiveCloud(next: AppRoutePath) {
  cloudReturn = next;
  return "/side-dive" as const;
}
export function pendingSideDiveCloud() {
  return cloudReturn;
}
export function clearSideDiveCloud() {
  cloudReturn = undefined;
}

// Record setup intent and process identity, never a grant. This uses the
// same restart mechanism as Computer History without starting that feature.
export function sideDiveRestart() {
  try {
    const raw = localStorage.getItem(intentKey) ?? localStorage.getItem(previousIntentKey);
    if (!raw) return;
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && "session" in value && typeof value.session === "string")
      return { session: value.session };
  } catch {
    /* Setup is also accessible from the menu. */
  }
}
export function rememberSideDiveRestart(session?: string) {
  try {
    if (session) localStorage.setItem(intentKey, JSON.stringify({ session }));
    else localStorage.removeItem(intentKey);
    localStorage.removeItem(previousIntentKey);
  } catch {
    /* No permission is assumed when storage is unavailable. */
  }
}

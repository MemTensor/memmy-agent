import type { AppRoutePath } from "./routes.js";

const intentKey = "memmy.skyDive.permissionSetup";
export function hasSkyDive() {
  return typeof window !== "undefined" && window.memmy?.platform === "darwin" && !!window.memmy.skyDive;
}

// A signed-out BYOK workspace has its own local visit, separate from Memmy accounts.
const visitKey = (userId: string | null) => "memmy.skyDive.visited." + (userId ? "account." + userId : "local");
const visitEvent = "memmy:sky-dive-visited";
const temporaryVisits = new Set<string>();
export function hasVisitedSkyDive(userId: string | null) {
  const key = visitKey(userId);
  if (temporaryVisits.has(key)) return true;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}
export function markSkyDiveVisited(userId: string | null) {
  if (hasVisitedSkyDive(userId)) return;
  const key = visitKey(userId);
  try {
    localStorage.setItem(key, "1");
  } catch {
    temporaryVisits.add(key);
  }
  window.dispatchEvent(new Event(visitEvent));
}
export function subscribeSkyDiveVisits(changed: () => void) {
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
export function resumeSkyDiveCloud(next: AppRoutePath) {
  cloudReturn = next;
  return "/sky-dive" as const;
}
export function pendingSkyDiveCloud() {
  return cloudReturn;
}
export function clearSkyDiveCloud() {
  cloudReturn = undefined;
}

// Record setup intent and process identity, never a grant. This uses the
// same restart mechanism as Computer History without starting that feature.
export function skyDiveRestart() {
  try {
    const raw = localStorage.getItem(intentKey);
    if (!raw) return;
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && "session" in value && typeof value.session === "string")
      return { session: value.session };
  } catch {
    /* Setup is also accessible from the menu. */
  }
}
export function rememberSkyDiveRestart(session?: string) {
  try {
    if (session) localStorage.setItem(intentKey, JSON.stringify({ session }));
    else localStorage.removeItem(intentKey);
  } catch {
    /* No permission is assumed when storage is unavailable. */
  }
}

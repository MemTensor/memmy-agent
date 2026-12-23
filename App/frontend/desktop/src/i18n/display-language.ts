import { resolveDisplayLanguage, type DesktopDisplayLanguage } from "@memmy/desktop-interface";

export function resolveDesktopDisplayLanguage(configuredLanguage?: string): DesktopDisplayLanguage {
  const desktop = typeof window === "undefined" ? undefined : window.memmy;
  const preferredLanguage = typeof navigator === "undefined"
    ? undefined
    : navigator.languages?.[0] ?? navigator.language;
  return resolveDisplayLanguage(
    configuredLanguage ?? desktop?.initialDisplayLanguage,
    desktop?.systemDisplayLanguage ?? preferredLanguage
  );
}

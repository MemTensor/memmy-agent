import type { useTranslation } from "../i18n/use-translation.js";
import { TEACH_MODE_PLUGIN_ID } from "./teach-mode-plugin.js";

/** Translator signature shared with `useTranslation().t`. */
type Translate = ReturnType<typeof useTranslation>["t"];

/**
 * The sentence a plugin starts a request with when the user has not typed one.
 *
 * A plugin command that hands its text to the Agent receives this sentence; a
 * command without an Agent skill takes its text as arguments instead and must
 * not get one. Office and Teach Mode describe their own scope, every other
 * plugin asks what to do with it.
 */
export function pluginStarterPrompt(id: string | undefined, name: string, t: Translate): string {
  if (id === "office") return t("plugins.ui.officeTryItPrompt");
  if (id === TEACH_MODE_PLUGIN_ID) return t("plugins.starter.teachMode");
  return t("plugins.starter.generic", { name });
}

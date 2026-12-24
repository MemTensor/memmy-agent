import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";

export const publicOrigins = {
  MEMMY_CLOUD_SERVICE: "https://api.memmy.cn",
  MEMMY_LEGAL_CN_BASE_URL: "https://memmy.cn",
  MEMMY_LEGAL_INTL_BASE_URL: "https://memmy.bot",
};

// Derive the same edition and login channel for Vite and Electron. Never
// forward unrelated settings from the checkout to the development app.
export function localSideDiveEdition(file, environment = process.env) {
  const settings = existsSync(file) ? parse(readFileSync(file)) : {};
  const edition = environment.MEMMY_APP_EDITION?.trim() || settings.MEMMY_APP_EDITION?.trim() || "intl";
  if (edition !== "cn" && edition !== "intl") {
    throw new Error("MEMMY_APP_EDITION must be cn or intl");
  }
  return { MEMMY_APP_EDITION: edition, MEMMY_ACCOUNT_CHANNEL: edition === "intl" ? "email" : "phone" };
}

// A source build can run without copying .env. Let Vite load configured
// origins itself so that its validation still catches invalid settings.
export function sourceBuildDefaults(file, environment = process.env) {
  const settings = existsSync(file) ? parse(readFileSync(file)) : {};
  const defaults = {};
  for (const [key, value] of Object.entries(publicOrigins)) {
    if (settings[key] === undefined && environment[key] === undefined) defaults[key] = value;
  }
  return defaults;
}

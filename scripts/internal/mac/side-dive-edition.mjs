import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";

// A Finder launch has no shell exports. Read only the edition from the
// project's .env and derive the same login channel for Vite and Electron.
export function localSideDiveEdition(file, environment = process.env) {
  const edition = environment.MEMMY_APP_EDITION?.trim() ||
    (existsSync(file) ? parse(readFileSync(file)).MEMMY_APP_EDITION?.trim() : "") || "cn";
  if (edition !== "cn" && edition !== "intl") {
    throw new Error("MEMMY_APP_EDITION must be cn or intl");
  }
  return { MEMMY_APP_EDITION: edition, MEMMY_ACCOUNT_CHANNEL: edition === "intl" ? "email" : "phone" };
}

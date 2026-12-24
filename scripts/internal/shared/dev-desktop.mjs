import { resolve } from "node:path";
import concurrently from "concurrently";
import { localSideDiveEdition, sourceBuildDefaults } from "../mac/side-dive-edition.mjs";

// Both child processes need the same region before Vite compiles the login page.
const file = resolve(import.meta.dirname, "../../../.env");
const env = { ...process.env, ...sourceBuildDefaults(file), ...localSideDiveEdition(file) };
const [renderer, desktop] = process.argv.slice(2);
const { result } = concurrently([
  { command: renderer, name: "renderer", prefixColor: "cyan", env },
  { command: desktop, name: "desktop", prefixColor: "magenta", env },
], { killOthersOn: ["failure", "success"] });
result.catch(() => { process.exitCode = 1; });

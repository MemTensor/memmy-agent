import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const shell = join(root, "App/shell/desktop");
const args = process.argv.slice(2);
if (process.platform !== "darwin") {
  const electron = createRequire(join(shell, "package.json"))("electron");
  const child = spawn(electron, ["dist/main/main.js", ...args], { cwd: shell, stdio: "inherit" });
  child.once("exit", code => { process.exitCode = code ?? 1; });
} else {
  const { launchMemmy } = await import("../mac/memmy-dev-app.mjs");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (env.MEMMY_SIDE_DIVE_LOCAL === "1" && env.MEMMY_DEV_PROFILE_DIR) {
    // Keep the signed app in its normal location. Only its child environment
    // uses the isolated home, just like the standalone SideDive launcher.
    env.MEMMY_SIDE_DIVE_ACCOUNT_HOME = env.HOME;
    env.HOME = join(env.MEMMY_DEV_PROFILE_DIR, "home");
    env.MEMMY_RENDERER_URL = "http://127.0.0.1:19000";
  }
  // dev-start builds this first. Also support the direct npm run dev:desktop entry.
  if (!env.MEMMY_DEV_COMPUTER_USE_BINARY) {
    const source = join(root, "App/native-computer-use/dist/Memmy Computer Use.app");
    execFileSync("/bin/bash", [join(root, "scripts/internal/mac/build-memmy-computer-use.sh"), source],
      { cwd: root, stdio: "inherit" });
    const { installDevComputerUse } = await import("../mac/install-dev-computer-use.mjs");
    env.MEMMY_DEV_COMPUTER_USE_BINARY = installDevComputerUse({ sourceApp: source });
  }
  launchMemmy({ env, args: [shell, ...args] });
}

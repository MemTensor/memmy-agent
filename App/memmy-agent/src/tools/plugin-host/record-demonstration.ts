import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_OBSERVATION_SETTINGS } from "../computer-history/mac/observation-settings.js";
import { run, recorderFailureMessage } from "../computer-history/mac/record-human-history.js";

/** A user-started demonstration owns its recording policy independently of History. */
export function runDemonstration(argv = process.argv) {
  return run(argv, () => DEFAULT_OBSERVATION_SETTINGS, true);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runDemonstration(process.argv);
  } catch (error) {
    console.error(recorderFailureMessage(error));
    process.exitCode = 1;
  }
}

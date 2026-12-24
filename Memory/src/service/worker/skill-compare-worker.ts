import { workerData, parentPort } from "node:worker_threads";
import { needsDisplayRefresh } from "../../algorithm/skill-presentation.js";
parentPort?.postMessage(needsDisplayRefresh(workerData.before, workerData.after));

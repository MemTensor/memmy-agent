import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MEMMY_COMPUTER_USE_APP, MEMMY_COMPUTER_USE_LEGACY_BUNDLE_ID, bundleManifest, verifyMemmyComputerUse } from './verify-memmy-computer-use.mjs';

const executableRelativePath = 'Contents/MacOS/MemmyComputerUse';
const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const defaultSource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../App/native-computer-use/dist', MEMMY_COMPUTER_USE_APP);

function readProcesses() {
  return execFileSync('/bin/ps', ['-axww', '-o', 'uid=,pid=,command='], {
    encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024,
  });
}

function helperProcesses(executable, snapshot) {
  const helpers = [];
  for (const line of snapshot.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const [, uid, pid, command] = match;
    if (command !== executable && !command.startsWith(`${executable} `)) continue;
    const agent = Number(uid) === process.getuid() && Number(pid) > 1
      && command.startsWith(`${executable} __memmy-computer-use-app-agent `);
    helpers.push({ pid: Number(pid), agent });
  }
  return helpers;
}

function ensureHelperStopped(executable, { stopDevAgents, snapshot, signal, log }) {
  const current = () => helperProcesses(executable, snapshot());
  const helpers = current();
  if (!helpers.length) return;
  // LaunchServices agents outlive dev-start. Leave live MCP clients and settings windows alone.
  if (!stopDevAgents || helpers.some(helper => !helper.agent)) {
    throw new Error('Memmy Computer Use is running. Quit it and stop dev-start before replacing it.');
  }
  log(`Stopping development Computer Use agents: ${helpers.map(helper => helper.pid).join(', ')}`);
  for (const { pid } of helpers) {
    try { signal(pid, 'SIGTERM'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  const deadline = performance.now() + 3000;
  while (current().length) {
    if (performance.now() >= deadline) throw new Error('Memmy Computer Use is still running. Refusing to replace it.');
    run('/bin/sleep', ['0.1']);
  }
}

function acquireLock(lock) {
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Another Computer Use installation is in progress');
    try { process.kill(pid, 0); }
    catch (probe) {
      if (probe.code === 'ESRCH') { fs.unlinkSync(lock); fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); return; }
    }
    throw new Error('Another Computer Use installation is in progress');
  }
}

/** Keep one stable development path so macOS grants target Memmy's own helper. */
export function installDevComputerUse({ sourceApp = defaultSource, destinationRoot = path.join(os.homedir(), 'Applications', 'Memmy Development'),
  register = app => run(lsregister, ['-f', app]), log = message => process.stderr.write(`${message}\n`),
  stopDevAgents = false, snapshot = readProcesses, signal = process.kill } = {}) {
  if (process.platform !== 'darwin') throw new Error('The development Computer Use helper requires macOS');
  const source = path.resolve(sourceApp), destination = path.resolve(destinationRoot, MEMMY_COMPUTER_USE_APP);
  if (source === destination) throw new Error('The source and destination must differ');
  const verify = app => verifyMemmyComputerUse(app, {
    expectedBundleIdentifier: MEMMY_COMPUTER_USE_LEGACY_BUNDLE_ID,
  });
  verify(source);
  const expected = JSON.stringify(bundleManifest(source));
  fs.mkdirSync(destinationRoot, { recursive: true });
  const lock = path.join(destinationRoot, '.ocu-install.lock');
  acquireLock(lock);
  let staging;
  try {
    let identical = false;
    try { verify(destination); identical = JSON.stringify(bundleManifest(destination)) === expected; } catch { /* Repair only this destination. */ }
    const executable = path.join(destination, executableRelativePath);
    if (!identical) {
      staging = fs.mkdtempSync(path.join(destinationRoot, '.ocu-install-'));
      const staged = path.join(staging, MEMMY_COMPUTER_USE_APP), backup = path.join(staging, 'previous.app');
      fs.cpSync(source, staged, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      verify(staged);
      if (JSON.stringify(bundleManifest(staged)) !== expected) throw new Error('Computer Use copy verification failed');
      ensureHelperStopped(executable, { stopDevAgents, snapshot, signal, log });
      if (fs.existsSync(destination)) fs.renameSync(destination, backup);
      try { fs.renameSync(staged, destination); }
      catch (error) { if (fs.existsSync(backup)) fs.renameSync(backup, destination); throw error; }
      log(`Installed Memmy Computer Use at ${destination}`);
    }
    register(destination);
    return executable;
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    fs.unlinkSync(lock);
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const stopDevAgents = args[0] === '--stop-dev-agents';
  if (stopDevAgents) args.shift();
  try { process.stdout.write(`${installDevComputerUse({ sourceApp: args[0], destinationRoot: args[1], stopDevAgents })}\n`); }
  catch (error) { process.stderr.write(`Computer Use installation failed: ${error.message}\n`); process.exitCode = 1; }
}

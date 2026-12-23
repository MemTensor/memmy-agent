import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { installDevComputerUse } from '../scripts/internal/mac/install-dev-computer-use.mjs';
import { desktop, developmentId, prepareMemmyApp } from '../scripts/internal/mac/memmy-dev-app.mjs';

const macOnly = { skip: process.platform !== 'darwin' };
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const plist = (app, key) => run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, path.join(app, 'Contents/Info.plist')]).trim();
const sign = (app) => run('/usr/bin/codesign', ['--force', '--sign', '-', app]);
const verify = (app) => run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
const signingDetails = (app) => {
  const result = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', '-r-', app], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stderr;
};

function fixture(t) {
  const root = fs.mkdtempSync('/private/tmp/ocu-dev-install-test-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'source package');
  const source = path.join(packageRoot, 'dist/Memmy Computer Use.app');
  fs.mkdirSync(path.join(source, 'Contents/MacOS'), { recursive: true });
  fs.mkdirSync(path.join(source, 'Contents/Resources'));
  // A real Mach-O fixture enables codesign verification without launching any app.
  fs.copyFileSync('/usr/bin/true', path.join(source, 'Contents/MacOS/MemmyComputerUse'));
  fs.writeFileSync(path.join(source, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>cn.memtensor.memmy.computeruse</string>
<key>CFBundleName</key><string>Memmy Computer Use</string>
<key>CFBundleDisplayName</key><string>Memmy Computer Use</string>
<key>CFBundleIconFile</key><string>MemmyComputerUse.icns</string>
<key>CFBundleExecutable</key><string>MemmyComputerUse</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>`);
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'first version');
  fs.copyFileSync(path.join(import.meta.dirname, '../App/shell/desktop/build/icon.icns'), path.join(source, 'Contents/Resources/MemmyComputerUse.icns'));
  sign(source);
  const destinationRoot = path.join(root, 'installed apps');
  const destination = path.join(destinationRoot, 'Memmy Computer Use.app');
  const registrations = [];
  const messages = [];
  const install = (overrides = {}) => installDevComputerUse({
    sourceApp: source, destinationRoot, snapshot: () => '', signal: () => assert.fail('unexpected signal'),
    register: (app) => registrations.push(app), log: (message) => messages.push(message), ...overrides,
  });
  return { root, source, destination, install, registrations, messages };
}

test('source launches reuse the same Memmy app and signature without embedding rebuildable code', macOnly, (t) => {
  const root = fs.mkdtempSync('/private/tmp/memmy-dev-owner-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = prepareMemmyApp(root);
  assert.equal(path.basename(app), 'Memmy.app');
  assert.equal(plist(app, 'CFBundleIdentifier'), developmentId);
  assert.equal(plist(app, 'CFBundleDisplayName'), 'Memmy');
  assert.equal(plist(app, 'CFBundleName'), 'Memmy');
  assert.ok(plist(app, 'NSMicrophoneUsageDescription'));
  const main = path.join(app, 'Contents/Resources/app/main.mjs');
  assert.ok(fs.readFileSync(main, 'utf8').includes(JSON.stringify(desktop)));
  const exe = path.join(app, 'Contents/MacOS/Electron');
  const original = [fs.statSync(exe).ino, hash(exe), hash(main)];
  assert.equal(prepareMemmyApp(root), app);
  assert.deepEqual([fs.statSync(exe).ino, hash(exe), hash(main)], original);
  run('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleDisplayName Other', path.join(app, 'Contents/Info.plist')]);
  sign(app);
  prepareMemmyApp(root);
  assert.equal(plist(app, 'CFBundleDisplayName'), 'Memmy');
  run('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleIdentifier com.example.other', path.join(app, 'Contents/Info.plist')]);
  assert.throws(() => prepareMemmyApp(root), /已存在其他应用/);
  assert.equal(plist(app, 'CFBundleIdentifier'), 'com.example.other');
});

test('dev installation preserves the internal helper and its native executable', macOnly, (t) => {
  const { source, destination, install, registrations } = fixture(t);
  const sourceHash = hash(path.join(source, 'Contents/MacOS/MemmyComputerUse'));
  assert.equal(install(), path.join(destination, 'Contents/MacOS/MemmyComputerUse'));
  assert.equal(plist(destination, 'CFBundleIdentifier'), 'cn.memtensor.memmy.computeruse');
  assert.equal(plist(destination, 'CFBundleDisplayName'), 'Memmy Computer Use');
  assert.equal(plist(destination, 'CFBundleName'), 'Memmy Computer Use');
  assert.equal(plist(destination, 'CFBundleIconFile'), 'MemmyComputerUse.icns');
  assert.match(signingDetails(destination), /^Identifier=cn\.memtensor\.memmy\.computeruse$/m);
  assert.equal(plist(source, 'CFBundleIdentifier'), 'cn.memtensor.memmy.computeruse');
  assert.equal(hash(path.join(source, 'Contents/MacOS/MemmyComputerUse')), sourceHash);
  assert.deepEqual(registrations, [destination]);
  verify(destination);
});

test('an unchanged rerun preserves the signed binary and its inode', macOnly, (t) => {
  const { install, registrations, destination } = fixture(t);
  const executable = install();
  const before = hash(executable);
  const inode = fs.statSync(executable).ino;
  const requirement = signingDetails(destination);
  assert.equal(install({ stopDevAgents: true, snapshot: () => assert.fail('unchanged helper should be left alone') }), executable);
  assert.equal(hash(executable), before);
  assert.equal(fs.statSync(executable).ino, inode);
  assert.equal(signingDetails(destination), requirement);
  assert.deepEqual(registrations, [destination, destination]);
});

test('a tampered resource is repaired even when executable and saved marker are unchanged', macOnly, (t) => {
  const { destination, install } = fixture(t);
  const executable = install();
  const binaryHash = hash(executable);
  const resource = path.join(destination, 'Contents/Resources/fixture.txt');
  fs.writeFileSync(resource, 'tampered');
  assert.throws(() => verify(destination));
  assert.equal(hash(executable), binaryHash);
  install();
  assert.equal(fs.readFileSync(resource, 'utf8'), 'first version');
  verify(destination);
});

test('a valid but changed destination bundle does not pass the marker cache', macOnly, (t) => {
  const { destination, install } = fixture(t);
  const executable = install();
  const before = hash(executable);
  run('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleVersion 999', path.join(destination, 'Contents/Info.plist')]);
  sign(destination);
  verify(destination);
  install();
  assert.equal(plist(destination, 'CFBundleVersion'), '1');
  assert.equal(hash(executable), before);
  verify(destination);
});

test('source updates preserve the published identity and signed contents', macOnly, (t) => {
  const { source, destination, install, messages } = fixture(t);
  install();
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'second version');
  sign(source);
  const signedSourceHash = hash(path.join(source, 'Contents/MacOS/MemmyComputerUse'));
  install();
  // Re-signing changes the Mach-O signature bytes, not the upstream source.
  assert.equal(hash(path.join(source, 'Contents/MacOS/MemmyComputerUse')), signedSourceHash);
  assert.equal(fs.readFileSync(path.join(destination, 'Contents/Resources/fixture.txt'), 'utf8'), 'second version');
  assert.equal(plist(destination, 'CFBundleIdentifier'), 'cn.memtensor.memmy.computeruse');
  assert.doesNotMatch(messages.join('\n'), /tccutil|reset/);
  verify(destination);
});

test('refuses a patched source identity', macOnly, (t) => {
  const { source, install } = fixture(t);
  run('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleIdentifier com.other.helper', path.join(source, 'Contents/Info.plist')]);
  sign(source);
  assert.throws(install, /CFBundleIdentifier/);
});

test('an unsigned source change fails without replacing the previous helper', macOnly, (t) => {
  const { source, install } = fixture(t);
  const executable = install();
  const before = hash(executable);
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'unsigned change');
  assert.throws(install);
  assert.equal(hash(executable), before);
});

const agentArgs = '__memmy-computer-use-app-agent /tmp/memmy-computer-use-agent.sock';

test('manual installation still refuses a running development agent', macOnly, (t) => {
  const { source, destination, install } = fixture(t);
  const executable = install();
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'new published version');
  sign(source);
  assert.throws(() => install({ snapshot: () => `${process.getuid()} 42 ${executable} ${agentArgs}` }), /running/);
  assert.equal(fs.readFileSync(path.join(destination, 'Contents/Resources/fixture.txt'), 'utf8'), 'first version');
  install();
  assert.equal(fs.readFileSync(path.join(destination, 'Contents/Resources/fixture.txt'), 'utf8'), 'new published version');
});

test('dev-start waits for all old agents at the target path and ignores other copies', macOnly, (t) => {
  const { source, destination, install } = fixture(t);
  const executable = install();
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'updated');
  sign(source);
  const uid = process.getuid();
  const unrelated = [
    `${uid} 11 /Applications/Memmy.app/Contents/MacOS/MemmyComputerUse ${agentArgs}`,
    `${uid} 12 ${executable}-other ${agentArgs}`,
    `${uid} 13 node inspect.js ${executable} ${agentArgs}`,
  ].join('\n');
  const first = `  ${uid}  41 ${executable} ${agentArgs}`;
  const second = `${uid} 42 ${executable} ${agentArgs}`;
  const snapshots = [[first, second, unrelated], [first, unrelated], [unrelated]];
  const signals = [];
  install({
    stopDevAgents: true,
    snapshot: () => snapshots.shift().join('\n'),
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (pid === 42) throw Object.assign(new Error('already exited'), { code: 'ESRCH' });
    },
  });
  assert.deepEqual(signals, [[41, 'SIGTERM'], [42, 'SIGTERM']]);
  assert.equal(snapshots.length, 0);
  assert.equal(fs.readFileSync(path.join(destination, 'Contents/Resources/fixture.txt'), 'utf8'), 'updated');
  verify(destination);
});

test('dev-start leaves all processes alone if another client or user is using the helper', macOnly, (t) => {
  const { source, destination, install } = fixture(t);
  const executable = install();
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'updated');
  sign(source);
  const uid = process.getuid();
  for (const busy of [`${uid} 12 ${executable} mcp`, `${uid} 13 ${executable}`, `${uid + 1} 14 ${executable} ${agentArgs}`]) {
    assert.throws(() => install({
      stopDevAgents: true, snapshot: () => `${uid} 11 ${executable} ${agentArgs}\n${busy}`,
    }), /running/);
  }
  assert.equal(fs.readFileSync(path.join(destination, 'Contents/Resources/fixture.txt'), 'utf8'), 'first version');
  verify(destination);
});

test('an agent that stays alive blocks replacement and releases the install lock', macOnly, (t) => {
  const { source, destination, install } = fixture(t);
  const executable = install();
  fs.writeFileSync(path.join(source, 'Contents/Resources/fixture.txt'), 'updated');
  sign(source);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => {
    elapsed += 3100;
    return elapsed;
  });
  const signals = [];
  assert.throws(() => install({
    stopDevAgents: true,
    snapshot: () => `${process.getuid()} 42 ${executable} ${agentArgs}`,
    signal: (pid, signal) => signals.push([pid, signal]),
  }), /still running/);
  assert.deepEqual(signals, [[42, 'SIGTERM']]);
  assert.equal(fs.readFileSync(path.join(destination, 'Contents/Resources/fixture.txt'), 'utf8'), 'first version');
  assert.deepEqual(fs.readdirSync(path.dirname(destination)), [path.basename(destination)]);
  verify(destination);
});

test('rejects a concurrent installation without removing its lock', macOnly, (t) => {
  const { destination, install } = fixture(t);
  install();
  const lock = path.join(path.dirname(destination), '.ocu-install.lock');
  fs.writeFileSync(lock, String(process.pid));
  assert.throws(install, /installation is in progress/);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
});

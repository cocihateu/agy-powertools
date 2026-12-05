import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startDesktopHost } from '../api/desktop-host.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import {
  HOST_WINDOWS_DIRECT_LAUNCHER_MARKER,
  HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
  createHostWindowsLauncher,
  hostWindowsDirectLauncherCliCommand,
  resolveHostWindowsExecutable
} from '../api/internal/host-launcher.mjs';

test('startDesktopHost enables opt-in autoAllow while keeping host-managed restrictions locked', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-desktop-host-autoallow-'));
  const savedEnv = {
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_USER_DATA_DIR: process.env.ANTIGRAVITY_USER_DATA_DIR,
    ANTIGRAVITY_CDP_PORT_FILE: process.env.ANTIGRAVITY_CDP_PORT_FILE
  };
  for (const key of Object.keys(savedEnv)) delete process.env[key];

  let runtime;
  t.after(async () => {
    try {
      await runtime?.close();
    } finally {
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  const profileDir = join(root, 'profile');
  const sessionDataDir = join(profileDir, 'Session Data');
  const appDataDir = join(profileDir, 'gemini', 'agy-lab');
  const dataDir = join(profileDir, 'powertools');
  mkdirSync(sessionDataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  runtime = await startDesktopHost({
    apiVersion: 1,
    profileDir,
    sessionDataDir,
    appDataDir,
    dataDir,
    env: { ...process.env },
    restart: () => {}
  });
  await runtime.ready;
  assert.equal(typeof runtime.check, 'function');
  await runtime.check();

  assert.equal(runtime.settings.get().autoAllow, false);

  const enabled = runtime.settings.set({
    autoAllow: true,
    autoAllowScope: 'session',
    autoAllowTurboOnly: false
  });
  assert.equal(enabled.autoAllow, true);
  assert.equal(enabled.autoAllowScope, 'session');
  assert.equal(enabled.autoAllowTurboOnly, false);

  const persisted = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(persisted.autoAllow, true);
  assert.equal(persisted.autoAllowScope, 'session');
  assert.equal(persisted.autoAllowTurboOnly, false);

  const afterReset = runtime.settings.reset();
  assert.equal(afterReset.autoAllow, false);
  assert.equal(afterReset.autoCheckUpdates, false);
  assert.equal(afterReset.updateChannel, 'stable');

  assert.throws(
    () => runtime.settings.set({ updateChannel: 'beta' }),
    /updateChannel is managed by the host/
  );
  for (const restrictedKey of ['multiAccount', 'autoCheckUpdates', 'autoInstallUpdates', 'externalSubagents', 'syncEnabled']) {
    assert.throws(
      () => runtime.settings.set({ [restrictedKey]: true }),
      new RegExp(`${restrictedKey} is managed by the host`)
    );
  }
});

test('createHostWindowsLauncher manages only host-specific .lnk, protects original shortcuts, and ignores maintenanceHome (mocked cross-platform)', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-host-win-launcher-mock-'));
  try {
    const home = join(root, 'real-home');
    const maintenanceHome = join(root, 'maintenance-home');
    const dataDir = join(root, 'data');
    const desktopDir = join(home, 'Desktop');
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const hostDir = join(root, "Host's Build");
    mkdirSync(hostDir, { recursive: true });
    const fakeHostExe = join(hostDir, 'Antigravity Lab.exe');
    const fakeOrigExe = join(hostDir, 'Antigravity.exe');
    const fakeNodeExe = join(hostDir, 'node.exe');
    writeFileSync(fakeHostExe, '');
    writeFileSync(fakeOrigExe, '');
    writeFileSync(fakeNodeExe, '');

    assert.equal(resolveHostWindowsExecutable(fakeOrigExe), '');
    assert.equal(resolveHostWindowsExecutable(fakeNodeExe), '');
    assert.equal(resolveHostWindowsExecutable(join(hostDir, 'missing.exe')), '');
    assert.equal(resolveHostWindowsExecutable('relative\\Antigravity Lab.exe'), '');
    assert.equal(resolveHostWindowsExecutable(fakeHostExe), fakeHostExe);
    assert.equal(hostWindowsDirectLauncherCliCommand(fakeHostExe), `"${fakeHostExe}" --remote-debugging-port=0`);

    const macLauncher = createHostWindowsLauncher({
      platform: 'darwin',
      execPath: fakeHostExe,
      home,
      dataDir,
      desktopDir
    });
    assert.equal(macLauncher.inspect().supported, false);
    assert.throws(() => macLauncher.create(), /only supported on Windows/);
    assert.throws(() => macLauncher.remove(), /only supported on Windows/);
    assert.equal(macLauncher.reveal().reason, 'not-win32');

    const badExeLauncher = createHostWindowsLauncher({
      platform: 'win32',
      execPath: fakeOrigExe,
      home,
      dataDir,
      desktopDir
    });
    assert.equal(badExeLauncher.inspect().supported, false);
    assert.throws(() => badExeLauncher.create(), /Current host executable is unavailable/);

    const siblingOriginalLnk = join(desktopDir, 'Antigravity (Powertools).lnk');
    writeFileSync(siblingOriginalLnk, 'original-antigravity-shortcut');

    const stateFile = join(dataDir, 'launcher-state.json');
    writeFileSync(stateFile, JSON.stringify({ customKeep: 42 }), 'utf8');

    const psCalls = [];
    const revealCalls = [];
    const launcher = createHostWindowsLauncher({
      platform: 'win32',
      execPath: fakeHostExe,
      home,
      env: {},
      dataDir,
      desktopDir,
      sandbox: true,
      runPowerShell(script, psEnv) {
        psCalls.push({ script, psEnv });
        mkdirSync(dirname(psEnv.AGY_HOST_LNK_PATH), { recursive: true });
        writeFileSync(
          psEnv.AGY_HOST_LNK_PATH,
          Buffer.from(
            `${psEnv.AGY_HOST_LNK_TARGET}\n${psEnv.AGY_HOST_LNK_ARGS}\n${psEnv.AGY_HOST_LNK_DESC}\n`,
            'utf16le'
          )
        );
        return psEnv.AGY_HOST_LNK_PATH;
      },
      spawnProcess(cmd, args, opts) {
        revealCalls.push({ cmd, args, opts });
        return { on() {}, unref() {} };
      }
    });

    const expectedShortcut = join(desktopDir, HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
    const initial = launcher.inspect({ home: maintenanceHome, sandbox: true });
    assert.equal(initial.supported, true);
    assert.equal(initial.exists, false);
    assert.equal(initial.managedByHost, true);
    assert.equal(initial.shortcutName, 'Antigravity Lab (Powertools).lnk');
    assert.equal(initial.shortcutPath, expectedShortcut);
    assert.equal(initial.cliCommand, `"${fakeHostExe}" --remote-debugging-port=0`);

    const created = launcher.create({ home: maintenanceHome, sandbox: true });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(created.exists, true);
    assert.equal(created.optIn, true);
    assert.equal(created.shortcutName, 'Antigravity Lab (Powertools).lnk');
    assert.equal(created.shortcutPath, expectedShortcut);
    assert.equal(created.windowStyle, 1);

    assert.equal(psCalls.length, 1);
    assert.equal(psCalls[0].script.includes("Host's Build"), false);
    assert.equal(psCalls[0].script.includes('$s.WindowStyle = 1'), true);
    assert.equal(psCalls[0].psEnv.AGY_HOST_LNK_PATH, expectedShortcut);
    assert.equal(psCalls[0].psEnv.AGY_HOST_LNK_TARGET, fakeHostExe);
    assert.equal(psCalls[0].psEnv.AGY_HOST_LNK_ARGS, '--remote-debugging-port=0');
    assert.equal(psCalls[0].psEnv.AGY_HOST_LNK_WORKDIR, hostDir);
    assert.equal(psCalls[0].psEnv.AGY_HOST_LNK_ICON, `${fakeHostExe},0`);
    assert.ok(psCalls[0].psEnv.AGY_HOST_LNK_DESC.includes(HOST_WINDOWS_DIRECT_LAUNCHER_MARKER));

    const inspected = launcher.inspect({ home: maintenanceHome, sandbox: true });
    assert.equal(inspected.exists, true);
    assert.equal(inspected.optIn, true);
    assert.equal(inspected.iconUpToDate, true);

    const revealed = launcher.reveal({ home: maintenanceHome, sandbox: true });
    assert.equal(revealed.ok, true);
    assert.equal(revealed.revealed, true);
    assert.equal(revealCalls.length, 1);
    assert.equal(revealCalls[0].cmd, 'explorer.exe');
    const expectedSelectPath = /^[a-zA-Z]:[\\/]/.test(expectedShortcut)
      ? expectedShortcut.replace(/\//g, '\\')
      : expectedShortcut;
    assert.deepEqual(revealCalls[0].args, [`/select,"${expectedSelectPath}"`]);

    const removed = launcher.remove({ home: maintenanceHome, sandbox: true });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(removed.exists, false);
    assert.equal(existsSync(expectedShortcut), false);
    assert.equal(readFileSync(siblingOriginalLnk, 'utf8'), 'original-antigravity-shortcut');

    const persistedState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(persistedState.customKeep, 42);
    assert.equal(persistedState.hostWindowsDirectLauncherOptIn, false);
    assert.deepEqual(persistedState.hostWindowsDirectLaunchers, []);

    // Unrecognized .lnk at destination refuses overwrite & removal
    writeFileSync(expectedShortcut, 'foreign-lnk-without-marker');
    assert.throws(() => launcher.create(), /Refusing to overwrite unrecognized shortcut/);
    assert.throws(() => launcher.remove(), /Refusing to remove unrecognized shortcut/);
    assert.equal(readFileSync(expectedShortcut, 'utf8'), 'foreign-lnk-without-marker');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createHostWindowsLauncher creates and verifies real .lnk via PowerShell on Windows', { skip: process.platform !== 'win32' }, () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agy-host-win-launcher-real-')));
  try {
    const desktopDir = join(root, 'Desktop');
    const dataDir = join(root, 'data');
    const hostDir = join(root, 'Antigravity Lab Native API');
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(hostDir, { recursive: true });

    const fakeHostExe = join(hostDir, 'Antigravity Lab.exe');
    writeFileSync(fakeHostExe, 'MZ');

    const launcher = createHostWindowsLauncher({
      platform: 'win32',
      execPath: fakeHostExe,
      home: root,
      dataDir,
      desktopDir,
      sandbox: true
    });

    assert.equal(launcher.inspect().exists, false);
    const created = launcher.create();
    assert.equal(created.ok, true);
    assert.equal(created.exists, true);
    assert.equal(existsSync(created.shortcutPath), true);
    assert.equal(launcher.inspect().exists, true);

    const readScript = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AGY_VERIFY_LNK)',
      '[pscustomobject]@{ TargetPath = $s.TargetPath; Arguments = $s.Arguments; WorkingDirectory = $s.WorkingDirectory; IconLocation = $s.IconLocation; WindowStyle = $s.WindowStyle; Description = $s.Description } | ConvertTo-Json -Compress'
    ].join('\n');
    const inspectOut = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', readScript], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, AGY_VERIFY_LNK: created.shortcutPath }
    });
    assert.equal(inspectOut.status, 0, inspectOut.stderr);
    const lnk = JSON.parse(inspectOut.stdout.trim());
    assert.equal(lnk.TargetPath.toLowerCase(), fakeHostExe.toLowerCase());
    assert.equal(lnk.Arguments, '--remote-debugging-port=0');
    assert.equal(lnk.WorkingDirectory.toLowerCase(), hostDir.toLowerCase());
    assert.equal(lnk.WindowStyle, 1);
    assert.ok(String(lnk.Description).includes(HOST_WINDOWS_DIRECT_LAUNCHER_MARKER));

    const removed = launcher.remove();
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(existsSync(created.shortcutPath), false);
    assert.equal(launcher.inspect().exists, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('matchLoopbackHub attaches non-matching root Hub titles and queues in-flight stop.check calls', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-loopback-hub-'));
  const portFile = join(root, 'DevToolsActivePort');
  const target = {
    id: 'hub-landing',
    type: 'page',
    title: 'AGY Lab Fork',
    url: 'https://127.0.0.1:54321/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/page/hub-landing'
  };

  let listRequests = 0;
  let holdSecondPoll = null;
  let secondPollStarted;
  const secondPollEntered = new Promise(resolve => { secondPollStarted = resolve; });
  let thirdPollSeen;
  const thirdPollArrived = new Promise(resolve => { thirdPollSeen = resolve; });

  const server = createServer((req, res) => {
    if (req.url !== '/json/list') {
      res.writeHead(404).end();
      return;
    }
    listRequests += 1;
    const reply = () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([target]));
    };
    if (holdSecondPoll && listRequests === 3) {
      thirdPollSeen();
      reply();
      return;
    }
    if (holdSecondPoll && listRequests === 2) {
      secondPollStarted();
      holdSecondPoll.then(reply);
      return;
    }
    reply();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  writeFileSync(portFile, `${port}\n`);

  const createMockConnector = counts => async () => {
    counts.connects += 1;
    return {
      socket: { addEventListener() {}, close() {} },
      onEvent() {},
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params?.expression?.includes('const isHub=')) {
          return { result: { value: { isHub: true, ua: 'Antigravity/2.38.0' } } };
        }
        return { result: { value: false } };
      }
    };
  };

  let defaultHost;
  let forkHost;
  t.after(async () => {
    await defaultHost?.().catch(() => {});
    await forkHost?.().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const defaultCounts = { connects: 0 };
  const defaultDir = join(root, 'default-data');
  mkdirSync(defaultDir, { recursive: true });
  defaultHost = startNativeIntegration({
    portFile,
    dataDir: defaultDir,
    wsl: false,
    parseSessionData: () => ({}),
    onStatus: () => {},
    discover: async () => ['sampleNativeName'],
    connect: createMockConnector(defaultCounts)
  });
  await defaultHost.ready;
  assert.equal(defaultCounts.connects, 0);
  await defaultHost();
  defaultHost = null;

  listRequests = 0;
  const forkCounts = { connects: 0 };
  const forkDir = join(root, 'fork-data');
  mkdirSync(forkDir, { recursive: true });
  forkHost = startNativeIntegration({
    portFile,
    dataDir: forkDir,
    matchLoopbackHub: true,
    wsl: false,
    parseSessionData: () => ({}),
    onStatus: () => {},
    discover: async () => ['sampleNativeName'],
    connect: createMockConnector(forkCounts)
  });
  await forkHost.ready;
  assert.equal(forkCounts.connects, 1);

  let releaseSecondPoll;
  holdSecondPoll = new Promise(resolve => { releaseSecondPoll = resolve; });
  const inFlightPoll = forkHost.check();
  await secondPollEntered;
  await forkHost.check();
  releaseSecondPoll();
  await inFlightPoll;
  await Promise.race([
    thirdPollArrived,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Expected queued follow-up poll')), 2000))
  ]);
  assert.equal(listRequests, 3);
});

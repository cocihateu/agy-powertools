import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startDesktopHost } from '../api/desktop-host.mjs';
import hostUpdate from '../api/host-update.cjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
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
    ANTIGRAVITY_CDP_PORT_FILE: process.env.ANTIGRAVITY_CDP_PORT_FILE,
    AGY_POWERTOOLS_DATA_DIR: process.env.AGY_POWERTOOLS_DATA_DIR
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
  assert.equal(afterReset.updateChannel, 'beta');
  assert.equal(runtime.settings.peek().updateChannel, 'beta');
  assert.equal(runtime.settings.peek().autoCheckUpdates, false);

  assert.throws(
    () => runtime.settings.set({ updateChannel: 'stable' }),
    /updateChannel is managed by the host/
  );
  const restored = runtime.settings.set({ syncEnabled: true, externalSubagents: true });
  assert.equal(restored.syncEnabled, true);
  assert.equal(restored.externalSubagents, true);
  const restoredFile = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(restoredFile.syncEnabled, true);
  assert.equal(restoredFile.externalSubagents, true);
  for (const restrictedKey of ['multiAccount', 'accountSwitcher', 'autoSwitchAccount', 'autoCheckUpdates', 'autoInstallUpdates', 'macAutoRelaunch']) {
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

async function waitForCondition(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}

function createMockConversationServer(t, { expectedToken, conversations }) {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const token = req.headers['x-antigravity-csrf-token'];
      if (token !== expectedToken) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'permission_denied' }));
        return;
      }
      const method = String(req.url || '').split('/').pop();
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      calls.push({ method, body });
      if (method === 'ListConversations') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ conversations: [...conversations.values()] }));
        return;
      }
      if (method === 'GetConversation') {
        const entry = conversations.get(body.conversationId);
        if (!entry) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(entry));
        return;
      }
      if (method === 'UpdateConversation') {
        const entry = conversations.get(body.conversationId);
        if (!entry) { res.writeHead(404).end(); return; }
        entry.annotations = { ...(entry.annotations || {}), ...(body.annotations || {}) };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(entry));
        return;
      }
      res.writeHead(404).end();
    });
  });
  return (async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections?.(); server.close(); });
    return { port: server.address().port, calls };
  })();
}

function createFakeCdpWsServer(t, { target, evalHandler }) {
  const sendWsText = (socket, payload) => {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    let header;
    if (data.length < 126) {
      header = Buffer.from([0x81, data.length]);
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    socket.write(Buffer.concat([header, data]));
  };
  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ ...target, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/${target.id}` }]));
      return;
    }
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let objSeq = 0;
    const objects = new Map();
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let payloadLen = buffer[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const raw = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
        buffer = buffer.subarray(offset + maskLen + payloadLen);
        if (mask) for (let i = 0; i < raw.length; i += 1) raw[i] ^= mask[i % 4];
        if (opcode === 0x08) { socket.end(); return; }
        if (opcode !== 0x01) continue;
        const msg = JSON.parse(raw.toString('utf8'));
        let result = {};
        if (msg.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main-frame' } } };
        else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'script-1' };
        else if (msg.method === 'Runtime.evaluate') {
          result = evalHandler(String(msg.params?.expression || ''));
          if (msg.params?.returnByValue === false && result?.result && Object.hasOwn(result.result, 'value')) {
            const objectId = `obj-${++objSeq}`;
            objects.set(objectId, result.result.value);
            result = { result: { objectId } };
          }
        } else if (msg.method === 'Runtime.callFunctionOn') {
          const targetObj = objects.get(msg.params?.objectId);
          const fn = new Function(`return (${msg.params?.functionDeclaration})`)();
          const args = Array.isArray(msg.params?.arguments) ? msg.params.arguments.map(a => a.value) : [];
          result = { result: { value: fn.apply(targetObj, args) } };
        } else if (msg.method === 'Runtime.releaseObject') {
          objects.delete(msg.params?.objectId);
          result = {};
        }
        sendWsText(socket, { id: msg.id, result });
      }
    });
  });
  return (async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections?.(); server.close(); });
    return { port: server.address().port };
  })();
}

test('startDesktopHost bridges ConversationService dynamically without leaking credentials into process.env', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-desktop-host-conv-'));
  const savedEnv = {
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_USER_DATA_DIR: process.env.ANTIGRAVITY_USER_DATA_DIR,
    ANTIGRAVITY_CDP_PORT_FILE: process.env.ANTIGRAVITY_CDP_PORT_FILE,
    AGY_POWERTOOLS_DATA_DIR: process.env.AGY_POWERTOOLS_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN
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

  const aiServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const prompt = String(payload?.messages?.at(-1)?.content || '');
      const translated = prompt.includes('Second') ? '第二个中文标题' : '第一个中文标题';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: translated }, finish_reason: 'stop' }] }));
    });
  });
  aiServer.listen(0, '127.0.0.1');
  await once(aiServer, 'listening');
  t.after(() => { aiServer.closeAllConnections?.(); aiServer.close(); });
  const aiPort = aiServer.address().port;

  const convs1 = new Map([
    ['conv-1', {
      id: 'conv-1',
      metadata: { createTime: new Date(Date.now() + 60_000).toISOString() },
      annotations: { title: 'First English Title' }
    }]
  ]);
  const convs2 = new Map([
    ['conv-2', {
      id: 'conv-2',
      metadata: { createTime: new Date(Date.now() + 60_000).toISOString() },
      annotations: { title: 'Second English Title' }
    }]
  ]);
  const svc1 = await createMockConversationServer(t, { expectedToken: 'csrf-one', conversations: convs1 });
  const svc2 = await createMockConversationServer(t, { expectedToken: 'csrf-two', conversations: convs2 });

  const profileDir = join(root, 'profile');
  const sessionDataDir = join(profileDir, 'Session Data');
  const appDataDir = join(profileDir, 'gemini', 'agy-lab');
  const dataDir = join(profileDir, 'powertools');
  mkdirSync(sessionDataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(join(dataDir, 'ai-providers.json'), JSON.stringify({
    version: 1,
    providers: [{
      id: 'local-ai',
      name: 'Local AI',
      protocol: 'openai',
      baseUrl: `http://127.0.0.1:${aiPort}/v1`,
      apiKey: '',
      models: ['mock-title']
    }]
  }));
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
    enabled: true,
    language: 'zh-CN',
    betaSidebarTitleTranslate: true,
    betaThinkingEngine: 'ai',
    betaAiTranslateModel: 'local-ai::mock-title'
  }));

  runtime = await startDesktopHost({
    apiVersion: 1,
    profileDir,
    sessionDataDir,
    appDataDir,
    dataDir,
    restart: () => {}
  });
  await runtime.ready;

  assert.equal(process.env.AGY_POWERTOOLS_DATA_DIR, dataDir);
  assert.equal(process.env.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(process.env.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(svc1.calls.length, 0);

  const bound1 = runtime.setConversationService({ address: `127.0.0.1:${svc1.port}`, csrfToken: 'csrf-one' });
  assert.deepEqual(bound1, { configured: true, address: `http://127.0.0.1:${svc1.port}` });
  assert.equal(process.env.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(process.env.ANTIGRAVITY_CSRF_TOKEN, undefined);

  await waitForCondition(() => convs1.get('conv-1').annotations.title === '第一个中文标题');
  const state1 = JSON.parse(readFileSync(join(dataDir, 'title-translate-state.json'), 'utf8'));
  assert.ok(state1.processed.some(item => item.id === 'conv-1' && item.translatedTitle === '第一个中文标题'));

  const bound2 = runtime.setConversationService({ address: `http://127.0.0.1:${svc2.port}`, csrfToken: 'csrf-two' });
  assert.deepEqual(bound2, { configured: true, address: `http://127.0.0.1:${svc2.port}` });
  await waitForCondition(() => {
    if (convs2.get('conv-2').annotations.title !== '第二个中文标题') return false;
    const saved = JSON.parse(readFileSync(join(dataDir, 'title-translate-state.json'), 'utf8'));
    return saved.processed.some(item => item.id === 'conv-2' && item.translatedTitle === '第二个中文标题');
  });
  const state2 = JSON.parse(readFileSync(join(dataDir, 'title-translate-state.json'), 'utf8'));
  assert.ok(state2.processed.some(item => item.id === 'conv-2' && item.translatedTitle === '第二个中文标题'));

  assert.deepEqual(runtime.setConversationService({}), { configured: false, address: '' });
  assert.equal(process.env.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(process.env.ANTIGRAVITY_CSRF_TOKEN, undefined);
});

test('startDesktopHost isolates native-components declaration cache inside host dataDir', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-desktop-host-cache-'));
  const savedEnv = {
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_USER_DATA_DIR: process.env.ANTIGRAVITY_USER_DATA_DIR,
    ANTIGRAVITY_CDP_PORT_FILE: process.env.ANTIGRAVITY_CDP_PORT_FILE,
    AGY_POWERTOOLS_DATA_DIR: process.env.AGY_POWERTOOLS_DATA_DIR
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

  const cdp = await createFakeCdpWsServer(t, {
    target: { id: 'hub-iso', type: 'page', title: 'AGY Lab Fork', url: 'https://127.0.0.1:1/' },
    evalHandler(expr) {
      if (expr.includes('const isHub=')) {
        return { result: { value: { isHub: true, ua: 'Antigravity/2.38.0' } } };
      }
      if (expr.includes('/main.js')) {
        return { result: { value: { status: 200, source: 'var HostIsolatedName = 1;', headers: { etag: '"iso-1"' } } } };
      }
      return { result: { value: false } };
    }
  });

  const profileDir = join(root, 'profile');
  const sessionDataDir = join(profileDir, 'Session Data');
  const appDataDir = join(profileDir, 'gemini', 'agy-lab');
  const dataDir = join(profileDir, 'powertools');
  mkdirSync(sessionDataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(sessionDataDir, 'DevToolsActivePort'), `${cdp.port}\n`);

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

  const cacheDir = join(dataDir, 'native-components');
  assert.equal(existsSync(cacheDir), true);
  const files = readdirSync(cacheDir).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const record = JSON.parse(readFileSync(join(cacheDir, files[0]), 'utf8'));
  assert.deepEqual(record.names, ['HostIsolatedName']);
});

test('startNativeIntegration uses userHome for Codex quota and custom getUpdateStatus for update.status', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-host-userhome-status-'));
  const maintenanceHome = join(root, 'maintenance-home');
  const realHome = join(root, 'real-home');
  const dataDir = join(root, 'data');
  const portFile = join(root, 'DevToolsActivePort');
  mkdirSync(maintenanceHome, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(portFile, '12399\n');

  const now = new Date();
  const realSessionsDir = join(
    realHome, '.codex', 'sessions',
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  );
  mkdirSync(realSessionsDir, { recursive: true });
  appendFileSync(join(realSessionsDir, 'rollout-userhome.jsonl'), JSON.stringify({
    timestamp: now.toISOString(),
    payload: { rate_limits: { limit_id: 'codex', primary: { window_minutes: 300, used_percent: 40 } } }
  }) + '\n');

  writeFileSync(join(dataDir, 'pending-native-update.json'), JSON.stringify({
    format: 1,
    version: '2.19.18-native.99'
  }));
  assert.deepEqual(
    hostUpdate.readPendingHostUpdateStatus({ dataDir, currentVersion: '2.19.18-native.8' }),
    { status: 'completed', version: '2.19.18-native.99', restartRequired: true }
  );
  assert.deepEqual(
    hostUpdate.readPendingHostUpdateStatus({ dataDir, currentVersion: '2.19.18-native.99' }),
    { status: 'idle' }
  );

  const origin = 'https://127.0.0.1:5099';
  const listeners = new Set();
  const replies = [];
  const client = {
    socket: { addEventListener() {}, close() {} },
    onEvent(fn) { listeners.add(fn); },
    async send(method, params = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('navigator.userAgent')) return { result: { value: { ua: 'Antigravity/2.38.0', isHub: true } } };
        if (expr.includes('globalThis.__agyPowertoolsReceive')) {
          const m = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
          if (m) replies.push({ id: Number(m[1]), payload: JSON.parse(m[2]) });
          return { result: { value: true } };
        }
        return { result: { value: false } };
      }
      return {};
    }
  };
  const rpc = async (id, body) => {
    await Promise.all([...listeners].map(fn => fn({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 10, payload: JSON.stringify({ id, ...body }) }
    })));
    return replies.find(r => r.id === id)?.payload;
  };

  t.mock.method(globalThis, 'fetch', async () => ({
    json: async () => [{ id: 'win-1', type: 'page', title: 'Antigravity', url: `${origin}/c/test`, webSocketDebuggerUrl: 'ws://127.0.0.1:12399/page/1' }]
  }));

  const cleanEnv = { ...process.env };
  delete cleanEnv.CODEX_HOME;

  const settings = createSettingsStore(dataDir);
  settings.set({ overviewQuota: true, overviewCodexQuota: true });

  const stop = startNativeIntegration({
    portFile,
    dataDir,
    home: maintenanceHome,
    userHome: realHome,
    env: cleanEnv,
    wsl: false,
    settings,
    parseSessionData: () => null,
    onStatus: () => {},
    discover: async () => ['sampleNativeName'],
    connect: async () => client,
    getUpdateStatus: (_home, currentVersion) => hostUpdate.readPendingHostUpdateStatus({ dataDir, currentVersion })
  });
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });

  await stop.ready;
  await Promise.all([...listeners].map(fn => fn({
    method: 'Runtime.executionContextCreated',
    params: { context: { id: 10, origin, auxData: { isDefault: true, frameId: 'main-frame' } } }
  })));

  const codexReply = await rpc(1, { method: 'codexQuota.read', force: true });
  assert.deepEqual(codexReply, { codexQuota: { fiveHour: { remainingFraction: 0.6, resetsAt: null } } });

  const updateReply = await rpc(2, { method: 'update.status' });
  assert.deepEqual(updateReply, { status: 'completed', version: '2.19.18-native.99', restartRequired: true });
});

// Host-owned accounts never expose or mutate credential storage from Powertools.
import { createHostAccountsStore } from '../api/internal/host-accounts.mjs';
function hostAccountsFixture(t, initial = [
  { email: 'one@example.com', current: true },
  { email: 'two@example.com', current: false }
]) {
  const directory = mkdtempSync(join(tmpdir(), 'agy-host-accounts-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let listing = { supported: true, accounts: structuredClone(initial) };
  let clock = 100_000;
  const calls = [];
  const failures = {};
  const api = {
    async list() { calls.push(['list']); if (failures.list) throw Error(failures.list); return structuredClone(listing); },
    async switchTo(email) {
      calls.push(['switchTo', email]); if (failures.switchTo) throw Error(failures.switchTo);
      listing.accounts.forEach(a => { a.current = a.email === email; });
      return structuredClone(listing);
    },
    async reloadActive(email) { calls.push(['reloadActive', email]); if (failures.reloadActive) throw Error(failures.reloadActive); return structuredClone(listing); },
    async remove(email) { calls.push(['remove', email]); if (failures.remove) throw Error(failures.remove); listing.accounts = listing.accounts.filter(a => a.email !== email); return structuredClone(listing); }
  };
  const store = createHostAccountsStore(directory, { hostAccounts: api, now: () => clock });
  return { directory, store, api, calls, failures, get listing() { return listing; }, set listing(value) { listing = value; }, advance(ms) { clock += ms; } };
}

test('host accounts list reconciles stable metadata ids and strict supported host-current quota attribution', async t => {
  const f = hostAccountsFixture(t);
  const first = await f.store.listAsync();
  assert.equal(first.vaultSupported, true);
  assert.match(first.accounts[0].id, /^acct-/);
  assert.equal(first.activeId, first.accounts[0].id);
  const oneId = first.accounts[0].id;
  f.store.renameAccount(oneId, 'Personal');
  let result = await f.store.syncActiveAsync({ email: 'ONE@example.com', name: 'One', groups: [{ displayName: 'Pro', buckets: [{ bucketId: 'weekly', remainingFraction: 0.4, resetTimeMs: 123 }] }] });
  assert.equal(result.canRecordQuota, true);
  assert.equal(result.confirmedQuotaEmail, 'one@example.com');
  assert.equal(f.store.canRecordQuota('one@example.com', { multiAccountEnabled: false }), true);
  assert.equal(f.store.canRecordQuota('two@example.com', { multiAccountEnabled: false }), true);
  assert.equal(f.store.canRecordQuota('two@example.com', { multiAccountEnabled: true }), false);
  result = await f.store.syncActiveAsync({ email: 'two@example.com', name: 'Wrong', groups: [] });
  assert.equal(result.canRecordQuota, false);
  assert.equal(result.credentialMismatch.credentialEmail, 'one@example.com');
  assert.equal(result.accounts[1].name, '');
  assert.equal(result.accounts[0].alias, 'Personal');
  assert.equal(result.accounts[0].groups[0].buckets[0].remainingFraction, 0.4);
  f.listing = { supported: false, reason: 'Unavailable', accounts: [] };
  result = await f.store.syncActiveAsync({ email: 'one@example.com' });
  assert.equal(result.canRecordQuota, false);
  assert.equal(result.vaultReason, 'Unavailable');
  assert.equal(result.accounts.length, 2);
  assert.equal(f.store.canRecordQuota('one@example.com', { multiAccountEnabled: false }), true);
  assert.equal(f.store.canRecordQuota('one@example.com'), false);
  f.listing = { supported: true, accounts: [{ email: 'one@example.com', current: true }, { email: 'two@example.com', current: true }] };
  assert.equal((await f.store.syncActiveAsync({ email: 'one@example.com' })).canRecordQuota, false);
  const reread = await f.store.listAsync();
  assert.equal(reread.accounts[0].id, oneId);
});

test('host accounts manual switches await matching desktop snapshot and preserve recovery across reconcile', async t => {
  const f = hostAccountsFixture(t);
  const initial = await f.store.listAsync();
  const [one, two] = initial.accounts;
  await f.store.syncActiveAsync({ email: one.email });
  assert.equal((await f.store.switchAccount(one.id)).unchanged, true);
  assert.equal(f.calls.filter(c => c[0] === 'switchTo').length, 0);
  let switched = await f.store.switchAccount(two.id, { auto: false, triggerRelaunch: false });
  assert.equal(switched.relaunching, true);
  assert.equal(switched.manualRestartRequired, false);
  assert.equal(switched.switchPending, true);
  assert.equal(switched.activeId, one.id);
  assert.equal(f.store.canRecordQuota(one.email), false);
  assert.equal((await f.store.listAsync()).activeId, one.id);
  assert.equal(f.store.previousWorkingAccount().id, one.id);
  let snapshot = await f.store.syncActiveAsync({ email: one.email });
  assert.equal(snapshot.pendingSwitchIgnored, true);
  assert.equal(snapshot.canRecordQuota, false);
  snapshot = await f.store.syncActiveAsync({ email: two.email });
  assert.equal(snapshot.manualSwitchConfirmed, true);
  assert.equal(snapshot.activeId, two.id);
  assert.equal(snapshot.canRecordQuota, true);
  assert.equal(snapshot.switchPending, undefined);
  assert.equal((await f.store.restorePreviousAccount('missing')).ok, false);
  switched = await f.store.restorePreviousAccount(one.id);
  assert.equal(switched.switchPending, true);
  assert.equal(f.calls.at(-1)[0], 'switchTo');
  await f.store.syncActiveAsync({ email: one.email });
  assert.equal(f.store.previousWorkingAccount().id, two.id);
});

test('host accounts pending mismatches settle for twenty seconds and then fail without quota', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  await f.store.switchAccount(two.id);
  f.advance(19_999);
  let result = await f.store.syncActiveAsync({ email: one.email });
  assert.equal(result.switchPending, true);
  f.advance(1);
  result = await f.store.syncActiveAsync({ email: one.email });
  assert.equal(result.canRecordQuota, false);
  assert.equal(result.switchMismatch.expectedEmail, two.email);
  assert.equal(result.switchPending, undefined);
  assert.equal(f.store.previousWorkingAccount().id, one.id);
  // Matching UI alone does not confirm if the host still reports the old account.
  await f.store.switchAccount(two.id);
  f.listing.accounts.forEach(a => { a.current = a.email === one.email; });
  result = await f.store.syncActiveAsync({ email: two.email });
  assert.equal(result.pendingSwitchIgnored, true);
  f.advance(20_000);
  assert.equal((await f.store.syncActiveAsync({ email: two.email })).canRecordQuota, false);
});

test('host accounts rejects disabled/missing accounts and handles host switch failures safely', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  f.store.setDisabled(two.id, true);
  await assert.rejects(f.store.switchAccount(two.id), /禁用/);
  await assert.rejects(f.store.switchAccount('missing'), /不存在/);
  assert.equal(f.calls.some(c => c[0] === 'switchTo'), false);
  f.store.setDisabled(two.id, false);
  f.failures.switchTo = 'Switch rejected';
  await assert.rejects(f.store.switchAccount(two.id), /Switch rejected/);
  assert.equal(f.store.list().switchPending, undefined);
  assert.equal(f.store.canRecordQuota(one.email), false);
  assert.equal(f.store.previousWorkingAccount().id, one.id);
  f.listing.supported = false;
  await assert.rejects(f.store.switchAccount(two.id), /unavailable/i);
  delete f.failures.switchTo;
  f.listing.supported = true;
  // Without a verified quota snapshot the current slot is not an unchanged success.
  await f.store.switchAccount(one.id);
  assert.equal(f.calls.at(-1)[0], 'switchTo');
});

test('host accounts prepareAdd only lists and cancel/no-change never reloads the host', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one] } = await f.store.listAsync();
  f.calls.length = 0;
  const prepared = await f.store.prepareAdd({ pendingAlias: 'New account' });
  assert.deepEqual(f.calls, [['list']]);
  assert.equal(prepared.backedUpId, one.id);
  assert.equal(prepared.relaunching, false);
  assert.equal(f.store.previousWorkingAccount().id, one.id);
  const cancelled = await f.store.completeAdd({ email: one.email, prevEmail: one.email });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.relaunching, false);
  assert.equal(cancelled.manualRestartRequired, false);
  assert.equal(f.calls.some(c => c[0] === 'reloadActive'), false);
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'accounts.json'), 'utf8')).pendingAlias, '');
});

test('host accounts completeAdd reloads OAuth current and preserves original aliases/recovery despite an intermediate list', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one] } = await f.store.listAsync();
  f.store.renameAccount(one.id, 'Original');
  await f.store.prepareAdd({ pendingAlias: 'Work' });
  f.listing.accounts.forEach(a => { a.current = false; });
  f.listing.accounts.push({ email: 'new@example.com', current: true, token: 'host-secret' });
  await f.store.listAsync(); // Reconciliation has already moved activeId.
  const result = await f.store.completeAdd({ email: 'new@example.com' });
  assert.equal(result.ok, true);
  assert.equal(result.account.alias, 'Work');
  assert.equal(result.activeId, one.id);
  assert.equal(result.switchPending, true);
  assert.equal(f.store.previousWorkingAccount().id, one.id);
  assert.deepEqual(f.calls.at(-1), ['reloadActive', 'new@example.com']);
  assert.equal(result.accounts.find(a => a.id === one.id).alias, 'Original');
  assert.equal((await f.store.syncActiveAsync({ email: 'new@example.com' })).manualSwitchConfirmed, true);
  assert.equal(readFileSync(join(f.directory, 'accounts.json'), 'utf8').includes('host-secret'), false);
});

test('host accounts completeAdd reload failures rollback pending and mismatched claims do not reload', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  await f.store.prepareAdd({ pendingAlias: 'New' });
  f.listing.accounts.forEach(a => { a.current = a.email === two.email; });
  await assert.rejects(f.store.completeAdd({ email: 'wrong@example.com', prevEmail: one.email }), /does not match/);
  assert.equal(f.calls.some(c => c[0] === 'reloadActive'), false);
  // Prepare from the original identity again.
  f.listing.accounts.forEach(a => { a.current = a.email === one.email; });
  await f.store.prepareAdd({ pendingAlias: 'New' });
  f.listing.accounts.forEach(a => { a.current = a.email === two.email; });
  f.failures.reloadActive = 'Reload failed';
  await assert.rejects(f.store.completeAdd({ email: two.email, prevEmail: one.email }), /Reload failed/);
  assert.equal(f.store.list().switchPending, undefined);
  assert.equal(f.store.canRecordQuota(two.email), false);
  assert.equal(f.store.previousWorkingAccount().id, one.id);
  assert.equal(f.store.list().accounts.find(a => a.id === two.id).alias, '');
  delete f.failures.reloadActive;
  f.api.reloadActive = async () => ({ supported: false, reason: 'Reload unavailable', accounts: [] });
  await assert.rejects(f.store.completeAdd({ email: two.email, prevEmail: one.email }), /Reload unavailable/);
  assert.equal(f.store.list().switchPending, undefined);
});

test('host accounts metadata is sanitized on read/write and reorder/rename/disable remain local', async t => {
  const f = hostAccountsFixture(t);
  writeFileSync(join(f.directory, 'accounts.json'), JSON.stringify({
    version: 2, activeId: 'legacy', token: 'root-secret', recoverySlot: { id: 'legacy', hash: 'credential-secret' },
    accounts: [{ id: 'legacy', email: 'one@example.com', alias: 'Personal', accessToken: 'token-secret', credHash: 'hash-secret', refreshHash: 'refresh-secret', hasCredential: true,
      avatarUrl: 'javascript:alert(1)', tier: { id: 'pro', name: 'Pro', token: 'tier-secret' },
      groups: [{ displayName: 'G', token: 'group-secret', buckets: [{ bucketId: 'weekly', remainingFraction: 2, resetTimeMs: 10, token: 'bucket-secret' }] }],
      availableModels: ['model', 'model'], syncedAtMs: 1 }, { id: 'preview-x', email: 'preview@example.com' }]
  }));
  const result = await f.store.listAsync();
  const [one, two] = result.accounts;
  assert.equal(one.id, 'legacy');
  assert.equal(one.avatarUrl, '');
  assert.equal(one.groups[0].buckets[0].remainingFraction, 1);
  assert.deepEqual(one.availableModels, ['model']);
  assert.equal(f.store.count(), 2);
  const callCount = f.calls.length;
  f.store.renameAccount(two.id, '  Alias  ');
  f.store.setDisabled(two.id, true);
  assert.equal(f.store.reorderAccounts([two.id, two.id, 'unknown']).accounts[0].id, two.id);
  assert.equal(f.calls.length, callCount);
  assert.throws(() => f.store.renameAccount('missing', 'x'), /不存在/);
  assert.throws(() => f.store.reorderAccounts('bad'), /无效/);
  const saved = readFileSync(join(f.directory, 'accounts.json'), 'utf8');
  assert.equal(/secret|credHash|refreshHash|accessToken|"token"/.test(saved), false);
  assert.equal(JSON.parse(saved).recoverySlot.id, one.id);
  assert.equal(JSON.parse(saved).accounts[0].alias, 'Alias');
});

test('host accounts removal delegates only noncurrent accounts and preserves state on rejection', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  await assert.rejects(f.store.removeAccount(one.id), /切换/);
  assert.equal(f.calls.some(c => c[0] === 'remove'), false);
  f.failures.remove = 'Remove failed';
  await assert.rejects(f.store.removeAccount(two.id), /Remove failed/);
  assert.equal(f.store.count(), 2);
  delete f.failures.remove;
  const result = await f.store.removeAccount(two.id);
  assert.equal(result.ok, true);
  assert.equal(result.accounts.length, 1);
  assert.deepEqual(f.calls.at(-1), ['remove', two.email]);
  await assert.rejects(f.store.removeAccount('missing'), /不存在/);
});

test('host accounts refresh reports host metadata and resets only stale inactive local quota buckets', async t => {
  const f = hostAccountsFixture(t, [{ email: 'one@example.com', current: true }, { email: 'two@example.com', needsRefresh: true, refreshError: 'Login required' }]);
  const { accounts: [one, two] } = await f.store.listAsync();
  let result = await f.store.refreshCredentialsAsync();
  assert.equal(result.checked, 2);
  assert.equal(result.valid, 1);
  assert.equal(result.invalid, 1);
  assert.equal((await f.store.refreshCredentials({ accountId: two.id })).account.needsRefresh, true);
  await assert.rejects(f.store.refreshCredentialsAsync({ accountId: 'missing' }), /不存在/);
  const file = join(f.directory, 'accounts.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  for (const account of raw.accounts) {
    account.syncedAtMs = 50;
    account.groups = [{ displayName: 'G', buckets: [
      { bucketId: 'expired', remainingFraction: 0.2, resetTimeMs: 99_999 },
      { bucketId: 'future', remainingFraction: 0.3, resetTimeMs: 200_000 },
      { bucketId: 'already-synced', remainingFraction: 0.4, resetTimeMs: 40 }
    ] }];
  }
  writeFileSync(file, JSON.stringify(raw));
  result = f.store.refreshLocalQuotas();
  assert.equal(result.updatedBuckets, 1);
  assert.equal(result.accounts.find(a => a.id === one.id).groups[0].buckets[0].remainingFraction, 0.2);
  assert.deepEqual(result.accounts.find(a => a.id === two.id).groups[0].buckets.map(b => b.remainingFraction), [1, 0.3, 0.4]);
  assert.throws(() => f.store.refreshLocalQuotas({ accountId: 'missing' }), /不存在/);
  f.failures.list = 'Host list failed';
  await assert.rejects(f.store.listAsync(), /Host list failed/);
  assert.equal(f.store.canRecordQuota(one.email), false);
});


test('host accounts preserves absent historical metadata and counts missing credentials invalid', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  f.store.renameAccount(two.id, 'Historical');
  await f.store.switchAccount(two.id);
  await f.store.syncActiveAsync({ email: two.email, groups: [{ displayName: 'History', buckets: [{ bucketId: 'weekly', remainingFraction: 0.25 }] }] });
  f.listing.accounts = [{ email: one.email, current: true }];
  const result = await f.store.listAsync();
  assert.equal(result.accounts.length, 2);
  const missing = result.accounts.find(a => a.id === two.id);
  assert.equal(missing.alias, 'Historical');
  assert.equal(missing.groups[0].buckets[0].remainingFraction, 0.25);
  assert.equal(missing.hasCredential, false);
  const refresh = await f.store.refreshCredentialsAsync();
  assert.equal(refresh.checked, 2);
  assert.equal(refresh.invalid, 1);
  await assert.rejects(f.store.switchAccount(two.id), /unavailable/);
  f.listing.accounts.push({ email: two.email, current: false });
  assert.equal((await f.store.listAsync()).accounts.find(a => a.id === two.id).hasCredential, true);
});

test('host accounts add accepts optional reload and honors no-relaunch without dangling pending switch', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  await f.store.prepareAdd({ pendingAlias: 'No restart' });
  f.listing.accounts.forEach(a => { a.current = a.email === two.email; });
  let result = await f.store.completeAdd({ email: two.email, prevEmail: one.email, triggerRelaunch: false });
  assert.equal(result.ok, true);
  assert.equal(result.relaunching, false);
  assert.equal(result.manualRestartRequired, false);
  assert.equal(result.switchPending, undefined);
  assert.equal(result.activeId, two.id);
  assert.equal(f.calls.some(c => c[0] === 'reloadActive'), false);
  await f.store.syncActiveAsync({ email: two.email });
  await f.store.prepareAdd();
  f.listing.accounts.forEach(a => { a.current = a.email === one.email; });
  delete f.api.reloadActive;
  result = await f.store.completeAdd({ email: one.email, prevEmail: two.email });
  assert.equal(result.ok, true);
  assert.equal(result.relaunching, false);
  assert.equal(result.manualRestartRequired, false);
  assert.equal(result.switchPending, undefined);
  assert.equal(result.activeId, one.id);
});

test('host accounts add throws when UI claims a new login but host is still previous', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  await f.store.prepareAdd();
  await assert.rejects(f.store.completeAdd({ email: two.email, prevEmail: one.email }), /does not match/);
  assert.equal(f.calls.some(c => c[0] === 'reloadActive'), false);
  assert.equal(f.store.list().switchPending, undefined);
});

test('host accounts recovery bypasses unchanged shortcut and mutations accept omitted-list results', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  await f.store.prepareAdd(); // Establish a recovery slot for the current account.
  await f.store.syncActiveAsync({ email: one.email });
  f.api.switchTo = async email => { f.calls.push(['switchTo', email]); return { ok: true }; };
  let result = await f.store.restorePreviousAccount(one.id);
  assert.equal(f.calls.at(-1)[0], 'switchTo');
  assert.equal(result.switchPending, true);
  assert.equal(result.vaultSupported, true);
  assert.equal(result.accounts.length, 2);
  await f.store.syncActiveAsync({ email: one.email });
  await f.store.prepareAdd({ pendingAlias: 'Reload fallback' });
  f.listing.accounts.forEach(a => { a.current = a.email === two.email; });
  f.api.reloadActive = async email => { f.calls.push(['reloadActive', email]); return { ok: true }; };
  result = await f.store.completeAdd({ email: two.email, prevEmail: one.email });
  assert.equal(result.ok, true);
  assert.equal(result.vaultSupported, true);
  assert.equal(result.accounts.length, 2);
  assert.equal(result.account.alias, 'Reload fallback');
  await f.store.syncActiveAsync({ email: two.email });
  f.api.remove = async email => { f.calls.push(['remove', email]); f.listing.accounts = f.listing.accounts.filter(a => a.email !== email); return { ok: true }; };
  result = await f.store.removeAccount(one.id);
  assert.equal(result.ok, true);
  assert.equal(result.vaultSupported, true);
  assert.equal(result.accounts.length, 1);
});


import { hostCapabilities } from '../api/desktop-host.mjs';
import { nativeSource } from '../lib/native-host.mjs';

test('startDesktopHost advertises account capability and unlocks upstream account settings with an adapter', async t => {
  const f = hostAccountsFixture(t);
  const envKeys = ['ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_USER_DATA_DIR', 'ANTIGRAVITY_CDP_PORT_FILE', 'AGY_POWERTOOLS_DATA_DIR'];
  const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  envKeys.forEach(key => { delete process.env[key]; });
  const profileDir = join(f.directory, 'profile');
  const sessionDataDir = join(profileDir, 'Session Data');
  const appDataDir = join(profileDir, 'gemini', 'agy-lab');
  const dataDir = join(profileDir, 'powertools');
  mkdirSync(sessionDataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  let runtime;
  t.after(async () => {
    try { await runtime?.close(); }
    finally { for (const key of envKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } }
  });
  assert.deepEqual(hostCapabilities, { accounts: true, conversationService: true });
  assert.equal(Object.isFrozen(hostCapabilities), true);
  runtime = await startDesktopHost({ apiVersion: 1, profileDir, sessionDataDir, appDataDir, dataDir, accounts: f.api, restart() {}, env: { ...process.env } });
  await runtime.ready;
  const enabled = runtime.settings.set({ multiAccount: true, accountSwitcher: true, autoSwitchAccount: true });
  assert.equal(enabled.multiAccount, true);
  assert.equal(enabled.accountSwitcher, true);
  assert.equal(enabled.autoSwitchAccount, true);
  const restored = runtime.settings.set({ syncEnabled: true, externalSubagents: true });
  assert.equal(restored.syncEnabled, true);
  assert.equal(restored.externalSubagents, true);
  for (const key of ['autoCheckUpdates', 'autoInstallUpdates', 'macAutoRelaunch']) {
    assert.throws(() => runtime.settings.set({ [key]: true }), new RegExp(`${key} is managed by the host`));
  }
  assert.throws(() => runtime.settings.set({ updateChannel: 'stable' }), /updateChannel is managed by the host/);
  const persisted = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(persisted.multiAccount, true);
  assert.equal(persisted.accountSwitcher, true);
  assert.equal(persisted.autoSwitchAccount, true);
  assert.equal(persisted.syncEnabled, true);
  assert.equal(persisted.externalSubagents, true);
});

test('startDesktopHost rejects invalid account adapters before creating profile or maintenance directories', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-invalid-host-accounts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profileDir = join(root, 'not-created-profile');
  const dataDir = join(root, 'not-created-data');
  const base = { apiVersion: 1, profileDir, dataDir, sessionDataDir: join(profileDir, 'Session Data'), appDataDir: join(profileDir, 'gemini', 'agy-lab'), restart() {}, env: {} };
  for (const accounts of [null, {}, { list() {} }, { list() {}, switchTo() {} }, { list() {}, switchTo() {}, remove() {}, reloadActive: true }]) {
    await assert.rejects(startDesktopHost({ ...base, accounts }), /Invalid desktop host accounts adapter/);
    assert.equal(existsSync(profileDir), false);
    assert.equal(existsSync(dataDir), false);
  }
});

test('nativeSource emits supplied host managed settings and standalone source defaults to no restrictions', t => {
  const f = hostAccountsFixture(t);
  const settingsObj = createSettingsStore(f.directory).get();
  const managed = ['autoSwitchAccount', 'syncEnabled', 'externalSubagents', 'autoCheckUpdates', 'updateChannel'];
  const source = nativeSource('https://127.0.0.1:5099', [], { dataDir: f.directory, settingsObj, hostManagedSettings: managed });
  const match = source.match(/globalThis\.__agyHostManagedSettings=(\[[^\n]*?\]);/);
  assert.ok(match);
  assert.deepEqual(JSON.parse(match[1]), managed);
  const standalone = nativeSource('https://127.0.0.1:5099', [], { dataDir: f.directory, settingsObj });
  assert.ok(standalone.includes('globalThis.__agyHostManagedSettings=[];'));
});

test('native panels hide host-managed settings sections and automatic toolbar controls without removing manual accounts', () => {
  const source = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  assert.ok(source.includes('const isHostManaged=key=>Array.isArray(globalThis.__agyHostManagedSettings)'));
  assert.ok(source.includes("if(sec.id==='system-sync'&&isHostManaged('syncEnabled'))continue;"));
  assert.ok(source.includes('const availableItems=sec.items.filter(it=>!isHostManaged(it.id)'));
  assert.ok(source.includes('trimmedQuery?availableItems.filter(it=>matchesSearch(it.search)):availableItems'));
  assert.ok(source.includes("!isHostManaged('autoSwitchAccount')&&h('div',{className:'pt-acct-autoswitch'"));
  assert.ok(source.includes("id:'accountSwitcher'"));
  assert.ok(source.includes("id:'multiAccount'"));
});


test('host accounts automatic switches persist cooldown and confirm without manual-switch flags', async t => {
  const f = hostAccountsFixture(t);
  f.advance(20_000);
  const { accounts: [one, two] } = await f.store.listAsync();
  const switched = await f.store.switchAccount(two.id, { auto: true });
  assert.equal(switched.relaunching, true);
  assert.equal(switched.lastAutoSwitchAtMs, 120_000);
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'accounts.json'), 'utf8')).pendingSwitch.manual, false);
  assert.equal(f.store.canRecordQuota(two.email), false);
  const confirmed = await f.store.syncActiveAsync({ email: two.email });
  assert.equal(confirmed.canRecordQuota, true);
  assert.equal(confirmed.manualSwitchConfirmed, undefined);
  assert.equal(f.store.pickAutoSwitch().cooldownRemainingMs, 120_000);
  const restarted = createHostAccountsStore(f.directory, { hostAccounts: f.api, now: () => 120_001 });
  assert.equal(restarted.list().lastAutoSwitchAtMs, 120_000);
  assert.equal(restarted.pickAutoSwitch().cooldownRemainingMs, 119_999);
  const calls = f.calls.filter(c => c[0] === 'switchTo').length;
  await assert.rejects(restarted.switchAccount(one.id, { auto: true }), /冷却/);
  assert.equal(f.calls.filter(c => c[0] === 'switchTo').length, calls);
  // Manual switches are not constrained by, and do not alter, auto cooldown.
  await f.store.switchAccount(one.id, { auto: false });
  await f.store.syncActiveAsync({ email: one.email });
  assert.equal(f.store.list().lastAutoSwitchAtMs, 120_000);
  f.advance(119_999);
  await assert.rejects(f.store.switchAccount(two.id, { auto: true }), /冷却/);
  f.advance(1);
  assert.equal((await f.store.switchAccount(two.id, { auto: true })).lastAutoSwitchAtMs, 240_000);
});

test('host accounts failed automatic switches do not consume cooldown or weaken strict quota checks', async t => {
  const f = hostAccountsFixture(t);
  const { accounts: [one, two] } = await f.store.listAsync();
  f.failures.switchTo = 'Auto switch failed';
  await assert.rejects(f.store.switchAccount(two.id, { auto: true }), /Auto switch failed/);
  assert.equal(f.store.list().lastAutoSwitchAtMs, 0);
  assert.equal(f.store.list().switchPending, undefined);
  assert.equal(f.store.canRecordQuota(two.email), false);
  delete f.failures.switchTo;
  const result = await f.store.switchAccount(two.id, { auto: true });
  assert.equal(result.lastAutoSwitchAtMs, 100_000);
  assert.equal((await f.store.syncActiveAsync({ email: one.email })).canRecordQuota, false);
  assert.equal((await f.store.syncActiveAsync({ email: two.email })).canRecordQuota, true);
});

test('host accounts auto candidates use upstream quota group ranking and exclude disabled or missing credentials', async t => {
  const f = hostAccountsFixture(t, [
    { email: 'current@example.com', current: true },
    { email: 'gemini@example.com' },
    { email: 'claude@example.com' },
    { email: 'disabled@example.com' },
    { email: 'missing@example.com' },
    { email: 'depleted@example.com' }
  ]);
  f.advance(20_000);
  await f.store.listAsync();
  const file = join(f.directory, 'accounts.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  for (const account of raw.accounts) {
    const gemini = account.email.startsWith('gemini') ? 0.9 : account.email.startsWith('claude') ? 0.2 : account.email.startsWith('depleted') ? 0.05 : 1;
    const claude = account.email.startsWith('claude') ? 0.9 : account.email.startsWith('gemini') ? 0.2 : account.email.startsWith('depleted') ? 0.05 : 1;
    account.groups = [
      { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', remainingFraction: gemini }] },
      { displayName: 'Claude', buckets: [{ bucketId: 'claude-5h', remainingFraction: claude }] }
    ];
    if (account.email.startsWith('disabled')) account.disabled = true;
    account.secretToken = 'never-public';
  }
  writeFileSync(file, JSON.stringify(raw));
  f.listing.accounts = f.listing.accounts.filter(a => a.email !== 'missing@example.com');
  await f.store.listAsync();
  const gemini = f.store.pickAutoSwitch('', { autoSwitchQuotaGroup: 'gemini' });
  assert.equal(gemini.candidate.email, 'gemini@example.com');
  assert.deepEqual(gemini.candidates.map(a => a.email), ['gemini@example.com', 'claude@example.com']);
  assert.equal(gemini.cooldownRemainingMs, 0);
  assert.equal(f.store.pickAutoSwitch('', { autoSwitchQuotaGroup: 'claude' }).candidate.email, 'claude@example.com');
  assert.equal(f.store.pickAutoSwitch('gemini', { activeModel: 'Claude Sonnet', autoSwitchQuotaGroup: 'active' }).candidate.email, 'claude@example.com');
  assert.equal(JSON.stringify(gemini).includes('secretToken'), false);
  gemini.candidate.alias = 'Mutated copy';
  assert.notEqual(f.store.list().accounts.find(a => a.email === 'gemini@example.com').alias, 'Mutated copy');
});


test('host accounts single-account quota fallback works before identity synchronization', t => {
  const f = hostAccountsFixture(t);
  assert.equal(f.store.canRecordQuota('one@example.com', { multiAccountEnabled: false }), true);
  assert.equal(f.store.canRecordQuota('one@example.com'), false);
});

test('host accounts stale pending expires for switch, recovery and add without bypassing live pending', async t => {
  for (const operation of ['switch', 'restore', 'add']) {
    const f = hostAccountsFixture(t);
    const { accounts: [one, two] } = await f.store.listAsync();
    await f.store.syncActiveAsync({ email: one.email });
    const first = await f.store.switchAccount(two.id);
    assert.equal(first.account.lastUsedAtMs, 100_000);
    const invoke = () => operation === 'switch' ? f.store.switchAccount(one.id)
      : operation === 'restore' ? f.store.restorePreviousAccount(one.id) : f.store.prepareAdd({ pendingAlias: 'New' });
    await assert.rejects(invoke(), /正在切换账号/);
    f.advance(20_000);
    const result = await invoke();
    assert.equal(result.ok, true);
    if (operation === 'add') assert.equal(result.switchPending, undefined);
    else assert.equal(result.account.lastUsedAtMs, 120_000);
  }
});

test('host accounts non-reload add selects new account without leaving pending switch', async t => {
  for (const optionalReload of [true, false]) {
    const f = hostAccountsFixture(t);
    const { accounts: [one, two] } = await f.store.listAsync();
    await f.store.prepareAdd({ pendingAlias: 'New account' });
    f.listing.accounts.forEach(a => { a.current = a.email === two.email; });
    if (!optionalReload) delete f.api.reloadActive;
    f.advance(50);
    const added = await f.store.completeAdd({ email: two.email, prevEmail: one.email, triggerRelaunch: optionalReload ? false : true });
    assert.equal(added.relaunching, false);
    assert.equal(added.switchPending, undefined);
    assert.equal(added.activeId, two.id);
    assert.equal(added.account.lastUsedAtMs, 100_050);
    assert.equal(added.account.alias, 'New account');
    assert.equal(f.calls.some(c => c[0] === 'reloadActive'), false);
  }
});


test('host accounts completeAdd accepts verified host ahead of old UI but rejects genuine mismatches', async t => {
  for (const uiLag of ['one@example.com', '']) {
    const f = hostAccountsFixture(t);
    const { accounts: [one, two] } = await f.store.listAsync();
    await f.store.prepareAdd({ pendingAlias: 'Work' });
    f.listing.accounts.forEach(a => { a.current = a.email === two.email; });
    const added = await f.store.completeAdd({ email: uiLag, prevEmail: one.email });
    assert.equal(added.ok, true);
    assert.equal(added.account.email, two.email);
    assert.equal(added.account.alias, 'Work');
    assert.equal(f.store.previousWorkingAccount().id, one.id);
    assert.deepEqual(f.calls.find(c => c[0] === 'reloadActive'), ['reloadActive', two.email]);
  }
  for (const current of ['one@example.com', 'three@example.com']) {
    const f = hostAccountsFixture(t, [{ email: 'one@example.com', current: true }, { email: 'two@example.com' }, { email: 'three@example.com' }]);
    await f.store.prepareAdd();
    f.listing.accounts.forEach(a => { a.current = a.email === current; });
    await assert.rejects(f.store.completeAdd({ email: 'two@example.com', prevEmail: 'one@example.com' }), /does not match/);
    assert.equal(f.calls.some(c => c[0] === 'reloadActive'), false);
  }
});

import { createExternalAgentService } from '../lib/external-agent.mjs';
test('host external agents forward isolated dataDir and real user home through API and Codex discovery', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-host-external-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'profile', 'powertools'), home = join(root, 'user-home'), cwd = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true }); mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ enabled: true, externalSubagents: true }));
  const env = { ANTIGRAVITY_APP_DATA_DIR: join(root, 'profile', 'gemini', 'agy-lab') };
  const provider = { id: 'p', name: 'Test', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'test', models: ['m'] };
  const providerStore = { list: () => [provider], get: () => provider,
    resolveModel: () => ({ ok: true, provider, protocol: 'openai', baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: 'm' }),
    resolveModelAsync: async () => ({ ok: true, provider, protocol: 'openai', baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: 'm' }) };
  const calls = [];
  const service = createExternalAgentService({ dataDir, home, env, providerStore,
    listCodexModelsFn: async options => { calls.push(['codex', options]); return { available: false, models: [] }; },
    completeAgentTurnFn: async options => { calls.push(['agent', options]); return { ok: true, text: 'Done', toolCalls: [], usage: { inputTokens: 10, outputTokens: 2 } }; } });
  assert.equal((await service.ask({ target: 'p::m', prompt: 'Hello' })).ok, true);
  const run = await service.runWorker({ target: 'p::m', prompt: 'Inspect', cwd });
  assert.equal(run.ok, true, JSON.stringify(run));
  await service.ask({ target: 'codex::m', prompt: 'Discover only' });
  for (const [kind, options] of calls) {
    assert.equal(options.home, home);
    assert.equal(options.env, env);
    if (kind === 'agent') assert.equal(options.dataDir, dataDir);
  }
  assert.ok(calls.filter(c => c[0] === 'agent').length >= 2);
  assert.ok(calls.some(c => c[0] === 'codex'));
  let textRequest;
  const textService = createExternalAgentService({ dataDir, home, env, providerStore,
    completeTextFn: async options => { textRequest = options; return 'Text answer'; } });
  assert.equal((await textService.ask({ target: 'p::m', prompt: 'Text' })).ok, true);
  assert.equal(textRequest.dataDir, dataDir); assert.equal(textRequest.home, home); assert.equal(textRequest.env, env);
  const nativeSourceCode = readFileSync(new URL('../lib/native-host.mjs', import.meta.url), 'utf8');
  assert.ok(nativeSourceCode.includes('createExternalAgentService({ dataDir, home: resolvedUserHome, env, pluginsDir, providerStore: aiProviders })'));
});


test('host accounts note metadata sanitizes text, validates inputs, and preserves host ownership', async t => {
  const f = hostAccountsFixture(t);
  const first = await f.store.listAsync();
  const id = first.accounts[0].id;
  const calls = structuredClone(f.calls);
  const listing = structuredClone(f.listing);
  const before = JSON.parse(readFileSync(join(f.directory, 'accounts.json'), 'utf8'));
  const result = f.store.setAccountNote(`  ${id}  `, '  Work\n\t account\u0000 notes  ');
  assert.equal(result.ok, true);
  assert.equal(result.account.note, 'Work account notes');
  assert.equal(result.accounts.find(a => a.id === id).note, result.account.note);
  result.account.note = 'detached';
  assert.equal(f.store.list().accounts[0].note, 'Work account notes');
  assert.equal(f.store.setAccountNote(id, '😀'.repeat(250)).account.note, '😀'.repeat(80));
  assert.equal(f.store.setAccountNote(id, null).account.note, '');
  assert.equal(f.store.setAccountNote(id).account.note, '');
  for (const invalid of [null, undefined, '', '   ', 42, {}]) {
    assert.throws(() => f.store.setAccountNote(invalid, 'note'), /账号 ID 无效/);
  }
  for (const invalid of [42, {}, [], false]) {
    assert.throws(() => f.store.setAccountNote(id, invalid), /备注格式无效/);
  }
  assert.throws(() => f.store.setAccountNote('unknown', 'note'), /账号不存在/);
  const after = JSON.parse(readFileSync(join(f.directory, 'accounts.json'), 'utf8'));
  const withoutNote = state => ({ ...state, accounts: state.accounts.map(({ note, ...account }) => account) });
  assert.deepEqual(withoutNote(after), withoutNote(before));
  assert.deepEqual(f.calls, calls);
  assert.deepEqual(f.listing, listing);
});

test('host accounts sync metadata exports only normalized email hashes and sanitized portable fields', async t => {
  const f = hostAccountsFixture(t);
  await f.store.listAsync();
  const file = join(f.directory, 'accounts.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(raw.accounts[0], {
    email: '  ONE@Example.COM  ', alias: '  Personal  ', note: '  Work\nnotes\u0000  ',
    group: `  ${'g'.repeat(90)}  `,
    tags: [' team ', 'team', '', null, 123, 't'.repeat(90), ...Array.from({ length: 40 }, (_, i) => `tag-${i}`)],
    credentialOwner: 'host-only', refreshToken: 'never-export'
  });
  writeFileSync(file, JSON.stringify(raw));
  const bytes = readFileSync(file, 'utf8');
  const result = f.store.readSyncMetadata();
  assert.deepEqual(result[0], {
    id: crypto.createHash('sha256').update('one@example.com').digest('hex'),
    alias: 'Personal', note: 'Work notes', group: 'g'.repeat(80),
    tags: ['team', 't'.repeat(80), ...Array.from({ length: 30 }, (_, i) => `tag-${i}`)]
  });
  assert.deepEqual(Object.keys(result[1]).sort(), ['alias', 'group', 'id', 'note', 'tags']);
  assert.deepEqual(result[1], {
    id: crypto.createHash('sha256').update('two@example.com').digest('hex'), alias: '', note: '', group: '', tags: []
  });
  assert.equal(JSON.stringify(result).includes('never-export'), false);
  assert.equal(JSON.stringify(result).includes('host-only'), false);
  assert.equal(JSON.stringify(result).includes('@'), false);
  assert.equal(readFileSync(file, 'utf8'), bytes);
  const visible = f.store.list().accounts[0];
  assert.equal(visible.note, result[0].note);
  assert.equal(visible.group, result[0].group);
  assert.deepEqual(visible.tags, result[0].tags);
});


test('host accounts sync metadata imports matched fields and slots without changing credential or account state', async t => {
  const f = hostAccountsFixture(t, [
    { email: 'one@example.com', current: true },
    { email: 'two@example.com', current: false },
    { email: 'three@example.com', current: false }
  ]);
  await f.store.listAsync();
  const file = join(f.directory, 'accounts.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.recoverySlot = { id: raw.accounts[1].id, ownership: 'host-only' };
  raw.pendingAlias = 'Pending';
  raw.pendingSwitch = { targetId: raw.accounts[2].id, targetEmail: 'three@example.com', atMs: 99_999, manual: true, hostState: 'pending' };
  raw.lastAutoSwitchAtMs = 98_765;
  raw.credentialOwnership = { owner: 'desktop', immutable: true };
  for (const [index, account] of raw.accounts.entries()) Object.assign(account, {
    disabled: index === 1, hasCredential: true, onboardingAccepted: true, isGcpTos: false,
    syncedAtMs: 10 + index, lastUsedAtMs: 20 + index,
    needsRefresh: index === 2, refreshing: index === 1, refreshError: index === 2 ? 'host-refresh-error' : '',
    alias: `Old-${index}`, note: `Note-${index}`, group: `Group-${index}`, tags: [`tag-${index}`],
    credentialOwner: 'host', credentialState: { token: `opaque-${index}`, refreshHash: `hash-${index}` },
    groups: [{ displayName: 'Quota', buckets: [{ bucketId: 'weekly', remainingFraction: 0.5, resetTimeMs: 12345 }] }]
  });
  const preview = { id: 'preview-extra', email: 'preview@example.com', source: 'preview', alias: 'Keep preview' };
  const invalid = { id: 'invalid', email: 'not-an-email', alias: 'Keep invalid' };
  raw.accounts.push(preview, invalid, null);
  writeFileSync(file, JSON.stringify(raw));
  const before = structuredClone(raw);
  const hostListing = structuredClone(f.listing);
  const hostCalls = structuredClone(f.calls);
  const hash = email => crypto.createHash('sha256').update(email).digest('hex');
  f.store.writeSyncMetadata([
    { id: hash('three@example.com'), alias: `  ${'a'.repeat(50)}  `, note: '  Third\n note\u0000  ', group: 'g'.repeat(100), tags: [' team ', 'team', '', null, 't'.repeat(100), ...Array.from({ length: 40 }, (_, i) => `new-${i}`)],
      email: 'hijacked@example.com', hasCredential: false, disabled: false, credentialOwner: 'importer' },
    { id: hash('unknown@example.com'), alias: 'Unknown', note: {}, group: 'Ignored', tags: [] },
    { id: hash('one@example.com'), alias: ' First ', note: null, group: ' Work ', tags: ['one', 'one'] },
    { id: hash('preview@example.com'), alias: 'Changed preview', note: '', group: '', tags: [] },
    { id: raw.accounts[1].id, alias: 'Raw local id must not match', note: '', group: '', tags: [] }
  ]);
  const after = JSON.parse(readFileSync(file, 'utf8'));
  const expected = structuredClone(before);
  expected.accounts[0] = { ...before.accounts[2], alias: 'a'.repeat(40), note: 'Third note', group: 'g'.repeat(80),
    tags: ['team', 't'.repeat(80), ...Array.from({ length: 30 }, (_, i) => `new-${i}`)] };
  expected.accounts[2] = { ...before.accounts[0], alias: 'First', note: '', group: 'Work', tags: ['one'] };
  assert.deepEqual(after, expected);
  assert.deepEqual(f.listing, hostListing);
  assert.deepEqual(f.calls, hostCalls);
  assert.deepEqual(f.store.readSyncMetadata().map(a => a.id), [hash('three@example.com'), hash('two@example.com'), hash('one@example.com')]);
  const savedBytes = readFileSync(file, 'utf8');
  f.store.writeSyncMetadata();
  f.store.writeSyncMetadata([{ id: hash('missing@example.com'), note: {} }]);
  assert.equal(readFileSync(file, 'utf8'), savedBytes);
});

test('host accounts sync metadata handles absent and invalid stores without silently replacing state', t => {
  const f = hostAccountsFixture(t);
  const file = join(f.directory, 'accounts.json');
  assert.deepEqual(f.store.readSyncMetadata(), []);
  f.store.writeSyncMetadata();
  assert.equal(existsSync(file), false);
  writeFileSync(file, JSON.stringify({ accounts: {}, credentialOwnership: 'preserve' }));
  const invalid = readFileSync(file, 'utf8');
  assert.throws(() => f.store.readSyncMetadata(), /Invalid account store/);
  assert.throws(() => f.store.writeSyncMetadata(), /Invalid account store/);
  assert.equal(readFileSync(file, 'utf8'), invalid);
});


test('host enhancer and companion mods use explicit userHome, dataDir and pluginsDir', async t => {
  const { runInNewContext } = await import('node:vm');
  const root = mkdtempSync(join(tmpdir(), 'agy-host-enhancer-isolation-'));
  const dataDir = join(root, 'data'), userHome = join(root, 'user'), home = join(root, 'maintenance');
  const pluginsDir = join(root, 'profile', 'gemini', 'config', 'plugins');
  const modId = 'agy-powertools-mods-host-isolation';
  mkdirSync(join(pluginsDir, modId), { recursive: true }); mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(pluginsDir, modId, 'plugin.json'), JSON.stringify({ name: modId, version: '1.0.0', description: 'Host isolation fixture' }));
  const portFile = join(root, 'DevToolsActivePort'); writeFileSync(portFile, '54999');
  const origin = 'https://127.0.0.1:54999';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  let receive, enhancedOptions; const replies = new Map();
  const provider = { id: 'p', protocol: 'openai', baseUrl: 'https://api.example.invalid/v1', apiKey: 'test' };
  const runtime = startNativeIntegration({ dataDir, home, userHome, pluginsDir, portFile, env: {}, wsl: false,
    settings: { get: () => ({ enabled: true, betaPromptEnhance: true, betaAiEnhanceModel: 'p::m' }) },
    aiProvidersStore: { list: () => [provider], resolveModel: () => ({ ok: true, provider, protocol: provider.protocol, baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: 'm' }) },
    promptEnhancer: { enhance: async options => { enhancedOptions = options; return { ok: true, enhanced: 'Inspect the selected code and run focused tests.' }; } },
    parseSessionData: () => ({}), onStatus() {}, discover: async () => [],
    connect: async () => ({ socket: { addEventListener() {}, close() {} }, onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) return { result: { value: { isHub: true, ua: 'Antigravity/2.38.0' } } };
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) runInNewContext(params.expression, { __agyPowertoolsReceive: (id, value) => replies.set(id, value) });
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => { await runtime(); rmSync(root, { recursive: true, force: true }); });
  await runtime.ready;
  const rpc = async (id, method, extra = {}) => { await receive({ method: 'Runtime.bindingCalled', params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ id, method, ...extra }) } }); return replies.get(id); };
  assert.equal((await rpc(1, 'beta.enhancePrompt', { draft: 'Inspect code' })).ok, true);
  assert.equal(enhancedOptions.dataDir, dataDir); assert.equal(enhancedOptions.home, userHome);
  const mods = await rpc(2, 'mods.list');
  assert.ok(mods.mods.some(mod => mod.id === modId && mod.installed), JSON.stringify(mods));
  const hostCode = readFileSync(new URL('../api/desktop-host.mjs', import.meta.url), 'utf8');
  assert.ok(hostCode.includes("pluginsDir: path.join(path.dirname(appData), 'config', 'plugins')"));
});

test('host companion adapter discovery receives isolated pluginsDir and real user home', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-host-adapter-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), home = join(root, 'user'), pluginsDir = join(root, 'profile', 'config', 'plugins');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ enabled: true, externalSubagents: true, trustedCompanionAdapters: [] }));
  let discovery;
  const service = createExternalAgentService({ dataDir, home, pluginsDir, env: {},
    discoverCompanionAdaptersFn: options => { discovery = options; return { adapters: [] }; },
    listCodexModelsFn: async () => ({ available: false, models: [] }) });
  await service.listWorkers({ includeCompanionCatalog: true });
  assert.equal(discovery.home, home); assert.equal(discovery.pluginsDir, pluginsDir);
});

test('real host prompt enhancer honors isolated proxy settings and user-home global rules', async t => {
  const { createPromptEnhancer } = await import('../lib/prompt-enhancer.mjs');
  const root = mkdtempSync(join(tmpdir(), 'agy-real-host-enhancer-'));
  const dataDir = join(root, 'data'), home = join(root, 'user'), workspacePath = join(root, 'workspace');
  for (const dir of [dataDir, join(home, '.gemini'), workspacePath]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.gemini', 'GEMINI.md'), 'HOST_USER_HOME_RULE: Preserve unrelated changes.');
  let proxyRequests = 0;
  const proxy = createServer((_req, res) => { proxyRequests++; res.writeHead(502).end(); });
  proxy.on('connect', (_req, socket) => { proxyRequests++; socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  t.after(() => { proxy.closeAllConnections?.(); proxy.close(); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ proxyEnabled: true, proxyUrl: `http://127.0.0.1:${proxy.address().port}` }));
  const enhancer = createPromptEnhancer();
  const options = { draft: 'Inspect the failing test', dataDir, home, env: {}, workspacePath, includeGlobalRules: true,
    execFileFn: (_cmd, _args, _opts, cb) => cb(null, '', ''),
    aiConfig: { provider: 'openai', baseUrl: 'https://api.example.invalid/v1', model: 'm', apiKey: 'test' } };
  const failed = await enhancer.enhance(options);
  assert.equal(failed.ok, false); assert.ok(proxyRequests > 0, 'isolated proxy must receive request without direct fallback');
  let body;
  const result = await enhancer.enhance({ ...options, fetcher: async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Inspect the failing test, preserve unrelated changes, then run focused checks.' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(JSON.stringify(body), /HOST_USER_HOME_RULE/);
});

test('host accounts recordQuotaSnapshot persists synchronously without clearing confirmedQuotaEmail', async t => {
  const f = hostAccountsFixture(t);
  const baseTs = 100_000;
  const synced = await f.store.syncActiveAsync({ email: 'one@example.com' });
  assert.equal(synced.confirmedQuotaEmail, 'one@example.com');
  const listCallsBefore = f.calls.filter(c => c[0] === 'list').length;
  const sampleGroups = [{ displayName: 'Claude', buckets: [{ bucketId: 'b1', window: '5h', remainingFraction: 0.75, resetTimeMs: baseTs + 3600_000 }] }];
  const ok = f.store.recordQuotaSnapshot('one@example.com', sampleGroups, baseTs + 1000);
  assert.equal(ok, true);
  assert.equal(f.store.confirmedQuotaEmail(), 'one@example.com');
  assert.equal(f.calls.filter(c => c[0] === 'list').length, listCallsBefore);
  const saved = f.store.list().accounts.find(a => a.email === 'one@example.com');
  assert.equal(saved.groups[0].buckets[0].remainingFraction, 0.75);
  assert.equal(saved.quotaObservedAtMs, baseTs + 1000);
  assert.equal(saved.syncedAtMs, baseTs + 1000);
  // Deduplicates unchanged snapshot within 30s without bumping timestamp
  assert.equal(f.store.recordQuotaSnapshot('one@example.com', sampleGroups, baseTs + 10_000), true);
  assert.equal(f.store.list().accounts.find(a => a.email === 'one@example.com').quotaObservedAtMs, baseTs + 1000);
  // Unknown or invalid email returns false without clearing confirmed email
  assert.equal(f.store.recordQuotaSnapshot('missing@example.com', sampleGroups, baseTs + 20_000), false);
  assert.equal(f.store.recordQuotaSnapshot('', sampleGroups, baseTs + 20_000), false);
  assert.equal(f.store.confirmedQuotaEmail(), 'one@example.com');
});

test('host detectLocalProviders uses userHome and completed intent prediction receives dataDir', async t => {
  const { runInNewContext } = await import('node:vm');
  const root = mkdtempSync(join(tmpdir(), 'agy-host-detect-predict-'));
  const dataDir = join(root, 'data'), userHome = join(root, 'user'), home = join(root, 'maintenance');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(userHome, '.config', 'magpie'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(userHome, '.config', 'magpie', 'gateway.json'), JSON.stringify({ addr: '127.0.0.1:3425' }));
  const portFile = join(root, 'DevToolsActivePort'); writeFileSync(portFile, '54998');
  const origin = 'https://127.0.0.1:54998';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  let receive, detectOpts, predictOpts; const replies = new Map();
  const provider = { id: 'p', protocol: 'openai', baseUrl: 'https://api.example.invalid/v1', apiKey: 'test' };
  const runtime = startNativeIntegration({ dataDir, home, userHome, portFile, env: {}, wsl: false, completedTurnRetryDelays: [],
    settings: { get: () => ({ enabled: true, betaComposerPredict: true, betaAiPredictModel: 'p::m' }) },
    aiProvidersStore: { list: () => [provider], resolveModel: () => ({ ok: true, provider, protocol: provider.protocol, baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: 'm' }) },
    detectLocalAiProviders: async opts => { detectOpts = opts; return { ok: true, providers: [{ id: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1' }] }; },
    intentPredictor: { predict: async opts => { predictOpts = opts; return { ok: true, suggestion: 'Run tests', suggestions: ['Run tests'] }; } },
    parseSessionData: () => ({ turns: [{ role: 'user', text: 'Fix bug' }, { role: 'assistant', text: 'Fixed the bug.' }] }), onStatus() {}, discover: async () => [],
    connect: async () => ({ socket: { addEventListener() {}, close() {} }, onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) return { result: { value: { isHub: true, ua: 'Antigravity/2.42.0' } } };
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) runInNewContext(params.expression, { __agyPowertoolsReceive: (id, value) => replies.set(id, value) });
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => { await runtime(); rmSync(root, { recursive: true, force: true }); });
  await runtime.ready;
  const rpc = async (id, method, extra = {}) => { await receive({ method: 'Runtime.bindingCalled', params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ id, method, ...extra }) } }); return replies.get(id); };
  const detected = await rpc(1, 'beta.detectLocalProviders');
  assert.equal(detected.ok, true);
  assert.equal(detectOpts.home, userHome);
  assert.notEqual(detectOpts.home, home);
  const predicted = await rpc(2, 'beta.predictIntent', {
    conversationId: '11111111-1111-4111-8111-111111111111',
    completed: true,
    language: 'en',
    turns: [{ user: 'Fix bug', assistant: 'Fixed the bug.' }]
  });
  assert.equal(predicted.ok, true, JSON.stringify(predicted));
  assert.equal(predictOpts.dataDir, dataDir);
  assert.equal(predictOpts.home, home);
});

test('prepareHostNetwork falls back to direct connection when initialSettings has unsupported proxy', async t => {
  const { prepareHostNetwork } = await import('../api/network.mjs');
  for (const badProxy of ['socks5://127.0.0.1:1080', 'http://user:pass@127.0.0.1:7890', '']) {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-net-fallback-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const switches = new Map();
    const commandLine = {
      removeSwitch(name) { switches.delete(name); },
      appendSwitch(name, value) { switches.set(name, value); },
      getSwitchValue(name) { return switches.get(name) || ''; }
    };
    const env = {};
    const net = prepareHostNetwork({
      apiVersion: 1,
      dataDir,
      commandLine,
      env,
      initialSettings: { proxyEnabled: true, proxyUrl: badProxy, language: 'zh-CN' },
      fallbackOnUnsupportedProxy: true
    });
    assert.deepEqual(net.browserProxy, { mode: 'direct' });
    const saved = createSettingsStore(dataDir).get();
    assert.equal(saved.proxyEnabled, false);
    assert.equal(saved.proxyUrl, '');
    assert.equal(saved.language, 'zh-CN');
  }
  const persistedDir = mkdtempSync(join(tmpdir(), 'agy-host-net-persisted-'));
  t.after(() => rmSync(persistedDir, { recursive: true, force: true }));
  writeFileSync(join(persistedDir, 'settings.json'), JSON.stringify({ proxyEnabled: true, proxyUrl: 'socks5://127.0.0.1:1080', language: 'zh-CN' }));
  const persistedSwitches = new Map();
  const persistedNet = prepareHostNetwork({
    apiVersion: 1,
    dataDir: persistedDir,
    commandLine: {
      removeSwitch(name) { persistedSwitches.delete(name); },
      appendSwitch(name, value) { persistedSwitches.set(name, value); },
      getSwitchValue(name) { return persistedSwitches.get(name) || ''; }
    },
    env: {},
    fallbackOnUnsupportedProxy: true
  });
  assert.deepEqual(persistedNet.browserProxy, { mode: 'direct' });
  assert.equal(createSettingsStore(persistedDir).get().proxyEnabled, false);
});

test('host settings.import skips managed settings and unsupported proxy values while applying portable keys', async t => {
  const { runInNewContext } = await import('node:vm');
  const { setHostNetworkSettings } = await import('../api/network.mjs');
  const root = mkdtempSync(join(tmpdir(), 'agy-host-import-managed-'));
  const dataDir = join(root, 'data'), home = join(root, 'home');
  mkdirSync(dataDir, { recursive: true }); mkdirSync(home, { recursive: true });
  const portFile = join(root, 'DevToolsActivePort'); writeFileSync(portFile, '54997');
  const origin = 'https://127.0.0.1:54997';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54997/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  const raw = createSettingsStore(dataDir);
  const managed = { macAutoRelaunch: false, autoCheckUpdates: false, autoInstallUpdates: false, updateChannel: 'beta' };
  const constrain = v => ({ ...v, ...managed });
  const settings = {
    get: () => constrain(raw.get()),
    peek: () => constrain(raw.peek()),
    set(patch) {
      for (const [key, value] of Object.entries(patch || {})) {
        if (Object.hasOwn(managed, key) && value !== managed[key]) throw Error(`${key} is managed by the host`);
      }
      return constrain(setHostNetworkSettings(raw, { ...patch, ...managed }));
    },
    reset() { raw.reset(); return this.set(managed); }
  };
  let receive; const replies = new Map();
  const runtime = startNativeIntegration({
    dataDir, home, userHome: home, portFile, env: {}, wsl: false, completedTurnRetryDelays: [],
    settings, hostManagedSettings: Object.keys(managed),
    parseSessionData: () => ({ turns: [] }), onStatus() {}, discover: async () => [],
    connect: async () => ({ socket: { addEventListener() {}, close() {} }, onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) return { result: { value: { isHub: true, ua: 'Antigravity/2.42.0' } } };
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) runInNewContext(params.expression, { __agyPowertoolsReceive: (id, value) => replies.set(id, value) });
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => { await runtime(); rmSync(root, { recursive: true, force: true }); });
  await runtime.ready;
  await receive({
    method: 'Runtime.bindingCalled',
    params: {
      name: '__agyPowertoolsHost',
      executionContextId: 1,
      payload: JSON.stringify({
        id: 1,
        method: 'settings.import',
        payload: {
          format: 'agy-powertools-settings',
          schemaVersion: 1,
          settings: {
            autoCheckUpdates: true,
            updateChannel: 'stable',
            macAutoRelaunch: true,
            proxyEnabled: true,
            proxyUrl: 'socks5://127.0.0.1:1080',
            compact: false
          }
        }
      })
    }
  });
  const reply = replies.get(1);
  assert.ok(reply && !reply.error, JSON.stringify(reply));
  assert.equal(reply.settings.compact, false);
  assert.equal(reply.settings.updateChannel, 'beta');
  assert.equal(reply.settings.autoCheckUpdates, false);
  assert.equal(reply.settings.macAutoRelaunch, false);
  assert.equal(reply.settings.proxyEnabled, false);
  assert.ok(reply.importedKeys.includes('compact'));
  for (const skipped of ['autoCheckUpdates', 'updateChannel', 'macAutoRelaunch', 'proxyEnabled', 'proxyUrl']) {
    assert.ok(reply.skippedKeys.includes(skipped), `Expected ${skipped} in skippedKeys: ${JSON.stringify(reply.skippedKeys)}`);
  }
});

test('WebDAV sync ignores host-managed settings keys without rolling back', async t => {
  const { createWebdavSync } = await import('../lib/webdav-sync.mjs');
  const { encodeWebdavSnapshot, portableSettings } = await import('../lib/webdav-snapshot.mjs');
  const { setHostNetworkSettings } = await import('../api/network.mjs');
  const { DEFAULT_SETTINGS } = await import('../lib/settings.mjs');
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-webdav-managed-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const raw = createSettingsStore(dataDir);
  const managed = { macAutoRelaunch: false, autoCheckUpdates: false, autoInstallUpdates: false, updateChannel: 'beta', accountSwitcher: false };
  raw.set({ webdavEnabled: true, webdavUrl: 'https://dav.example.invalid/dav/', webdavUsername: 'u', webdavSyncSettings: true, webdavSyncThemes: false, webdavSyncI18n: false, webdavSyncAccountMeta: false, updateChannel: 'beta', autoCheckUpdates: false, accountSwitcher: false, compact: true });
  const constrain = v => ({ ...v, ...managed });
  const settings = {
    get: () => constrain(raw.get()),
    peek: () => constrain(raw.peek()),
    set(patch) {
      for (const [key, value] of Object.entries(patch || {})) {
        if (Object.hasOwn(managed, key) && value !== managed[key]) throw Error(`${key} is managed by the host`);
      }
      return constrain(setHostNetworkSettings(raw, { ...patch, ...managed }));
    }
  };
  const remoteSettings = { ...portableSettings(DEFAULT_SETTINGS), accountSwitcher: true, compact: false };
  const snapshot = encodeWebdavSnapshot({ settings: remoteSettings });
  const file = `agy-v1-${snapshot.fingerprint}-remote.json.gz`;
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'PROPFIND') {
      return new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/agy-powertools/${file}</d:href><d:propstat><d:prop><d:getcontentlength>${snapshot.bytes.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207, headers: { 'content-type': 'application/xml' } });
    }
    return new Response(snapshot.bytes, { status: 200, headers: { 'content-type': 'application/gzip' } });
  };
  const sync = createWebdavSync({
    dataDir,
    settings,
    accounts: { readSyncMetadata: () => [], writeSyncMetadata() {} },
    keyring: { read: async () => 'pw', write: async () => {}, delete: async () => {}, present: async () => true },
    fetchImpl,
    ignoredSettingsKeys: Object.keys(managed)
  });
  const listed = await sync.dispatch('list', {}, 'owner');
  assert.equal(listed.snapshots.length, 1);
  const preview = await sync.dispatch('preview', { file }, 'owner');
  assert.ok(!preview.modes.merge.diff.settings.includes('accountSwitcher'));
  assert.ok(preview.modes.merge.diff.settings.includes('compact'));
  const applied = await sync.dispatch('apply', { file, previewToken: preview.previewToken, mode: 'merge' }, 'owner');
  assert.equal(applied.restored, true);
  assert.equal(settings.get().compact, false);
  assert.equal(settings.get().accountSwitcher, false);
});

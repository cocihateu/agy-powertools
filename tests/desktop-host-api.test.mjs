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
        else if (msg.method === 'Runtime.evaluate') result = evalHandler(String(msg.params?.expression || ''));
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
  await waitForCondition(() => convs2.get('conv-2').annotations.title === '第二个中文标题');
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
      if (expr.includes("fetch('/main.js'")) {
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

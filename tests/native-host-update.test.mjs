import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectPackage, encodePackage, writePackage, sha256 } from '../lib/package.mjs';
import { checkUpstreamUpdates } from '../lib/upstream-notice.mjs';
import { checkForUpdates, projectInfo } from '../lib/updates.mjs';
import updates from '../api/host-update.cjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repository = 'https://github.com/cocihateu/agy-powertools';
function folder(t) { const value = fs.mkdtempSync(path.join(os.tmpdir(), 'native-updater-')); t.after(() => fs.rmSync(value, { recursive: true, force: true })); return value; }
function newer() {
  const bundle = structuredClone(collectPackage(root));
  const previous = bundle.version;
  bundle.version = '99.0.0-native.1';
  for (const name of ['plugin.json', 'package.json', 'sidecars/inspector/sidecar.json', 'lib/native-client.js', 'lib/native-ui.js']) {
    const file = bundle.files.find(item => item.path === name);
    let data;
    if (name.startsWith('lib/')) {
      const text = Buffer.from(file.data, 'base64').toString('utf8').replaceAll(previous, bundle.version);
      data = Buffer.from(text);
    } else {
      const value = JSON.parse(Buffer.from(file.data, 'base64'));
      if (name.endsWith('sidecar.json')) value.env.AGY_POWERTOOLS_VERSION = bundle.version; else value.version = bundle.version;
      data = Buffer.from(JSON.stringify(value));
    }
    file.data = data.toString('base64'); file.sha256 = sha256(data);
  }
  return bundle;
}
function release(bundle) { const bytes = encodePackage(bundle); return { bytes, info: { status: 'available', canInstall: true, version: bundle.version, releaseUrl: repository + '/releases/tag/v' + bundle.version, asset: { name: 'agy-powertools-v' + bundle.version + '.bundle.gz', url: repository + '/releases/download/v' + bundle.version + '/agy-powertools-v' + bundle.version + '.bundle.gz', sha256: sha256(bytes) } } }; }
test('upstream detection reads metadata only and never returns installable assets', async t => {
  const calls = [];
  const home = folder(t);
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'), { recursive: true });
  const result = await checkUpstreamUpdates({ currentVersion: '2.19.16-native.4', home, env: {}, fetcher: async url => { calls.push(url); return Response.json({ tag_name: 'v2.19.17', body: 'upstream', assets: [{ url: 'should-not-download' }] }); } });
  assert.equal(result.status, 'available'); assert.equal(result.canInstall, false); assert.equal(result.asset, undefined); assert.equal(calls.length, 1); assert.match(calls[0], /WhiteBr1ck/);
});

test('upstream detection defaults to createUpdateFetcher honoring isolated maintenanceHome proxy', async t => {
  const home = folder(t);
  const dataDir = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  fs.mkdirSync(dataDir, { recursive: true });
  let connectTarget = '';
  const proxyServer = net.createServer(socket => {
    socket.once('data', chunk => {
      connectTarget = chunk.toString('latin1').split('\r\n')[0];
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());
  const { port } = proxyServer.address();
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ proxyEnabled: true, proxyUrl: `http://127.0.0.1:${port}` }));
  let fallbackCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fallbackCalls += 1;
    return Response.json({ tag_name: 'v2.19.18', body: 'ok', assets: [] });
  });
  const result = await checkUpstreamUpdates({ currentVersion: '2.19.18-native.2', home, env: {} });
  assert.match(connectTarget, /^CONNECT api\.github\.com:443 /);
  assert.equal(fallbackCalls, 1);
  assert.equal(result.status, 'current');
});
test('compatible update list excludes plain upstream releases in the fork', async () => {
  let fetched;
  const result = await checkForUpdates({ currentVersion: '2.19.16-native.1', project: projectInfo(), fetcher: async url => { fetched = url; return Response.json([{ tag_name: 'v99.0.0', assets: [] }, { tag_name: 'v2.19.16-native.2', prerelease: true, assets: [{ name: 'agy-powertools-v2.19.16-native.2.bundle.gz', state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64) }] }]); } });
  assert.match(fetched, /cocihateu\/agy-powertools\/releases\?/); assert.equal(result.version, '2.19.16-native.2'); assert.equal(result.canInstall, true);
});
test('manual fork update stages verified files, requests own host restart, promotes on next startup and moves backup out of plugins dir', async t => {
  const dir = folder(t), pluginsDir = path.join(dir, 'plugins'), target = path.join(pluginsDir, 'agy-powertools'), dataDir = path.join(dir, 'data');
  writePackage(collectPackage(root), target); const before = fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'); const next = release(newer()); let restarts = 0;
  const result = await updates.stageHostUpdate({ pluginDir: target, dataDir, expectedVersion: next.info.version, checkRelease: async options => { assert.equal(options.project.githubUrl, repository); return next.info; }, fetcher: async () => new Response(next.bytes), restart: () => { restarts++; } });
  assert.equal(result.restartRequired, true); assert.equal(restarts, 1); assert.equal(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'), before);
  const stagedPlan = JSON.parse(fs.readFileSync(path.join(dataDir, 'pending-native-update.json'), 'utf8'));
  assert.equal(path.dirname(stagedPlan.stage), path.join(dataDir, 'staging'));
  assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-powertools']);
  const applied = updates.applyPendingHostUpdate({ pluginDir: target, dataDir }); assert.equal(applied.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'))).version, next.info.version); assert.equal(fs.readFileSync(path.join(applied.backup, 'plugin.json'), 'utf8'), before);
  assert.equal(path.dirname(applied.backup), path.join(dataDir, 'backups'));
  assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-powertools']);
  assert.equal(updates.applyPendingHostUpdate({ pluginDir: target, dataDir }).applied, false);
});
test('promotion succeeds and retains original backup when dataDir/backups is blocked', async t => {
  const dir = folder(t), pluginsDir = path.join(dir, 'plugins'), target = path.join(pluginsDir, 'agy-powertools'), dataDir = path.join(dir, 'data');
  writePackage(collectPackage(root), target); const before = fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'); const next = release(newer());
  await updates.stageHostUpdate({ pluginDir: target, dataDir, expectedVersion: next.info.version, checkRelease: async () => next.info, fetcher: async () => new Response(next.bytes) });
  const plan = JSON.parse(fs.readFileSync(path.join(dataDir, 'pending-native-update.json'), 'utf8'));
  fs.writeFileSync(path.join(dataDir, 'backups'), 'not-a-directory');
  const applied = updates.applyPendingHostUpdate({ pluginDir: target, dataDir });
  assert.equal(applied.applied, true);
  assert.equal(applied.backup, plan.backup);
  assert.equal(fs.readFileSync(path.join(applied.backup, 'plugin.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(dataDir, 'pending-native-update.json')), false);
});
test('upstream asset URL, checksum mismatch and staged tampering cannot replace installation', async t => {
  const dir = folder(t), target = path.join(dir, 'agy-powertools'), dataDir = path.join(dir, 'data'); writePackage(collectPackage(root), target); const before = fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'); const next = release(newer());
  await assert.rejects(updates.stageHostUpdate({ pluginDir: target, dataDir, checkRelease: async () => ({ ...next.info, releaseUrl: 'https://github.com/WhiteBr1ck/agy-powertools/releases/latest' }), fetcher: async () => { throw Error('must not download'); } }), /Only this fork/);
  await assert.rejects(updates.stageHostUpdate({ pluginDir: target, dataDir, checkRelease: async () => next.info, fetcher: async () => new Response('bad hash') }), /checksum/);
  assert.equal(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'), before);
  await updates.stageHostUpdate({ pluginDir: target, dataDir, checkRelease: async () => next.info, fetcher: async () => new Response(next.bytes) });
  const plan = JSON.parse(fs.readFileSync(path.join(dataDir, 'pending-native-update.json'))); fs.appendFileSync(path.join(plan.stage, 'api/native-providers.mjs'), '// changed');
  assert.throws(() => updates.applyPendingHostUpdate({ pluginDir: target, dataDir }), /mismatch/); assert.equal(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'), before);
});
test('package without public API marker is incompatible', () => {
  const bundle = collectPackage(root); bundle.files = bundle.files.filter(file => file.path !== 'api/compatibility.json'); assert.throws(() => updates.compatible(bundle), /Upstream original/);
});

test('interrupted staging lock is reclaimed only after its owner exits',t=>{
 const dataDir=folder(t),file=path.join(dataDir,'native-update.lock');
 const first=updates.acquireUpdateLock(dataDir,{pid:10001,isAlive:()=>true});
 assert.throws(()=>updates.acquireUpdateLock(dataDir,{pid:10002,isAlive:()=>true}),/Another update/);
 const second=updates.acquireUpdateLock(dataDir,{pid:10002,isAlive:pid=>pid!==10001});
 first();assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).pid,10002);
 second();assert.equal(fs.existsSync(file),false);
});


test('beta fork upstream notice strips fork build and infers beta despite stable host channel', async () => {
  let fetched;
  const result = await checkUpstreamUpdates({ currentVersion: '2.20.0-beta.19.fork-native.1', channel: 'stable', fetcher: async url => {
    fetched = url;
    return Response.json([{ tag_name: 'v2.20.0-beta.20', prerelease: true, body: 'beta' }, { tag_name: 'v2.19.20', prerelease: false }]);
  } });
  assert.match(fetched, /\/releases\?per_page=10$/);
  assert.equal(result.currentVersion, '2.20.0-beta.19');
  assert.equal(result.version, '2.20.0-beta.20');
  assert.equal(result.status, 'available');
  assert.equal(result.canInstall, false);
});

test('installed native.3 updater can select compatible beta fork prerelease', async () => {
  const version = '2.20.0-beta.19.fork-native.1';
  const result = await checkForUpdates({ currentVersion: '2.19.19-native.3', channel: 'stable', project: projectInfo(), fetcher: async () => Response.json([
    { tag_name: 'v2.20.0-beta.20', prerelease: true, assets: [] },
    { tag_name: `v${version}`, prerelease: true, assets: [{ name: `agy-powertools-v${version}.bundle.gz`, state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64) }] },
  ]) });
  assert.equal(result.status, 'available');
  assert.equal(result.version, version);
  assert.equal(result.canInstall, true);
});

test('acquireUpdateLock treats EPERM as alive and reclaims lock after staleMs', t => {
  const dataDir = folder(t);
  const lockFile = path.join(dataDir, 'native-update.lock');
  t.mock.method(process, 'kill', () => {
    const err = new Error('Operation not permitted');
    err.code = 'EPERM';
    throw err;
  });
  let clock = 1_000;
  const first = updates.acquireUpdateLock(dataDir, { pid: 22222, now: () => clock, staleMs: 5_000 });
  assert.throws(
    () => updates.acquireUpdateLock(dataDir, { pid: 33333, now: () => clock + 1_000, staleMs: 5_000 }),
    /Another update/
  );
  const second = updates.acquireUpdateLock(dataDir, { pid: 33333, now: () => clock + 5_001, staleMs: 5_000 });
  first();
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid, 33333);
  second();
  assert.equal(fs.existsSync(lockFile), false);
});

test('applyPendingHostUpdate retries transient EPERM during Windows promotion rename', async t => {
  const dir = folder(t), pluginsDir = path.join(dir, 'plugins'), target = path.join(pluginsDir, 'agy-powertools'), dataDir = path.join(dir, 'data');
  writePackage(collectPackage(root), target);
  const next = release(newer());
  await updates.stageHostUpdate({ pluginDir: target, dataDir, expectedVersion: next.info.version, checkRelease: async () => next.info, fetcher: async () => new Response(next.bytes) });
  const originalRename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injected && path.resolve(from) === path.resolve(target)) {
      injected = true;
      const err = new Error('EPERM: operation not permitted, rename');
      err.code = 'EPERM';
      throw err;
    }
    return originalRename(from, to);
  });
  const applied = updates.applyPendingHostUpdate({ pluginDir: target, dataDir });
  assert.equal(injected, true);
  assert.equal(applied.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8')).version, next.info.version);
});

test('applyPendingHostUpdate supports legacy stage inside pluginsDir, EXDEV copy fallback, and rejects escaped stage', async t => {
  // 1. Legacy plan.stage inside pluginsDir still promotes cleanly
  const dir1 = folder(t), pluginsDir1 = path.join(dir1, 'plugins'), target1 = path.join(pluginsDir1, 'agy-powertools'), dataDir1 = path.join(dir1, 'data');
  writePackage(collectPackage(root), target1);
  const next1 = release(newer());
  await updates.stageHostUpdate({ pluginDir: target1, dataDir: dataDir1, expectedVersion: next1.info.version, checkRelease: async () => next1.info, fetcher: async () => new Response(next1.bytes) });
  const pendingPath1 = path.join(dataDir1, 'pending-native-update.json');
  const plan1 = JSON.parse(fs.readFileSync(pendingPath1, 'utf8'));
  const legacyStage = path.join(pluginsDir1, path.basename(plan1.stage));
  fs.renameSync(plan1.stage, legacyStage);
  plan1.stage = legacyStage;
  fs.writeFileSync(pendingPath1, JSON.stringify(plan1));
  const applied1 = updates.applyPendingHostUpdate({ pluginDir: target1, dataDir: dataDir1 });
  assert.equal(applied1.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target1, 'plugin.json'), 'utf8')).version, next1.info.version);

  // 2. EXDEV fallback copies staged directory into place and cleans up plan.stage
  const dir2 = folder(t), pluginsDir2 = path.join(dir2, 'plugins'), target2 = path.join(pluginsDir2, 'agy-powertools'), dataDir2 = path.join(dir2, 'data');
  writePackage(collectPackage(root), target2);
  const next2 = release(newer());
  await updates.stageHostUpdate({ pluginDir: target2, dataDir: dataDir2, expectedVersion: next2.info.version, checkRelease: async () => next2.info, fetcher: async () => new Response(next2.bytes) });
  const plan2 = JSON.parse(fs.readFileSync(path.join(dataDir2, 'pending-native-update.json'), 'utf8'));
  const origRename = fs.renameSync;
  let injectedExdev = false;
  const renameMock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injectedExdev && path.resolve(from) === path.resolve(plan2.stage)) {
      injectedExdev = true;
      const err = new Error('EXDEV: cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    }
    return origRename(from, to);
  });
  const applied2 = updates.applyPendingHostUpdate({ pluginDir: target2, dataDir: dataDir2 });
  renameMock.mock.restore();
  assert.equal(injectedExdev, true);
  assert.equal(applied2.applied, true);
  assert.equal(fs.existsSync(plan2.stage), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target2, 'plugin.json'), 'utf8')).version, next2.info.version);

  // 3. Escaped plan.stage path is rejected without modifying target
  const dir3 = folder(t), pluginsDir3 = path.join(dir3, 'plugins'), target3 = path.join(pluginsDir3, 'agy-powertools'), dataDir3 = path.join(dir3, 'data');
  writePackage(collectPackage(root), target3);
  const before3 = fs.readFileSync(path.join(target3, 'plugin.json'), 'utf8');
  const next3 = release(newer());
  await updates.stageHostUpdate({ pluginDir: target3, dataDir: dataDir3, expectedVersion: next3.info.version, checkRelease: async () => next3.info, fetcher: async () => new Response(next3.bytes) });
  const pendingPath3 = path.join(dataDir3, 'pending-native-update.json');
  const plan3 = JSON.parse(fs.readFileSync(pendingPath3, 'utf8'));
  plan3.stage = path.join(dataDir3, 'other', path.basename(plan3.stage));
  fs.writeFileSync(pendingPath3, JSON.stringify(plan3));
  assert.throws(() => updates.applyPendingHostUpdate({ pluginDir: target3, dataDir: dataDir3 }), /escaped/);
  assert.equal(fs.readFileSync(path.join(target3, 'plugin.json'), 'utf8'), before3);
});

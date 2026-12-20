import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativeProviderRegistry, readProviderManifest, loadNativeCompanion } from '../api/native-providers.mjs';
import { prepareHostNetwork } from '../api/network.mjs';
const id = 'agy-powertools-mods-example';
const original = () => ({ models: { official: { model: 'MODEL_PLACEHOLDER_M1', disabled: true } }, groupedModels: {}, agentModelSorts: [{ groups: [{ modelIds: ['official'] }] }], entitlement: 'unchanged' });
function provider() { return { generate: async () => ({ source: 'local' }), extendCatalogue(c) { return { ...c, models: { ...c.models, 'example-local': { model: 'MODEL_PLACEHOLDER_M1200' } }, agentModelSorts: c.agentModelSorts.map(s => ({ ...s, groups: s.groups.map(g => ({ ...g, modelIds: [...g.modelIds, 'example-local'] })) })) }; } }; }
function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-api-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
test('stable registry extends local namespace, routes generations and preserves upstream models', async () => {
  const registry = createNativeProviderRegistry(); registry.registerNativeModelProvider(id, 'example-', provider());
  const c = original(), out = registry.route.rewriteCatalogue(c); assert.deepEqual(c, original()); assert.deepEqual(out.models.official, c.models.official);
  assert.equal(registry.route.matches('official'), false); assert.equal(registry.route.matches('example-local'), true);
  assert.deepEqual(await registry.route.handle({ model: 'example-local' }, {}), { source: 'local' });
  await registry.close(); assert.equal(registry.route.matches('example-local'), false);
});
test('provider cannot alter official entries, entitlement or slots', () => {
  for (const update of [c => { c.models.official.disabled = false; }, c => { c.entitlement = 'forged'; }, c => { c.models['example-local'] = { model: 'MODEL_PLACEHOLDER_M1' }; }, c => { c.models['wrong-id'] = { model: 'MODEL_PLACEHOLDER_M1200' }; }]) {
    const r = createNativeProviderRegistry(); r.registerNativeModelProvider(id, 'example-', { generate() {}, extendCatalogue(c) { update(c); return c; } });
    const input = original(); assert.throws(() => r.route.rewriteCatalogue(input)); assert.deepEqual(input, original());
  }
});
test('provider cannot remove upstream sort ids or register overlapping namespaces', () => {
  const r = createNativeProviderRegistry(); r.registerNativeModelProvider(id, 'example-', { generate() {}, extendCatalogue(c) { c.agentModelSorts[0].groups[0].modelIds = []; return c; } });
  assert.throws(() => r.route.rewriteCatalogue(original()), /sorting/);
  assert.throws(() => r.registerNativeModelProvider('agy-powertools-mods-other', 'example-nested-', provider()), /collision/);
});
test('standalone companion is loaded only through manifest v1 and can register its own settings panel', async t => {
  const root = temporary(t); fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ name: id })); fs.writeFileSync(path.join(root, 'entry.cjs'), ''); fs.writeFileSync(path.join(root, 'ui.html'), '<p>test</p>');
  const manifest = { id, apiVersion: 1, protocol: 'gemini-cloud-code-json-v1', modelPrefix: 'example-', entrypoint: 'entry.cjs' };
  fs.writeFileSync(path.join(root, 'native-provider.json'), JSON.stringify(manifest)); const registry = createNativeProviderRegistry();
  const loaded = await loadNativeCompanion({ registry, pluginDir: root, dataDir: path.join(root, 'data'), loadModule: async () => ({ activate(api) { assert.equal(api.apiVersion, 1); api.registerNativeModelProvider(provider()); api.registerSettingsPanel({ title: 'Example', entrypoint: 'ui.html', request: async () => 'ok' }); } }) });
  assert.equal(loaded.id, id); assert.equal(await loaded.panel.request(), 'ok');
  fs.writeFileSync(path.join(root, 'native-provider.json'), JSON.stringify({ ...manifest, apiVersion: 2 })); assert.throws(() => readProviderManifest(root), /Unsupported/);
  fs.writeFileSync(path.join(root, 'native-provider.json'), JSON.stringify({ ...manifest, entrypoint: '../outside.cjs' })); assert.throws(() => readProviderManifest(root), /path/);
});
test('failed activation rolls back the provider', async t => {
  const root = temporary(t); fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ name: id })); fs.writeFileSync(path.join(root, 'entry.cjs'), ''); fs.writeFileSync(path.join(root, 'native-provider.json'), JSON.stringify({ id, apiVersion: 1, protocol: 'gemini-cloud-code-json-v1', modelPrefix: 'example-', entrypoint: 'entry.cjs' }));
  const registry = createNativeProviderRegistry(); await assert.rejects(loadNativeCompanion({ registry, pluginDir: root, dataDir: root, loadModule: async () => ({ activate(api) { api.registerNativeModelProvider(provider()); throw Error('bad plugin'); } }) })); assert.equal(registry.list().length, 0);
});
test('network public API applies proxy and avoids the repeated-restart warning', t => {
  const dir = temporary(t), map = new Map(), env = { GODEBUG: 'gctrace=1,http2client=0' };
  const commandLine = { removeSwitch: key => map.delete(key), appendSwitch: (key, value) => map.set(key, value), getSwitchValue: key => map.get(key) || '' };
  const options = { apiVersion: 1, dataDir: dir, commandLine, env, initialSettings: { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:17878' } };
  const runtime = prepareHostNetwork(options); assert.equal(runtime.status().mismatch, false); assert.equal(runtime.status().reason, 'active'); assert.equal(env.GODEBUG, 'gctrace=1');
  const file = path.join(dir, 'settings.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8')); saved.proxyUrl = 'http://127.0.0.1:17879'; fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal(runtime.status().mismatch, true); const args = runtime.relaunchArguments(['--proxy-server=old', '--lang=zh-CN']); assert.ok(args.includes('--proxy-server=http://127.0.0.1:17879')); assert.ok(!args.includes('--proxy-server=old'));
  assert.equal(prepareHostNetwork(options).status().mismatch, false);
  saved.proxyEnabled = false; fs.writeFileSync(file, JSON.stringify(saved)); const direct = prepareHostNetwork(options); assert.equal(direct.status().reason, 'disabled'); assert.equal(env.AGY_POWERTOOLS_PROXY_SPEC, undefined); assert.equal(env.HTTPS_PROXY, undefined);
});

test('class-based providers retain their methods and receiver', async () => {
  class Provider { constructor() { this.called = 0; } extendCatalogue(c) { this.called++; return c; } generate() { return this.called; } }
  const registry = createNativeProviderRegistry(); registry.registerNativeModelProvider(id, 'example-', new Provider());
  registry.route.rewriteCatalogue(original()); assert.equal(await registry.route.handle({model:'example-test'},{}),1);
});
test('disabled proxy with a retained URL uses direct Cloud transport', async t => {
  const dir=temporary(t),map=new Map();fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({proxyEnabled:false,proxyUrl:'http://127.0.0.1:17878'}));
  const commandLine={removeSwitch:key=>map.delete(key),appendSwitch:(key,value)=>map.set(key,value),getSwitchValue:key=>map.get(key)||''};
  const runtime=prepareHostNetwork({apiVersion:1,dataDir:dir,commandLine,env:{}});
  const agent=runtime.createCloudAgent('https://example.com');try{assert.equal(agent.constructor.name,'Agent');assert.equal(runtime.browserProxy.mode,'direct');}finally{agent.destroy();}
});

test('unsupported host proxy changes are rejected before settings are persisted',async t=>{
 const {createSettingsStore}=await import('../lib/settings.mjs');
 const {setHostNetworkSettings}=await import('../api/network.mjs');
 const dir=temporary(t),store=createSettingsStore(dir);
 setHostNetworkSettings(store,{proxyEnabled:true,proxyUrl:'http://127.0.0.1:17878'});
 const file=path.join(dir,'settings.json'),before=fs.readFileSync(file,'utf8');
 for(const proxyUrl of ['socks5://127.0.0.1:1080','http://user:example@127.0.0.1:17878']){
  assert.throws(()=>setHostNetworkSettings(store,{proxyEnabled:true,proxyUrl}));assert.equal(fs.readFileSync(file,'utf8'),before);
 }
 const other=path.join(dir,'new');const commandLine={removeSwitch(){},appendSwitch(){},getSwitchValue(){return '';}};
 assert.throws(()=>prepareHostNetwork({apiVersion:1,dataDir:other,commandLine,env:{},initialSettings:{proxyEnabled:true,proxyUrl:'socks5://127.0.0.1:1080'}}));assert.equal(fs.existsSync(path.join(other,'settings.json')),false);
});

test('createCloudAgent honors proxyBypass rules and loopback variants while tunneling other HTTPS hosts', t => {
  const dir = temporary(t), map = new Map();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:17878', proxyBypass: 'localhost,127.0.0.1,::1,*.internal,api.example.com' }));
  const commandLine = { removeSwitch: key => map.delete(key), appendSwitch: (key, value) => map.set(key, value), getSwitchValue: key => map.get(key) || '' };
  const runtime = prepareHostNetwork({ apiVersion: 1, dataDir: dir, commandLine, env: {} });
  for (const url of ['https://127.0.0.2/health', 'https://service.internal/v1', 'https://api.example.com/v1']) {
    const agent = runtime.createCloudAgent(url);
    try { assert.equal(agent.constructor.name, 'Agent', `expected direct Agent for ${url}`); } finally { agent.destroy(); }
  }
  const proxied = runtime.createCloudAgent('https://daily-cloudcode-pa.googleapis.com');
  try { assert.equal(proxied.constructor.name, 'TunnelAgent'); } finally { proxied.destroy(); }
});

test('nativeApiMessages falls back to English keys for unknown languages', async () => {
  const { nativeApiMessages } = await import('../lib/locales/native-api.mjs');
  const pack = nativeApiMessages('xx-UNKNOWN');
  assert.equal(pack['Check upstream'], 'Check upstream');
  assert.equal(pack['Upstream is up to date.'], 'Upstream is up to date.');
});

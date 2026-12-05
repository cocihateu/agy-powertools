import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const NATIVE_PROVIDER_API_VERSION = 1;
export const NATIVE_PROVIDER_PROTOCOL = 'gemini-cloud-code-json-v1';
const ID = /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/;
const PREFIX = /^[a-z][a-z0-9-]{2,60}-$/;

function localFile(root, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.includes('\\') || relative.split('/').some(p => !p || p === '.' || p === '..')) throw Error('Invalid companion entry path');
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw Error('Companion symlinks are not supported');
  }
  if (!fs.lstatSync(current).isFile()) throw Error('Companion entry must be a regular file');
  return current;
}
export function readProviderManifest(pluginDir) {
  const root = path.resolve(pluginDir);
  if (!fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) throw Error('Companion root must be a real directory');
  const manifestFile = localFile(root, 'native-provider.json');
  if (fs.statSync(manifestFile).size > 32768) throw Error('Companion manifest exceeds 32 KiB');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.apiVersion !== NATIVE_PROVIDER_API_VERSION || manifest.protocol !== NATIVE_PROVIDER_PROTOCOL) throw Error('Unsupported native provider API/protocol; update compatible packages together');
  if (!ID.test(manifest.id) || !PREFIX.test(manifest.modelPrefix)) throw Error('Invalid companion id or model prefix');
  const plugin = JSON.parse(fs.readFileSync(localFile(root, 'plugin.json'), 'utf8'));
  if (plugin.name !== manifest.id) throw Error('Companion identity mismatch');
  return { ...manifest, root, entry: localFile(root, manifest.entrypoint) };
}
function validateExtension(before, after, prefix) {
  if (!after || typeof after !== 'object' || Array.isArray(after)) throw Error('Invalid extended catalogue');
  for (const [key, value] of Object.entries(before)) {
    if (['models', 'groupedModels', 'agentModelSorts'].includes(key)) continue;
    if (!isDeepStrictEqual(after[key], value)) throw Error(`Companion changed upstream catalogue field: ${key}`);
  }
  for (const field of ['models', 'groupedModels']) {
    for (const [id, value] of Object.entries(before[field] || {})) {
      if (!isDeepStrictEqual(after[field]?.[id], value)) throw Error(`Companion changed upstream model: ${id}`);
    }
    for (const id of Object.keys(after[field] || {})) {
      if (!Object.hasOwn(before[field] || {}, id) && !id.startsWith(prefix)) throw Error('Companion added model outside its namespace');
    }
  }
  // Only extend sort groups; preserve upstream fields and official model order.
  const strip = value => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'modelIds' && Array.isArray(item)) out[key] = item.filter(id => typeof id !== 'string' || !id.startsWith(prefix));
      else if (key === 'groups' && Array.isArray(item)) out[key] = item.map(strip).filter(g => !(Object.keys(g).length === 1 && Array.isArray(g.modelIds) && !g.modelIds.length));
      else out[key] = strip(item);
    }
    return out;
  };
  if (!isDeepStrictEqual(strip(before.agentModelSorts || []), strip(after.agentModelSorts || []))) throw Error('Companion changed upstream model sorting');
  const officialSlots = new Set(Object.values(before.models || {}).map(m => m.model));
  const slots = new Set();
  for (const [id, model] of Object.entries(after.models || {})) {
    if (Object.hasOwn(before.models || {}, id)) continue;
    if (typeof model.model !== 'string' || officialSlots.has(model.model) || slots.has(model.model)) throw Error('Native model enum collision');
    slots.add(model.model);
  }
  return after;
}
export function createNativeProviderRegistry() {
  const records = new Map();
  let disposed = false;
  function register(id, prefix, provider) {
    if (disposed) throw Error('Provider registry is closed');
    if (!ID.test(id) || !PREFIX.test(prefix)) throw Error('Invalid provider identity');
    if (!provider || typeof provider.extendCatalogue !== 'function' || typeof provider.generate !== 'function') throw Error('Provider needs extendCatalogue and generate');
    for (const item of records.values()) if (item.id === id || item.prefix.startsWith(prefix) || prefix.startsWith(item.prefix)) throw Error('Provider id/prefix collision');
    const item = { id, prefix, extendCatalogue: provider.extendCatalogue.bind(provider), generate: provider.generate.bind(provider), dispose: typeof provider.dispose === 'function' ? provider.dispose.bind(provider) : undefined }; records.set(id, item);
    return () => records.delete(id);
  }
  return {
    apiVersion: NATIVE_PROVIDER_API_VERSION,
    registerNativeModelProvider: register,
    list: () => [...records.values()].map(({ id, prefix }) => ({ id, modelPrefix: prefix })),
    route: {
      matches: model => !disposed && typeof model === 'string' && [...records.values()].some(item => model.startsWith(item.prefix)),
      async handle(envelope, response) {
        const item = !disposed && [...records.values()].find(item => typeof envelope.model === 'string' && envelope.model.startsWith(item.prefix));
        if (!item) throw Error('Native provider unavailable');
        return item.generate(envelope, response);
      },
      rewriteCatalogue(catalogue) {
        let current = catalogue;
        for (const item of records.values()) {
          const candidate = item.extendCatalogue(structuredClone(current));
          if (candidate?.then) throw Error('Catalogue extension must be synchronous');
          current = validateExtension(current, candidate, item.prefix);
        }
        return current;
      },
    },
    async close() { if (disposed) return; disposed = true; const all = [...records.values()]; records.clear(); await Promise.all(all.map(item => item.dispose?.())); },
  };
}
export async function loadNativeCompanion({ registry, pluginDir, dataDir, loadModule = url => import(url) }) {
  if (!path.isAbsolute(dataDir)) throw Error('Companion data directory must be absolute');
  const manifest = readProviderManifest(pluginDir);
  let unregister, registered = false, panel;
  const api = Object.freeze({
    apiVersion: NATIVE_PROVIDER_API_VERSION, protocol: NATIVE_PROVIDER_PROTOCOL,
    pluginId: manifest.id, dataDir,
    registerSettingsPanel({ title, entrypoint, request }) {
      if (panel || typeof title !== 'string' || !title.trim() || title.length > 100 || typeof request !== 'function') throw Error('Invalid settings panel');
      panel = { title, file: localFile(manifest.root, entrypoint), request };
    },
    registerNativeModelProvider(provider) {
      if (registered) throw Error('A companion may register exactly one provider');
      unregister = registry.registerNativeModelProvider(manifest.id, manifest.modelPrefix, provider); registered = true;
    },
  });
  try {
    const module = await loadModule(pathToFileURL(manifest.entry).href);
    const activate = module.activate || module.default?.activate;
    if (typeof activate !== 'function') throw Error('Companion must export activate(api)');
    await activate(api);
    if (!registered) throw Error('Companion did not register a provider');
    return { id: manifest.id, apiVersion: manifest.apiVersion, root: manifest.root, panel };
  } catch (error) { unregister?.(); throw error; }
}

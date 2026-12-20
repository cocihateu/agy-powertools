import fs from 'node:fs';
import path from 'node:path';
import { createSettingsStore } from '../lib/settings.mjs';
import { proxySpecFromSettings, chromiumProxyArgs, inspectProxyRuntime, shouldBypassProxy } from '../lib/proxy.mjs';
import tunnel from './internal/tunnel.cjs';
export const HOST_NETWORK_API_VERSION = 1;
const KEYS = /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|AGY_POWERTOOLS_PROXY_SPEC)$/i;
function clearEnvironment(env) {
  for (const key of Object.keys(env)) if (KEYS.test(key)) delete env[key];
  const go = String(env.GODEBUG || '').split(',').filter(value => value && !/^http2client=/.test(value));
  if (go.length) env.GODEBUG = go.join(','); else delete env.GODEBUG;
}
export function validateHostProxySettings(settings) {
  const spec = proxySpecFromSettings(settings);
  if (settings.proxyEnabled && !spec.enabled) throw Error('启用代理前请填写有效的 HTTP/HTTPS 地址。');
  if (spec.enabled) {
    const url = new URL(spec.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('此宿主支持无密码的 HTTP/HTTPS 代理，请使用本机代理软件的 HTTP/Mixed 端口。');
  }
  return spec;
}
export function setHostNetworkSettings(store, patch) {
  validateHostProxySettings({ ...store.get(), ...patch });
  return store.set(patch);
}
export function prepareHostNetwork({ apiVersion, dataDir, commandLine, env = process.env, initialSettings = {}, fallbackOnUnsupportedProxy = false }) {
  if (apiVersion !== 1 || !path.isAbsolute(dataDir)) throw Error('Invalid host network contract');
  const store = createSettingsStore(dataDir);
  const file = path.join(dataDir, 'settings.json');
  if (!fs.existsSync(file) && Object.keys(initialSettings).length) {
    const allowed = ['proxyEnabled', 'proxyUrl', 'proxyBypass', 'proxyForceHttp1', 'language'];
    const filtered = Object.fromEntries(Object.entries(initialSettings).filter(([key]) => allowed.includes(key)));
    try {
      setHostNetworkSettings(store, filtered);
    } catch (error) {
      if (!fallbackOnUnsupportedProxy) throw error;
      console.warn('[native-companions] Ignoring unsupported initial proxy settings:', error?.message || error);
      setHostNetworkSettings(store, { ...filtered, proxyEnabled: false, proxyUrl: '' });
    }
  }
  let spec;
  try {
    spec = validateHostProxySettings(store.get());
  } catch (error) {
    if (!fallbackOnUnsupportedProxy) throw error;
    console.warn('[native-companions] Disabling unsupported persisted host proxy settings:', error?.message || error);
    store.set({ proxyEnabled: false, proxyUrl: '' });
    spec = validateHostProxySettings(store.get());
  }
  for (const key of Object.keys(env)) if (/^AGY_POWERTOOLS_PROXY_SPEC$/i.test(key)) delete env[key];
  for (const name of ['proxy-server', 'proxy-bypass-list', 'proxy-pac-url', 'no-proxy-server']) commandLine.removeSwitch(name);
  const args = chromiumProxyArgs(spec);
  for (const arg of args) { const eq = arg.indexOf('='); commandLine.appendSwitch(arg.slice(2, eq), arg.slice(eq + 1)); }
  for (const arg of args) { const eq = arg.indexOf('='); if (commandLine.getSwitchValue(arg.slice(2, eq)) !== arg.slice(eq + 1)) throw Error('Host proxy parameters did not apply'); }
  clearEnvironment(env);
  if (spec.enabled) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[key] = spec.url;
    env.NO_PROXY = env.no_proxy = spec.bypass;
    if (spec.forceHttp1) env.GODEBUG = [env.GODEBUG, 'http2client=0'].filter(Boolean).join(',');
    env.AGY_POWERTOOLS_PROXY_SPEC = spec.specKey;
  }
  env.NODE_USE_ENV_PROXY = '0';
  return Object.freeze({
    apiVersion: 1,
    browserProxy: spec.enabled ? { mode: 'fixed_servers', proxyRules: spec.url, proxyBypassRules: spec.bypass.split(',').map(value => value === '::1' ? '[::1]' : value).join(';') } : { mode: 'direct' },
    createCloudAgent: upstream => tunnel.createCloudAgent(upstream, spec, { shouldBypass: shouldBypassProxy }),
    status() { const { configured, active, mismatch, reason } = inspectProxyRuntime(store.get(), env); return { configured, active, mismatch, reason }; },
    relaunchArguments(argv) {
      const current = validateHostProxySettings(store.get());
      const result = [];
      for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i]);
        if (/^--(?:proxy-server|proxy-bypass-list|proxy-pac-url|no-proxy-server)(?:=|$)/.test(arg)) {
          if (!arg.includes('=') && arg !== '--no-proxy-server' && argv[i + 1] && !String(argv[i + 1]).startsWith('--')) i++;
          continue;
        }
        if (/^agy-lab:\/\//.test(arg)) continue;
        result.push(arg);
      }
      if (!result.some(arg => arg.startsWith('--remote-debugging-port'))) result.push('--remote-debugging-port=0');
      return [...result, ...chromiumProxyArgs(current)];
    },
  });
}

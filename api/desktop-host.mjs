import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_PROVIDER_API_VERSION } from './native-providers.mjs';
import hostUpdate from './host-update.cjs';
import { createHostWindowsLauncher } from './internal/host-launcher.mjs';
import { createHostAccountsStore } from './internal/host-accounts.mjs';

export const hostCapabilities = Object.freeze({ accounts: true, conversationService: true });
import { setHostNetworkSettings } from './network.mjs';
import { resolveConversationServiceConfig } from '../lib/conversation-title-translator.mjs';
import { createNativeDeclarationCache } from '../lib/native-cache.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let activeProfile;
let startingProfile;
const baseRestricted = { macAutoRelaunch: false, autoCheckUpdates: false, autoInstallUpdates: false, updateChannel: 'beta' };
const accountRestricted = { multiAccount: false, accountSwitcher: false, autoSwitchAccount: false };
function absolute(value, label) { if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error(`${label} must be an absolute path`); return path.resolve(value); }
function accountAdapter() {
  const state = () => ({ accounts: [], activeId: '', supported: false });
  const api = { list: state, listAsync: async () => state(), count: () => 0, canRecordQuota: email => Boolean(email), syncActive: state, syncActiveAsync: async () => state(), previousWorkingAccount: () => null, readSyncMetadata: () => ({}), writeSyncMetadata() {}, recordQuotaSnapshot() {} };
  return new Proxy(api, { get(target, key) { if (key === 'then') return undefined; return target[key] || (() => { throw Error('This host manages account credentials; Powertools account operations are unavailable.'); }); } });
}
export async function startDesktopHost({ apiVersion, profileDir, sessionDataDir, appDataDir, dataDir, restart, onStatus = () => {}, env = process.env, accounts, ...unexpected }) {
  if (apiVersion !== NATIVE_PROVIDER_API_VERSION) throw Error('Unsupported desktop host API');
  if (Object.keys(unexpected).length) throw Error('Unknown desktop host options');
  if (typeof restart !== 'function') throw Error('Host must provide its own restart callback');
  if (accounts !== undefined && (!accounts || typeof accounts !== 'object' || typeof accounts.list !== 'function' || typeof accounts.switchTo !== 'function' || typeof accounts.remove !== 'function' || (accounts.reloadActive !== undefined && typeof accounts.reloadActive !== 'function'))) throw Error('Invalid desktop host accounts adapter');
  const profile = absolute(profileDir, 'profileDir');
  if (activeProfile || startingProfile) throw Error('A desktop host integration is already active in this process');
  startingProfile = profile;
  try {
  const session = absolute(sessionDataDir, 'sessionDataDir');
  const appData = absolute(appDataDir, 'appDataDir');
  const data = absolute(dataDir, 'dataDir');
  for (const dir of [session, appData]) {
    const relative = path.relative(profile, dir);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Host session/app data must stay within its profile');
  }
  const portFile = path.join(session, 'DevToolsActivePort');
  const maintenanceHome = path.join(data, 'maintenance-home');
  fs.mkdirSync(path.join(maintenanceHome, '.gemini'), { recursive: true, mode: 0o700 });
  if (env.ANTIGRAVITY_APP_DATA_DIR && path.resolve(env.ANTIGRAVITY_APP_DATA_DIR) !== appData) throw Error('Process is bound to a different host profile');
  Object.assign(env, { ANTIGRAVITY_APP_DATA_DIR: appData, ANTIGRAVITY_USER_DATA_DIR: profile, ANTIGRAVITY_CDP_PORT_FILE: portFile, AGY_POWERTOOLS_DATA_DIR: data });
  // The session parser uses process.env. This API is intentionally one host per process.
  for (const key of ['ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_USER_DATA_DIR', 'ANTIGRAVITY_CDP_PORT_FILE', 'AGY_POWERTOOLS_DATA_DIR']) {
    if (process.env[key] && process.env[key] !== env[key] && key === 'ANTIGRAVITY_APP_DATA_DIR') throw Error('Process is bound to a different host profile');
    process.env[key] = env[key];
  }
  const hostEnv = { ...env };
  if (env === process.env) {
    delete hostEnv.ANTIGRAVITY_LS_ADDRESS;
    delete hostEnv.ANTIGRAVITY_CSRF_TOKEN;
  }
  const [{ startNativeIntegration }, { createSettingsStore, DEFAULT_SETTINGS }, { parseSessionData }] = await Promise.all([
    import('../lib/native-host.mjs'), import('../lib/settings.mjs'), import('../lib/session-parser.mjs'),
  ]);
  const raw = createSettingsStore(data);
  const effectiveRestricted = accounts ? baseRestricted : { ...baseRestricted, ...accountRestricted };
  const managed = Object.fromEntries(Object.entries(effectiveRestricted).filter(([key]) => Object.hasOwn(DEFAULT_SETTINGS, key)));
  const accountsStore = accounts ? createHostAccountsStore(data, { hostAccounts: accounts }) : accountAdapter();
  const constrain = value => ({ ...value, ...managed });
  const settings = {
    get: () => constrain(raw.get()),
    peek: () => constrain(raw.peek()),
    set(patch) { for (const [key, value] of Object.entries(patch || {})) if (Object.hasOwn(managed, key) && value !== managed[key]) throw Error(`${key} is managed by the host`); return constrain(setHostNetworkSettings(raw, { ...patch, ...managed })); },
    reset() { raw.reset(); return this.set(managed); },
  };
  const unavailable = () => { throw Error('Use the host or the standalone Powertools installer for this operation; no original client will be modified.'); };
  const macLauncher = { inspect: () => ({ exists: false, supported: false, managedByHost: true }), create: unavailable, remove: unavailable, reveal: unavailable };
  const windowsLauncher = createHostWindowsLauncher({ execPath: process.execPath, home: os.homedir(), env, dataDir: data });
  const discover = createNativeDeclarationCache({ directory: path.join(data, 'native-components') });
  const runtime = startNativeIntegration({
    parseSessionData, portFile, dataDir: data, pluginDir: root, pluginsDir: path.join(path.dirname(appData), 'config', 'plugins'), home: maintenanceHome, userHome: os.homedir(), env: hostEnv, wsl: false, matchLoopbackHub: true, discover,
    settings, accountsStore, hostManagedSettings: Object.keys(managed), windowsLauncher, macLauncher,
    scheduleRelaunch() { restart(); return { scheduled: true, confirmed: true, scope: 'host' }; },
    verifyRelaunch: async value => value,
    installUpdate: ({ expectedVersion } = {}) => hostUpdate.stageHostUpdate({ pluginDir: root, dataDir: data, expectedVersion, restart, home: maintenanceHome, env }),
    getUpdateStatus: (_home, currentVersion) => hostUpdate.readPendingHostUpdateStatus({ dataDir: data, currentVersion }),
    onMissingDebugPort() { onStatus('waiting-for-host-debug-port'); },
    onStatus,
  });
  const setConversationService = ({ address, csrfToken } = {}) => {
    const validated = resolveConversationServiceConfig({
      ANTIGRAVITY_LS_ADDRESS: address,
      ANTIGRAVITY_CSRF_TOKEN: csrfToken
    });
    if (validated) {
      const nextAddress = validated.baseUrl;
      const nextToken = validated.csrfToken;
      if (hostEnv.ANTIGRAVITY_LS_ADDRESS === nextAddress && hostEnv.ANTIGRAVITY_CSRF_TOKEN === nextToken) {
        return { configured: true, address: nextAddress };
      }
      if (hostEnv.ANTIGRAVITY_LS_ADDRESS || hostEnv.ANTIGRAVITY_CSRF_TOKEN) {
        delete hostEnv.ANTIGRAVITY_LS_ADDRESS;
        delete hostEnv.ANTIGRAVITY_CSRF_TOKEN;
        runtime.syncTitleRenamer?.();
      }
      hostEnv.ANTIGRAVITY_LS_ADDRESS = nextAddress;
      hostEnv.ANTIGRAVITY_CSRF_TOKEN = nextToken;
      runtime.syncTitleRenamer?.();
      return { configured: true, address: nextAddress };
    }
    if (hostEnv.ANTIGRAVITY_LS_ADDRESS || hostEnv.ANTIGRAVITY_CSRF_TOKEN) {
      delete hostEnv.ANTIGRAVITY_LS_ADDRESS;
      delete hostEnv.ANTIGRAVITY_CSRF_TOKEN;
      runtime.syncTitleRenamer?.();
    }
    return { configured: false, address: '' };
  };
  activeProfile = profile;
  return Object.freeze({
    apiVersion: 1,
    ready: runtime.ready,
    check: () => runtime.check(),
    health: () => runtime.health(),
    setConversationService,
    close: async () => {
      try {
        delete hostEnv.ANTIGRAVITY_LS_ADDRESS;
        delete hostEnv.ANTIGRAVITY_CSRF_TOKEN;
        await runtime();
      } finally {
        activeProfile = undefined;
      }
    },
    settings
  });
  } finally {
    startingProfile = undefined;
  }
}

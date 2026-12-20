import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWriteJson } from '../../lib/atomic-fs.mjs';
import { rankAutoSwitchCandidates } from '../../lib/account-helpers.mjs';
import { sanitizeAccountNote } from '../../lib/accounts.mjs';
import { readWebdavLocalFile } from '../../lib/webdav-local.mjs';

const SETTLE_MS = 20_000;
const AUTO_SWITCH_COOLDOWN_MS = 120_000;
const emailOf = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const text = (value, limit = 200) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const timestamp = value => Number.isFinite(value) ? value : null;
const clone = value => structuredClone(value);
function avatar(value) {
  const clean = text(value, 49153);
  if (clean.length > 49152) return '';
  if (/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(clean)) return clean;
  try { if (new URL(clean).protocol === 'https:') return clean; } catch {}
  return '';
}
function groups(value) {
  return Array.isArray(value) ? value.filter(g => g && typeof g.displayName === 'string').map(g => ({
    displayName: text(g.displayName),
    buckets: Array.isArray(g.buckets) ? g.buckets.filter(b => b && b.disabled !== true).map(b => ({
      bucketId: text(b.bucketId),
      window: b.window === 'weekly' || /weekly/i.test(b.bucketId || '') ? 'weekly' : '5h',
      remainingFraction: Number.isFinite(b.remainingFraction) ? Math.max(0, Math.min(1, b.remainingFraction)) : null,
      resetTimeMs: b.remainingFraction >= 1 && b.description === '' ? null : timestamp(b.resetTimeMs)
    })) : []
  })) : [];
}
function metadata(value) {
  return {
    id: text(value.id), email: emailOf(value.email), name: text(value.name), alias: text(value.alias, 40),
    ...(typeof value.note === 'string' ? { note: sanitizeAccountNote(value.note) } : {}),
    ...(typeof value.group === 'string' ? { group: text(value.group, 80) } : {}),
    ...(Array.isArray(value.tags) ? { tags: [...new Set(value.tags.map(tag => text(tag, 80)).filter(Boolean))].slice(0, 32) } : {}),
    avatarUrl: avatar(value.avatarUrl),
    tier: { id: text(value.tier?.id), name: text(value.tier?.name) }, groups: groups(value.groups),
    ...(Array.isArray(value.availableModels) ? { availableModels: [...new Set(value.availableModels.map(m => text(m, 80)).filter(Boolean))].slice(0, 64) } : {}),
    disabled: value.disabled === true, hasCredential: value.hasCredential === true,
    onboardingAccepted: value.onboardingAccepted === true,
    isGcpTos: typeof value.isGcpTos === 'boolean' ? value.isGcpTos : null,
    ...(Number.isFinite(value.quotaObservedAtMs) ? { quotaObservedAtMs: value.quotaObservedAtMs } : {}),
    syncedAtMs: timestamp(value.syncedAtMs), lastUsedAtMs: timestamp(value.lastUsedAtMs),
    ...(typeof value.needsRefresh === 'boolean' ? { needsRefresh: value.needsRefresh } : {}),
    ...(typeof value.refreshing === 'boolean' ? { refreshing: value.refreshing } : {}),
    ...(typeof value.refreshError === 'string' ? { refreshError: text(value.refreshError) } : {})
  };
}

function syncMetadata(account) {
  const email = emailOf(account?.email);
  if (!validEmail(email) || typeof account.id !== 'string' || account.source === 'preview' || account.id.startsWith('preview-')) return null;
  return {
    id: createHash('sha256').update(email).digest('hex'),
    alias: text(account.alias, 40),
    note: typeof account.note === 'string' ? sanitizeAccountNote(account.note) : '',
    group: text(account.group, 80),
    tags: Array.isArray(account.tags) ? [...new Set(account.tags.map(tag => text(tag, 80)).filter(Boolean))].slice(0, 32) : []
  };
}

// The host is the sole credential owner. This file stores only UI metadata and
// delegates every account mutation through the explicitly supplied host API.
export function createHostAccountsStore(directory, { hostAccounts, now = () => Date.now() } = {}) {
  const file = join(directory, 'accounts.json');
  let capability = { supported: false, reason: 'Host account API unavailable' };
  let currentEmail = '';
  let confirmedEmail = '';
  let hostRes = { supported: false, accounts: [] };
  function load() {
    let raw;
    try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch {}
    const accounts = [];
    for (const account of Array.isArray(raw?.accounts) ? raw.accounts : []) {
      if (!account || typeof account.id !== 'string' || !validEmail(emailOf(account.email)) || account.source === 'preview' || account.id.startsWith('preview-')) continue;
      if (accounts.some(a => a.id === account.id || a.email === emailOf(account.email))) continue;
      accounts.push(metadata(account));
    }
    const pending = raw?.pendingSwitch;
    return {
      version: 2, accounts,
      activeId: accounts.some(a => a.id === raw?.activeId) ? raw.activeId : '',
      recoverySlot: accounts.some(a => a.id === raw?.recoverySlot?.id) ? { id: raw.recoverySlot.id } : null,
      pendingAlias: text(raw?.pendingAlias, 40),
      pendingSwitch: pending && accounts.some(a => a.id === pending.targetId && a.email === emailOf(pending.targetEmail)) && Number.isFinite(pending.atMs)
        ? { targetId: pending.targetId, targetEmail: emailOf(pending.targetEmail), atMs: pending.atMs, manual: pending.manual === true } : null,
      lastAutoSwitchAtMs: Number.isFinite(raw?.lastAutoSwitchAtMs) ? raw.lastAutoSwitchAtMs : 0
    };
  }
  function readMetadataState() {
    const bytes = readWebdavLocalFile(file, 8 * 1024 * 1024);
    const state = bytes ? JSON.parse(bytes.toString('utf8')) : { accounts: [] };
    if (!Array.isArray(state?.accounts)) throw new Error('Invalid account store');
    return state;
  }
  const save = state => atomicWriteJson(file, state, { mode: 0o600 });
  function response(state, extra = {}) {
    return clone({ activeId: state.activeId, accounts: state.accounts, supported: capability.supported,
      vaultSupported: capability.supported, ...(capability.reason ? { vaultReason: capability.reason } : {}),
      lastAutoSwitchAtMs: state.lastAutoSwitchAtMs || 0, ...(state.pendingSwitch ? { switchPending: true } : {}), ...extra });
  }
  function reconcile(state, listing) {
    capability = { supported: listing?.supported === true, reason: text(listing?.reason) };
    const incoming = [];
    if (capability.supported) for (const account of Array.isArray(listing?.accounts) ? listing.accounts : []) {
      const email = emailOf(account?.email);
      if (!validEmail(email) || incoming.some(a => a.email === email)) continue;
      incoming.push({ email, current: account.current === true, needsRefresh: account.needsRefresh === true,
        refreshing: account.refreshing === true, refreshError: text(account.refreshError) });
    }
    const currents = incoming.filter(a => a.current);
    currentEmail = currents.length === 1 ? currents[0].email : '';
    // Unsupported/transient unavailable hosts must not erase saved UI metadata.
    if (capability.supported) {
      const byEmail = new Map(incoming.map(a => [a.email, a]));
      state.accounts.forEach(a => { a.hasCredential = byEmail.has(a.email); });
      for (const host of incoming) {
        let account = state.accounts.find(a => a.email === host.email);
        if (!account) { account = metadata({ id: `acct-${randomUUID().slice(0, 12)}`, email: host.email }); state.accounts.push(account); }
        Object.assign(account, { hasCredential: true, needsRefresh: host.needsRefresh, refreshing: host.refreshing, refreshError: host.refreshError });
      }
      if (!state.pendingSwitch) state.activeId = state.accounts.find(a => a.email === currentEmail)?.id || '';
      if (!state.accounts.some(a => a.id === state.recoverySlot?.id)) state.recoverySlot = null;
    } else {
      state.accounts.forEach(a => { a.hasCredential = false; });
    }
    hostRes = { ...capability, accounts: incoming };
    if (!capability.supported || currentEmail !== confirmedEmail || state.pendingSwitch) confirmedEmail = '';
    save(state);
    return state;
  }
  async function readHost(state = load()) {
    if (typeof hostAccounts?.list !== 'function') return reconcile(state, { supported: false, reason: 'Host account API unavailable' });
    try { return reconcile(state, await hostAccounts.list()); }
    catch (error) { capability = { supported: false, reason: 'Host account listing failed' }; currentEmail = ''; confirmedEmail = ''; throw error; }
  }
  function reconcileMutation(state, result) {
    return reconcile(state, { ...hostRes, ...result,
      accounts: Array.isArray(result?.accounts) ? result.accounts : hostRes.accounts });
  }
  function requireSupported() { if (!capability.supported) throw new Error(capability.reason || 'Host account operations unavailable'); }
  function targetOf(state, id) { const target = state.accounts.find(a => a.id === id); if (!target) throw new Error('账号不存在'); return target; }
  function remember(state, account) { if (account?.hasCredential && !account.disabled) state.recoverySlot = { id: account.id }; }
  function pending(state, account, { manual = true } = {}) { state.pendingSwitch = { targetId: account.id, targetEmail: account.email, atMs: now(), manual }; confirmedEmail = ''; save(state); }
  function assertIdle(state) {
    if (!state.pendingSwitch) return;
    if (now() - state.pendingSwitch.atMs < SETTLE_MS) throw new Error('正在切换账号，请稍候');
    state.pendingSwitch = null;
    save(state);
  }
  function recovery(state) {
    const account = state.accounts.find(a => a.id === state.recoverySlot?.id);
    return capability.supported && account?.hasCredential && !account.disabled ? clone(account) : null;
  }
  const store = {
    readSyncMetadata() {
      return readMetadataState().accounts.map(syncMetadata).filter(Boolean);
    },
    writeSyncMetadata(entries = []) {
      const state = readMetadataState();
      const byId = new Map(entries.map((entry, order) => [entry?.id, { entry, order }]));
      const slots = [], matched = [];
      for (const [index, account] of state.accounts.entries()) {
        const current = syncMetadata(account);
        const match = current && byId.get(current.id);
        if (!match) continue;
        const incoming = {
          alias: text(match.entry.alias, 40),
          note: sanitizeAccountNote(match.entry.note),
          group: text(match.entry.group, 80),
          tags: Array.isArray(match.entry.tags) ? [...new Set(match.entry.tags.map(tag => text(tag, 80)).filter(Boolean))].slice(0, 32) : []
        };
        const patch = Object.fromEntries(['alias', 'note', 'group', 'tags'].filter(key =>
          JSON.stringify(current[key]) !== JSON.stringify(incoming[key])
        ).map(key => [key, incoming[key]]));
        slots.push(index);
        matched.push({ account: { ...account, ...patch }, order: match.order });
      }
      if (!slots.length) return;
      matched.sort((a, b) => a.order - b.order);
      slots.forEach((slot, index) => { state.accounts[slot] = matched[index].account; });
      save(state);
    },
    list: () => response(load()),
    async listAsync() { return response(await readHost()); },
    count: () => load().accounts.length,
    confirmedQuotaEmail: () => confirmedEmail,
    canRecordQuota(email, { multiAccountEnabled = true } = {}) {
      if (!multiAccountEnabled) return true;
      return Boolean(capability.supported && !load().pendingSwitch && confirmedEmail && emailOf(email) === confirmedEmail && currentEmail === confirmedEmail);
    },
    clearConfirmedQuota() { confirmedEmail = ''; },
    // Synchronous consumers only see already host-verified state; never trust a
    // renderer to establish an identity without an asynchronous host listing.
    syncActive(snapshot) { return store.syncActiveAsync(snapshot); },
    async syncActiveAsync(snapshot = {}) {
      confirmedEmail = '';
      const state = await readHost();
      const uiEmail = emailOf(snapshot?.email);
      const p = state.pendingSwitch;
      const matches = capability.supported && validEmail(uiEmail) && uiEmail === currentEmail;
      if (p && (!matches || uiEmail !== p.targetEmail)) {
        if (now() - p.atMs < SETTLE_MS) return response(state, { confirmedQuotaEmail: '', canRecordQuota: false, pendingSwitchIgnored: true, syncSkipped: true });
        state.pendingSwitch = null; save(state);
        return response(state, { confirmedQuotaEmail: '', canRecordQuota: false,
          switchMismatch: { expectedEmail: p.targetEmail, actualEmail: validEmail(uiEmail) ? uiEmail : '', reason: 'desktop-account-mismatch' },
          credentialMismatch: { uiEmail, credentialEmail: currentEmail, afterSwitch: true } });
      }
      if (!matches) return response(state, { confirmedQuotaEmail: '', canRecordQuota: false,
        ...(validEmail(uiEmail) ? { credentialMismatch: { uiEmail, credentialEmail: currentEmail } } : {}) });
      const target = state.accounts.find(a => a.email === uiEmail);
      if (!target) return response(state, { confirmedQuotaEmail: '', canRecordQuota: false });
      const updated = metadata({ ...target,
        ...(typeof snapshot.name === 'string' ? { name: snapshot.name } : {}),
        ...(typeof snapshot.avatarUrl === 'string' ? { avatarUrl: snapshot.avatarUrl } : {}),
        ...(snapshot.tier && typeof snapshot.tier === 'object' ? { tier: snapshot.tier } : {}),
        ...(Array.isArray(snapshot.groups) ? { groups: snapshot.groups } : {}),
        ...(Array.isArray(snapshot.availableModels) ? { availableModels: snapshot.availableModels } : {}),
        syncedAtMs: now(), lastUsedAtMs: now() });
      Object.assign(target, updated);
      state.activeId = target.id; state.pendingSwitch = null; confirmedEmail = uiEmail; save(state);
      return response(state, { confirmedQuotaEmail: uiEmail, canRecordQuota: true, ...(p?.manual ? { manualSwitchConfirmed: true } : {}) });
    },
    recordQuotaSnapshot(email, snapshotGroups, observedAt = now()) {
      const cleanEmail = emailOf(email);
      if (!validEmail(cleanEmail)) return false;
      const cleanGroups = groups(snapshotGroups);
      if (!cleanGroups.length) return false;
      const state = load();
      const target = state.accounts.find(a => a.email === cleanEmail);
      if (!target) return false;
      const ts = Number.isFinite(observedAt) && observedAt > 0 ? Math.floor(observedAt) : now();
      const unchanged = JSON.stringify(target.groups) === JSON.stringify(cleanGroups)
        && Number.isFinite(target.quotaObservedAtMs)
        && ts - target.quotaObservedAtMs < 30_000;
      if (unchanged) return true;
      target.groups = cleanGroups;
      target.syncedAtMs = ts;
      target.quotaObservedAtMs = ts;
      save(state);
      return true;
    },
    async prepareAdd({ pendingAlias = '' } = {}) {
      const state = await readHost(); requireSupported(); assertIdle(state);
      const active = state.accounts.find(a => a.email === currentEmail);
      remember(state, active); state.pendingAlias = text(pendingAlias, 40); confirmedEmail = ''; save(state);
      return response(state, { ok: true, backedUpId: active?.id || '', prevEmail: active?.email || '', prevCredHash: '', prevRefreshHash: '', relaunching: false });
    },
    async completeAdd({ email = '', prevEmail = '', triggerRelaunch = true } = {}) {
      // Capture these before reconciliation can move activeId to the OAuth login.
      const state = load(); assertIdle(state);
      const oldActive = state.accounts.find(a => a.id === state.activeId);
      const oldRecovery = state.recoverySlot && state.accounts.find(a => a.id === state.recoverySlot.id);
      const oldEmail = emailOf(prevEmail) || oldRecovery?.email || oldActive?.email || '';
      const alias = state.pendingAlias;
      await readHost(state); requireSupported();
      const newEmail = currentEmail;
      const uiEmail = emailOf(email);
      // OAuth can update the verified host slot before Redux leaves the previous email.
      const hostAheadOfUi = Boolean(newEmail && oldEmail && newEmail !== oldEmail && (!uiEmail || uiEmail === oldEmail));
      if (uiEmail && uiEmail !== newEmail && !hostAheadOfUi) throw new Error('Host current account does not match the desktop login');
      if (!newEmail || newEmail === oldEmail) {
        state.pendingAlias = ''; save(state);
        return response(state, { ok: true, relaunching: false, manualRestartRequired: false });
      }
      const target = state.accounts.find(a => a.email === newEmail);
      if (!target) throw new Error('Host current account unavailable');
      const previous = state.accounts.find(a => a.email === oldEmail);
      remember(state, previous);
      const relaunching = triggerRelaunch !== false && typeof hostAccounts?.reloadActive === 'function';
      try {
        if (relaunching) {
          // Keep the original UI active slot until the new desktop identity settles.
          state.activeId = previous?.id || ''; pending(state, target);
          reconcileMutation(state, await hostAccounts.reloadActive(newEmail)); requireSupported();
        } else {
          state.activeId = target.id; state.pendingSwitch = null;
        }
        const latest = targetOf(state, target.id);
        if (alias) latest.alias = alias;
        latest.lastUsedAtMs = now();
        state.pendingAlias = ''; save(state);
        return response(state, { ok: true, account: latest, relaunching, manualRestartRequired: false });
      } catch (error) { state.pendingSwitch = null; state.pendingAlias = ''; confirmedEmail = ''; save(state); throw error; }
    },
    previousWorkingAccount() { return recovery(load()); },
    async restorePreviousAccount(accountId) {
      const state = await readHost(); assertIdle(state);
      if (!accountId || recovery(state)?.id !== accountId) return { ok: false };
      return store.switchAccount(accountId, { restorePrevious: true });
    },
    async switchAccount(accountId, { auto = false, restorePrevious = false } = {}) {
      const state = await readHost(); requireSupported(); assertIdle(state);
      const target = targetOf(state, accountId);
      if (target.disabled) throw new Error('账号已禁用');
      if (!target.hasCredential) throw new Error('Host account unavailable');
      if (!restorePrevious && target.email === currentEmail && confirmedEmail === target.email && store.canRecordQuota(target.email)) return response(state, { ok: true, unchanged: true, relaunching: false, manualRestartRequired: false, account: target });
      const ts = now();
      if (auto && state.lastAutoSwitchAtMs && ts - state.lastAutoSwitchAtMs < AUTO_SWITCH_COOLDOWN_MS) throw new Error('自动切换冷却中');
      const old = state.accounts.find(a => a.email === currentEmail);
      remember(state, old); pending(state, target, { manual: !auto });
      try {
        if (typeof hostAccounts?.switchTo !== 'function') throw new Error('Host switchTo unavailable');
        reconcileMutation(state, await hostAccounts.switchTo(target.email)); requireSupported();
        const latest = targetOf(state, accountId);
        latest.lastUsedAtMs = ts;
        if (auto) state.lastAutoSwitchAtMs = ts;
        save(state);
        // switchTo owns its hot reload, even if this caller disabled a separate relaunch.
        return response(state, { ok: true, account: latest, relaunching: true, manualRestartRequired: false });
      } catch (error) { state.pendingSwitch = null; confirmedEmail = ''; save(state); throw error; }
    },
    renameAccount(accountId, alias = '') {
      const state = load(); const target = targetOf(state, accountId); target.alias = text(alias, 40); save(state);
      return response(state, { ok: true, account: target });
    },
    setAccountNote(accountId, note = '') {
      if (typeof accountId !== 'string' || !accountId.trim()) throw new Error('账号 ID 无效');
      if (note != null && typeof note !== 'string') throw new Error('备注格式无效');
      const state = load(); const target = targetOf(state, accountId.trim());
      target.note = sanitizeAccountNote(note); save(state);
      return response(state, { ok: true, account: target });
    },
    setDisabled(accountId, disabled) {
      const state = load(); const target = targetOf(state, accountId); target.disabled = Boolean(disabled); save(state);
      return response(state, { ok: true, account: target });
    },
    reorderAccounts(orderedIds = []) {
      if (!Array.isArray(orderedIds)) throw new Error('排序参数无效');
      const state = load(); const ids = [...new Set(orderedIds.filter(id => typeof id === 'string'))];
      state.accounts = [...ids.map(id => state.accounts.find(a => a.id === id)).filter(Boolean), ...state.accounts.filter(a => !ids.includes(a.id))]; save(state);
      return response(state, { ok: true });
    },
    async removeAccount(accountId) {
      const state = await readHost(); requireSupported(); assertIdle(state);
      const target = targetOf(state, accountId);
      if (target.email === currentEmail || target.id === state.activeId) throw new Error('请先切换到其他账号后再移除');
      if (typeof hostAccounts?.remove !== 'function') throw new Error('Host remove unavailable');
      const removed = await hostAccounts.remove(target.email);
      reconcileMutation(state, removed); requireSupported();
      if (Array.isArray(removed?.accounts) && state.accounts.some(a => a.email === target.email && a.hasCredential)) throw new Error('Host account removal was not confirmed');
      state.accounts = state.accounts.filter(a => a.id !== accountId);
      if (state.recoverySlot?.id === accountId) state.recoverySlot = null;
      hostRes.accounts = hostRes.accounts.filter(a => a.email !== target.email);
      save(state); return response(state, { ok: true });
    },
    refreshCredentials(opts) { return store.refreshCredentialsAsync(opts); },
    async refreshCredentialsAsync({ accountId = '' } = {}) {
      const state = await readHost(); requireSupported();
      const targets = accountId ? [targetOf(state, accountId)] : state.accounts;
      const valid = targets.filter(a => a.hasCredential && !a.needsRefresh && !a.refreshError).length;
      return response(state, { ok: true, checked: targets.length, valid, invalid: targets.length - valid, ...(accountId ? { account: targets[0] } : {}) });
    },
    refreshLocalQuotas({ accountId = '' } = {}) {
      const state = load(); const targets = accountId ? [targetOf(state, accountId)] : state.accounts;
      let updatedBuckets = 0;
      for (const account of targets) {
        if (account.id === state.activeId) continue;
        for (const group of account.groups) for (const bucket of group.buckets) {
          const afterReset = Number.isFinite(account.syncedAtMs) && Number.isFinite(bucket.resetTimeMs) && account.syncedAtMs >= bucket.resetTimeMs;
          if (Number.isFinite(bucket.resetTimeMs) && !afterReset && now() >= bucket.resetTimeMs && bucket.remainingFraction != null && bucket.remainingFraction < 1) { bucket.remainingFraction = 1; updatedBuckets++; }
        }
      }
      save(state); return response(state, { ok: true, updatedBuckets });
    },
    pickAutoSwitch(depletedGroupKey = '', { activeModel = '', autoSwitchQuotaGroup = 'any' } = {}) {
      const state = load();
      const ts = now();
      const elapsed = ts - (state.lastAutoSwitchAtMs || 0);
      const cooldownRemainingMs = elapsed < AUTO_SWITCH_COOLDOWN_MS ? AUTO_SWITCH_COOLDOWN_MS - elapsed : 0;
      const ranked = rankAutoSwitchCandidates(state.accounts, state.activeId, depletedGroupKey, ts, 0.05, { activeModel, autoSwitchQuotaGroup });
      const candidates = ranked.map(item => metadata(item.acct));
      return clone({ candidate: candidates[0] || null, candidates, cooldownRemainingMs });
    }
  };
  return store;
}

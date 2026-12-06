import { compareVersions, createUpdateFetcher, githubRepository } from './updates.mjs';
export const UPSTREAM_REPOSITORY = 'WhiteBr1ck/agy-powertools';
export const FORK_REPOSITORY = 'cocihateu/agy-powertools';
export async function checkUpstreamUpdates({ currentVersion, fetcher, dataDir, home, env, channel = 'stable' } = {}) {
  const doFetch = fetcher || createUpdateFetcher({ dataDir, home, env });
  currentVersion=String(currentVersion || '').replace(/(?:\.fork)?-native\.\d+$/,'');
  const effectiveChannel = channel === 'beta' || /-beta\./.test(currentVersion) ? 'beta' : 'stable';
  const url = `https://api.github.com/repos/${UPSTREAM_REPOSITORY}/releases` + (effectiveChannel === 'beta' ? '?per_page=10' : '/latest');
  const response = await doFetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-powertools-native-api' }, signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (response.redirected || (response.url && response.url !== url)) throw Error('Unexpected upstream metadata redirect');
  const base = { upstream: true, canInstall: false, currentVersion, forkUrl: `https://github.com/${FORK_REPOSITORY}`, releaseUrl: `https://github.com/${UPSTREAM_REPOSITORY}/releases` };
  if (response.status === 404) { await response.body?.cancel(); return { ...base, status: 'no-release' }; }
  if ([403, 429].includes(response.status)) { await response.body?.cancel(); return { ...base, status: 'rate-limited' }; }
  if (!response.ok) { await response.body?.cancel(); throw Error(`Upstream metadata HTTP ${response.status}`); }
  let bytes = 0; const chunks = [];
  for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 1024 * 1024) throw Error('Upstream metadata too large'); chunks.push(chunk); }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const candidates = (Array.isArray(parsed) ? parsed : [parsed]).filter(release => !release.draft && (effectiveChannel === 'beta' || !release.prerelease) && compareVersions(release.tag_name, currentVersion) !== null);
  candidates.sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  if (!candidates.length) return { ...base, status: 'no-release' };
  const release = candidates[0];
  return { ...base, status: compareVersions(release.tag_name, currentVersion) > 0 ? 'available' : 'current', version: release.tag_name.replace(/^v/, ''), notes: String(release.body || '').slice(0, 6000) };
}

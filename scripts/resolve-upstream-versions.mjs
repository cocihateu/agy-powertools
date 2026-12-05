import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
const VERSION_PATHS = {
  'package.json': [['version']],
  'package-lock.json': [['version'], ['packages', '', 'version']],
  'plugin.json': [['version']],
  'sidecars/inspector/sidecar.json': [['env', 'AGY_POWERTOOLS_VERSION']],
};
function withoutVersion(value, fields) {
  const result = structuredClone(value);
  for (const field of fields) {
    let parent = result;
    for (const key of field.slice(0, -1)) parent = parent?.[key];
    if (parent && typeof parent === 'object') delete parent[field.at(-1)];
  }
  return result;
}
function versionAt(value, fields) {
  return fields.map(field => field.reduce((current, key) => current?.[key], value));
}
export function selectUpstreamVersion(file, baseText, oursText, theirsText) {
  const fields = VERSION_PATHS[file];
  if (!fields) throw Error(`Requires manual resolution: ${file}`);
  const [base, ours, theirs] = [baseText, oursText, theirsText].map(text => JSON.parse(text));
  // Discard only our historical build stamp, never local branding, dependencies,
  // commands, descriptions or other source changes. Upstream metadata is retained.
  if (!isDeepStrictEqual(withoutVersion(base, fields), withoutVersion(ours, fields))) {
    throw Error(`Non-version fork changes in ${file}; refusing automatic resolution`);
  }
  const versions = versionAt(theirs, fields);
  if (!versions.length || versions.some(version => typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))) throw Error(`Invalid upstream version in ${file}`);
  if (new Set(versions).size !== 1) throw Error(`Inconsistent upstream versions in ${file}`);
  return theirsText;
}
export function resolveUpstreamVersions(repo = process.cwd()) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('rev-parse', '--verify', 'MERGE_HEAD');
  const conflicts = git('diff', '--name-only', '--diff-filter=U', '-z').split('\0').filter(Boolean);
  if (!conflicts.length) return [];
  // Preflight every conflict before changing any file. If source conflicts exist,
  // return failure so the workflow aborts the entire candidate merge.
  const replacements = conflicts.map(file => {
    if (!Object.hasOwn(VERSION_PATHS, file)) throw Error(`Requires manual resolution: ${file}`);
    const contents = selectUpstreamVersion(file, git('show', `:1:${file}`), git('show', `:2:${file}`), git('show', `:3:${file}`));
    return { file, contents };
  });
  for (const {file,contents} of replacements) fs.writeFileSync(path.join(repo, file), contents);
  git('add', '--', ...replacements.map(item => item.file));
  return replacements.map(item => item.file);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify({ resolvedVersionFiles: resolveUpstreamVersions() })); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

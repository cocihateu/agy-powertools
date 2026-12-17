import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADER_VERSION_RE = /^([ \t]*const version[ \t]*=[ \t]*')([^']+)(';[ \t]*\r?)$/gm;

function prepareRuntimeStamp(file, nextVersion, allowedVersions) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const header = lines.slice(0, 25).join('\n');
  const matches = [...header.matchAll(HEADER_VERSION_RE)];
  if (matches.length !== 1) throw Error(`Expected 1 version header in ${path.basename(file)}, found ${matches.length}`);
  const match = matches[0];
  if (!allowedVersions.has(match[2])) throw Error(`Unexpected version in ${path.basename(file)}: ${match[2]}`);
  const stampedHeader = header.slice(0, match.index) + `${match[1]}${nextVersion}${match[3]}` + header.slice(match.index + match[0].length);
  const rest = lines.slice(25);
  return { file, content: rest.length ? `${stampedHeader}\n${rest.join('\n')}` : stampedHeader };
}

function upstreamIdentity(version) {
  const upstreamVersion = String(version || '').replace(/\+.*$/, '').replace(/(?:\.fork)?-native\.\d+$/, '');
  const base = upstreamVersion.replace(/-.*$/, '');
  if (!/^\d+\.\d+\.\d+$/.test(base)) throw Error('Invalid upstream version');
  return { upstreamVersion, base };
}

export function nativeTagPrefix(version) {
  const { upstreamVersion, base } = upstreamIdentity(version);
  return upstreamVersion !== base ? `${upstreamVersion}.fork` : base;
}

export function stampNativeRelease(root = defaultRoot, run = '') {
  if (!/^\d{1,10}$/.test(String(run || ''))) throw Error('Expected a numeric CI build number');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { upstreamVersion, base } = upstreamIdentity(pkg.version);
  // Keep upstream prerelease identifiers intact so beta numbers sort numerically.
  // Both stable and beta fork builds retain the old updater's -native.N suffix.
  const version = `${nativeTagPrefix(pkg.version)}-native.${run}`;
  const allowedVersions = new Set([pkg.version, upstreamVersion, base]);

  const writes = [];
  for (const name of ['package.json', 'plugin.json']) {
    const file = path.join(root, name);
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    obj.version = version;
    writes.push({ file, content: JSON.stringify(obj, null, 2) + '\n' });
  }
  const sidecarFile = path.join(root, 'sidecars/inspector/sidecar.json');
  const manifest = JSON.parse(fs.readFileSync(sidecarFile, 'utf8'));
  if (!manifest.env || typeof manifest.env !== 'object') throw Error('Invalid sidecar.json env block');
  manifest.env.AGY_POWERTOOLS_VERSION = version;
  writes.push({ file: sidecarFile, content: JSON.stringify(manifest, null, 2) + '\n' });

  const lockFile = path.join(root, 'package-lock.json');
  if (fs.existsSync(lockFile)) {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    lock.version = version;
    if (lock.packages?.['']) lock.packages[''].version = version;
    writes.push({ file: lockFile, content: JSON.stringify(lock, null, 2) + '\n' });
  }

  for (const rel of ['lib/native-client.js', 'lib/native-ui.js']) {
    writes.push(prepareRuntimeStamp(path.join(root, rel), version, allowedVersions));
  }

  for (const entry of writes) fs.writeFileSync(entry.file, entry.content);
  return { version, files: writes.map(entry => path.relative(root, entry.file).replaceAll('\\', '/')) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--tag-prefix') {
    const pkg = JSON.parse(fs.readFileSync(path.join(defaultRoot, 'package.json'), 'utf8'));
    console.log(nativeTagPrefix(pkg.version));
  } else {
    console.log(stampNativeRelease(defaultRoot, process.argv[2]).version);
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stampNativeRelease, nativeTagPrefix } from '../scripts/stamp-native-release.mjs';
import { execFileSync } from 'node:child_process';
import { compareVersions } from '../lib/updates.mjs';
import { collectPackage, encodePackage, decodePackage, validatePackage, sha256 } from '../lib/package.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function copySourceTree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-native-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(repoRoot, root, {
    recursive: true,
    filter: src => !['.git', 'node_modules', 'dist'].includes(path.basename(src))
  });
  return root;
}

function readHeaderVersion(file) {
  const header = fs.readFileSync(file, 'utf8').split(/\r?\n/, 25).join('\n');
  return header.match(/^[ \t]*const version[ \t]*=[ \t]*'([^']+)';[ \t]*$/m)?.[1] || '';
}

function makeNativeVmContext(origin) {
  const attrs = new Set();
  const makeNode = () => ({
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    children: [],
    isConnected: false,
    append(child) { child.isConnected = true; this.children.push(child); },
    setAttribute() {},
    addEventListener() {},
    remove() { this.isConnected = false; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  });
  const head = makeNode();
  const body = makeNode();
  const document = {
    readyState: 'complete',
    head,
    body,
    documentElement: {
      style: { setProperty() {}, removeProperty() {} },
      toggleAttribute(name, force) { if (force === undefined ? !attrs.has(name) : force) attrs.add(name); else attrs.delete(name); },
      removeAttribute(name) { attrs.delete(name); },
      hasAttribute(name) { return attrs.has(name); }
    },
    createElement() { return makeNode(); },
    addEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
  const Sy = () => null;
  Sy.displayName = 'CompactTooltipBaseUi';
  const Proto = { CascadeConfigSchema: {} };
  const AnnProto = { ConversationAnnotationsSchema: {} };
  const Kc = x => x;
  const ctx = vm.createContext({
    AbortController,
    AbortSignal,
    URL,
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    MutationObserver: class { observe() {} disconnect() {} },
    location: { origin, pathname: '/' },
    document,
    React: { createElement() { return {}; }, Fragment: Symbol('Fragment') },
    ReactDOM: { createRoot() { throw new Error('No DOM roots expected in version check'); } },
    createFileRoute: () => opts => opts,
    HC: () => ({ defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1 }),
    IC: () => ({ startDragTracking: 1, tag: 'popover-trigger-element', asChild: 1 }),
    JC: () => ({ scrollContainerClassName: 1, arrowNavigable: 1, matchTriggerWidth: 1 }),
    KC: () => ({ asChild: 1, isMobile: 1, setIsOpen: 1 }),
    GC: () => ({ tooltipPlace: 1, secondaryAction: 1, tag: 'main-row-trigger' }),
    Uy: () => ({ paddingClassName: 1, computedAriaLabel: 1, asChild: 1 }),
    XP: null,
    UP: null,
    TP: () => 'agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border',
    VP: () => ({ headerRight: 1, defaultCollapsed: 1, forceExpanded: 1 }),
    dq: null,
    k0: null,
    Sy,
    kT: () => ({ ownsHighlight: 1, onHighlightExit: 1, onSearchQueryChange: 1 }),
    lT: null,
    mT: () => ({ collisionBoundary: 1, pad: 1, alignOffset: 1, keepMounted: 1 }),
    nT: () => ({ highlighted: 1, selected: 1, action: 1, description: 1, managedHighlight: 1 }),
    HU: s => s.sourceTrajectoryStepInfo?.stepIndex,
    Kc,
    segmentFn: () => ({ getStepRendererConfig: 1, hasBeenCollapsed: 1, leadingSteps: 1 }),
    menuFn: null,
    Proto,
    AnnProto,
    Wz: null,
    sidebarItems: function () { return { onlyShowFirstFewConvos: 1, showMore: 'show-more-', label: 'See all (' }; },
    Wb: null,
    IJ: null,
    LN: null
  });
  ctx.window = ctx;
  ctx.top = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(`
    var resolveFn = function(checkpointConfig=void 0){ const x=Kc(Proto.CascadeConfigSchema, checkpointConfig); return { lookupCustomModelInfo: x, customModelInfoOverride: 1 }; };
    var XP = ({}) => ({ onCheckedChange: 1, desc: "aria-describedby", role:"switch" });
    var UP = ({label:a}) => ({ rightElement: a, extraContent: 1, descriptionId: 1 });
    var dq = ({name:a}) => ({ cls: "google-symbols", kind: "Icon", a });
    var k0 = ({trigger:a}) => ({ triggerVisible: a, onCollapseComplete: 1, defaultExpanded: 1 });
    var lT = () => ({ asChild: 1, openOnHover: 1, closeDelay: 1, attr: "data-no-drag" });
    var menuFn = function m(a,{onRenameClick:b}){ return { b, onRestoreClick: 1, onCreateGroup: 1 }; };
    var Wz = ({children:c}) => ({ closeButtonPosition: 1, scrollToBottomOnOpen: 1, c });
    var Wb = x => { const o = Object.create(null); o.$typeName=x.members+'oneof'; return o; };
    var IJ = s => { const x = {}; x._dirtyElements=1; x._dirtyLeaves=1; x._parsed=!0; return JSON.parse(s); };
    var LN = s => JSON.stringify({ version:1, singleParagraph: s, type:"root" });
  `, ctx);
  return ctx;
}

test('stampNativeRelease stamps manifests and runtime scripts consistently and validatePackage enforces it', t => {
  const copy = copySourceTree(t);
  const pkgBefore = JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'));
  const expectedVersion = pkgBefore.version.includes('-') ? `${pkgBefore.version}.fork-native.3` : `${pkgBefore.version}-native.3`;

  const stamped = stampNativeRelease(copy, '3');
  assert.equal(stamped.version, expectedVersion);

  assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8')).version, expectedVersion);
  assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'plugin.json'), 'utf8')).version, expectedVersion);
  assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'package-lock.json'), 'utf8')).version, expectedVersion);
  assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'package-lock.json'), 'utf8')).packages[''].version, expectedVersion);
  assert.equal(JSON.parse(fs.readFileSync(path.join(copy, 'sidecars/inspector/sidecar.json'), 'utf8')).env.AGY_POWERTOOLS_VERSION, expectedVersion);
  assert.equal(readHeaderVersion(path.join(copy, 'lib/native-client.js')), expectedVersion);
  assert.equal(readHeaderVersion(path.join(copy, 'lib/native-ui.js')), expectedVersion);

  const bundle = collectPackage(copy);
  assert.equal(bundle.version, expectedVersion);
  assert.doesNotThrow(() => decodePackage(encodePackage(bundle), expectedVersion));

  for (const rel of ['lib/native-client.js', 'lib/native-ui.js']) {
    const broken = structuredClone(bundle);
    const entry = broken.files.find(f => f.path === rel);
    const reverted = Buffer.from(
      Buffer.from(entry.data, 'base64').toString('utf8').replace(expectedVersion, pkgBefore.version)
    );
    entry.data = reverted.toString('base64');
    entry.sha256 = sha256(reverted);
    assert.throws(() => validatePackage(broken, expectedVersion), /渲染脚本版本不一致/);
  }
});

test('stampNativeRelease preflights runtime headers atomically before writing any file', t => {
  const copy = copySourceTree(t);
  const pkgPath = path.join(copy, 'package.json');
  const pluginPath = path.join(copy, 'plugin.json');
  const sidecarPath = path.join(copy, 'sidecars/inspector/sidecar.json');
  const clientPath = path.join(copy, 'lib/native-client.js');
  const uiPath = path.join(copy, 'lib/native-ui.js');

  const before = Object.fromEntries([pkgPath, pluginPath, sidecarPath, clientPath].map(p => [p, fs.readFileSync(p, 'utf8')]));
  fs.writeFileSync(uiPath, '(() => {\n  console.log("missing header version");\n})();\n');

  assert.throws(() => stampNativeRelease(copy, '9'), /Expected 1 version header/);
  for (const [p, content] of Object.entries(before)) {
    assert.equal(fs.readFileSync(p, 'utf8'), content, `${path.basename(p)} must remain untouched on preflight failure`);
  }
});

test('stamped nativeSource boots matching UI/adapter versions so poll check never triggers dispose/reinject loop', async t => {
  const copy = copySourceTree(t);
  const { version } = stampNativeRelease(copy, '3');
  const hostMod = await import(pathToFileURL(path.join(copy, 'lib/native-host.mjs')).href);
  const expectedHash = hostMod.nativeBundleHash();
  const origin = 'https://127.0.0.1:54308';
  const dataDir = path.join(copy, '.test-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = hostMod.nativeSource(origin, ['resolveFn'], { dataDir });

  const ctx = makeNativeVmContext(origin);
  vm.runInContext(source, ctx);

  assert.equal(ctx.__agyNativeAdapter?.version, version);
  assert.equal(ctx.__agyNativeAdapter?.bundleHash, expectedHash);
  assert.equal(ctx.__agyPowertools?.version, version);
  assert.equal(ctx.__agyPowertools?.bundleHash, expectedHash);
  assert.equal(ctx.__agyPowertools?.status?.healthy, true);

  let disposeCalls = 0;
  const origDispose = ctx.__agyPowertools.dispose;
  ctx.__agyPowertools.dispose = () => {
    disposeCalls += 1;
    return origDispose();
  };

  // Mirror exact restore check from lib/native-host.mjs poll()
  const pollExpr = `location.origin===${JSON.stringify(origin)} ? ({restore:(!globalThis.__agyPowertools||globalThis.__agyPowertools.version!==${JSON.stringify(version)}||globalThis.__agyPowertools.bundleHash!==${JSON.stringify(expectedHash)}||globalThis.__agyPowertools.status?.healthy===false) && !globalThis.__agyNativeBootPending && !globalThis.__agyPowertoolsPending && document.readyState!=='loading'}) : null`;

  for (let i = 0; i < 3; i += 1) {
    const status = vm.runInContext(pollExpr, ctx);
    assert.equal(status.restore, false, `poll iteration ${i} must not trigger restore`);
    assert.equal(disposeCalls, 0);
  }

  // Simulate stale version, stale hash, or unhealthy state -> restore flips true
  ctx.__agyPowertools.version = '2.19.18';
  assert.equal(vm.runInContext(pollExpr, ctx).restore, true);
  ctx.__agyPowertools.version = version;
  ctx.__agyPowertools.bundleHash = '0000000000000000';
  assert.equal(vm.runInContext(pollExpr, ctx).restore, true);
  ctx.__agyPowertools.bundleHash = expectedHash;
  Object.defineProperty(ctx.__agyPowertools, 'status', { configurable: true, get: () => ({ healthy: false }) });
  assert.equal(vm.runInContext(pollExpr, ctx).restore, true);
});


test('stable and beta stamps preserve upstream identity and support restamping', t => {
  const copy = copySourceTree(t);
  for (const [upstream, expected] of [
    ['2.19.19', '2.19.19-native.1'],
    ['2.20.0-beta.19', '2.20.0-beta.19.fork-native.1'],
    ['2.20.0-beta.19.fork-native.7', '2.20.0-beta.19.fork-native.1'],
  ]) {
    const pkgPath = path.join(copy, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = upstream;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    for (const rel of ['lib/native-client.js', 'lib/native-ui.js']) {
      const file = path.join(copy, rel);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^([ \t]*const version[ \t]*=[ \t]*')[^']+(';[ \t]*\r?)$/m, `$1${upstream}$2`));
    }
    assert.equal(stampNativeRelease(copy, '1').version, expected);
    assert.match(expected, /-native\.\d+$/, 'installed native.3 updater must accept this suffix');
    const bundle = collectPackage(copy);
    assert.doesNotThrow(() => decodePackage(encodePackage(bundle), expected));
  }
});

test('native beta release ordering keeps numeric beta and fork build identifiers', () => {
  const versions = ['2.19.19-native.3', '2.20.0-beta.9.fork-native.1', '2.20.0-beta.19.fork-native.1', '2.20.0-beta.19.fork-native.2', '2.20.0-beta.20.fork-native.1', '2.20.0-native.1'];
  for (let i = 1; i < versions.length; i++) assert.equal(compareVersions(versions[i - 1], versions[i]), -1);
});


test('nativeTagPrefix preserves upstream beta namespace and matches release CLI', () => {
  assert.equal(nativeTagPrefix('2.19.19'), '2.19.19');
  assert.equal(nativeTagPrefix('2.19.19-native.3'), '2.19.19');
  assert.equal(nativeTagPrefix('2.20.0-beta.19'), '2.20.0-beta.19.fork');
  assert.equal(nativeTagPrefix('2.20.0-beta.19.fork-native.7'), '2.20.0-beta.19.fork');
  assert.equal(nativeTagPrefix('2.20.0-beta.19+build.9'), '2.20.0-beta.19.fork');
  assert.throws(() => nativeTagPrefix('bad'), /Invalid upstream version/);
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const before = fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8');
  const prefix = execFileSync(process.execPath, [path.join(repoRoot, 'scripts/stamp-native-release.mjs'), '--tag-prefix'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.equal(prefix, nativeTagPrefix(pkg.version));
  assert.equal(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'), before, '--tag-prefix never stamps source manifests');
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/native-release.yml'), 'utf8');
  assert.match(workflow, /tag_prefix=\$\(node scripts\/stamp-native-release\.mjs --tag-prefix\)/);
});


test('manual fork update guard disables automation without clobbering beta channel', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'lib/native-ui.js'), 'utf8');
  const guard = source.match(/const applyOptions=\([^)]*\)=>\{(if\(globalThis\.__agyProject\?\.manualUpdatesOnly\)\{[^}]*\})/);
  assert.ok(guard, 'applyOptions retains manual update guard');
  for (const channel of ['beta', 'stable']) {
    const options = { autoCheckUpdates: true, autoInstallUpdates: true, updateChannel: channel };
    const ctx = vm.createContext({ __agyProject: { manualUpdatesOnly: true }, options });
    vm.runInContext(guard[1], ctx);
    assert.equal(options.autoCheckUpdates, false);
    assert.equal(options.autoInstallUpdates, false);
    assert.equal(options.updateChannel, channel, 'host-provided channel remains authoritative');
  }
  assert.match(source, /if \(globalThis\.__agyProject\?\.manualUpdatesOnly\) return false;/);
  assert.match(source, /if \(!globalThis\.__agyProject\?\.manualUpdatesOnly\) \{\s*updateCheckStartupTimer/);
});

test('native-release workflow verifies runtime script headers using at least the stamper line window', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/native-release.yml'), 'utf8');
  const match = workflow.match(/\.split\(\/\\r\?\\n\/,\s*(\d+)\)\.join\('\\n'\)/);
  assert.ok(match, 'native-release.yml must inspect runtime script header lines');
  const windowLines = Number(match[1]);
  assert.ok(windowLines >= 25, `Expected workflow header window >= 25, got ${windowLines}`);
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  for (const rel of ['lib/native-client.js', 'lib/native-ui.js']) {
    const header = fs.readFileSync(path.join(repoRoot, rel), 'utf8').split(/\r?\n/, windowLines).join('\n');
    const verMatch = header.match(/^[ \t]*const version[ \t]*=[ \t]*'([^']+)';[ \t]*$/m);
    assert.equal(verMatch?.[1], pkg.version, `${rel} version header must fall within the first ${windowLines} lines`);
  }
});

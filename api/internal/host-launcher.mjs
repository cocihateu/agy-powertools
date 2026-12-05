import { existsSync, lstatSync, readFileSync, statSync, openSync, readSync, closeSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { atomicWriteJson } from '../../lib/atomic-fs.mjs';

export const HOST_WINDOWS_DIRECT_LAUNCHER_NAME = 'Antigravity Lab (Powertools).lnk';
export const HOST_WINDOWS_DIRECT_LAUNCHER_MARKER = 'agy-powertools-host-direct-launcher';
const HOST_WINDOWS_DIRECT_LAUNCHER_DESCRIPTION = `Antigravity Lab (Powertools) Direct Launcher [${HOST_WINDOWS_DIRECT_LAUNCHER_MARKER}]`;
const DEBUG_FLAG = '--remote-debugging-port=0';
const DISALLOWED_HOST_BASENAMES = new Set([
  'antigravity.exe',
  'node.exe',
  'agy-node.exe',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe'
]);

function readJson(filePath, fallback = {}) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  atomicWriteJson(filePath, value, { mode: 0o600 });
}

function isWindowsStylePath(filePath) {
  return /^[a-zA-Z]:[\\/]|^\\\\/.test(String(filePath || ''));
}

function hostDirname(filePath) {
  return isWindowsStylePath(filePath) ? win32.dirname(filePath) : dirname(filePath);
}

function containsFoldedBytes(buf, lowerAsciiToken, stride = 1) {
  const len = lowerAsciiToken.length;
  if (!len || buf.length < len * stride) return false;
  const maxStart = buf.length - len * stride;
  for (let i = 0; i <= maxStart; i++) {
    let ok = true;
    for (let j = 0; j < len; j++) {
      const idx = i + j * stride;
      if (stride === 2 && buf[idx + 1] !== 0) {
        ok = false;
        break;
      }
      let byte = buf[idx];
      if (byte >= 65 && byte <= 90) byte += 32;
      if (byte !== lowerAsciiToken.charCodeAt(j)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function readWindowsShortcutBytes(filePath) {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(256 * 1024);
      const bytesRead = readSync(fd, chunk, 0, chunk.length, 0);
      return chunk.subarray(0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isSymlinkPath(filePath) {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isHostShortcutName(filePath) {
  return win32.basename(String(filePath || '')).toLowerCase() === HOST_WINDOWS_DIRECT_LAUNCHER_NAME.toLowerCase();
}

function samePathInsensitive(a, b) {
  if (!a || !b) return false;
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}

function isStrictChildPath(parentDir, targetPath) {
  if (!parentDir || !targetPath) return false;
  const base = resolve(parentDir);
  const target = resolve(targetPath);
  const cmpBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const cmpTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(cmpBase, cmpTarget);
  if (!rel || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.length > 0 && parts.every(part => part && part !== '.' && part !== '..');
}

function isOwnedHostWindowsShortcut(filePath) {
  if (!isHostShortcutName(filePath) || !existsSync(filePath) || isSymlinkPath(filePath)) return false;
  try {
    if (!lstatSync(filePath).isFile()) return false;
  } catch {
    return false;
  }
  const buf = readWindowsShortcutBytes(filePath);
  if (!buf) return false;
  // Scan raw bytes (ASCII stride=1 and UTF-16LE stride=2) to avoid Node 24 utf16le binary decoding issues.
  return (
    containsFoldedBytes(buf, HOST_WINDOWS_DIRECT_LAUNCHER_MARKER, 1) ||
    containsFoldedBytes(buf, HOST_WINDOWS_DIRECT_LAUNCHER_MARKER, 2)
  );
}

export function resolveHostWindowsExecutable(execPath) {
  if (typeof execPath !== 'string') return '';
  const trimmed = execPath.trim();
  if (!trimmed || /[\x00-\x1f\x7f"]/.test(trimmed)) return '';
  if (!isAbsolute(trimmed) && !win32.isAbsolute(trimmed)) return '';
  const base = win32.basename(trimmed);
  if (!/\.exe$/i.test(base) || DISALLOWED_HOST_BASENAMES.has(base.toLowerCase())) return '';
  try {
    const lst = lstatSync(trimmed);
    if (lst.isSymbolicLink()) return '';
    if (!statSync(trimmed).isFile()) return '';
    return isWindowsStylePath(trimmed) ? win32.resolve(trimmed) : resolve(trimmed);
  } catch {
    return '';
  }
}

export function hostWindowsDirectLauncherCliCommand(sourceExe) {
  return sourceExe ? `"${sourceExe}" ${DEBUG_FLAG}` : '';
}

function hostWindowsCandidatePaths({ home = homedir(), env = process.env, desktopDir = '', sandbox = false } = {}) {
  if (desktopDir) return [join(desktopDir, HOST_WINDOWS_DIRECT_LAUNCHER_NAME)];
  const dirs = [join(home, 'Desktop')];
  if (!sandbox) {
    if (env?.OneDrive) dirs.push(join(env.OneDrive, 'Desktop'));
    if (env?.OneDriveCommercial) dirs.push(join(env.OneDriveCommercial, 'Desktop'));
  }
  const seen = new Set();
  const paths = [];
  for (const dir of dirs) {
    const candidate = join(dir, HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
    const key = resolve(candidate).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      paths.push(candidate);
    }
  }
  return paths;
}

function defaultHostShortcutPath({ home = homedir(), env = process.env, desktopDir = '', sandbox = false } = {}) {
  if (desktopDir) return join(desktopDir, HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
  if (!sandbox) {
    for (const candidate of hostWindowsCandidatePaths({ home, env, sandbox: false })) {
      if (isOwnedHostWindowsShortcut(candidate)) return candidate;
    }
    const localDesktop = join(home, 'Desktop');
    if (!existsSync(localDesktop)) {
      if (env?.OneDrive && existsSync(join(env.OneDrive, 'Desktop'))) {
        return join(env.OneDrive, 'Desktop', HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
      }
      if (env?.OneDriveCommercial && existsSync(join(env.OneDriveCommercial, 'Desktop'))) {
        return join(env.OneDriveCommercial, 'Desktop', HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
      }
    }
  }
  return join(home, 'Desktop', HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
}

function resolveActiveHostShortcutPath({ home = homedir(), env = process.env, dataDir, desktopDir = '', sandbox = false } = {}) {
  if (desktopDir) return join(desktopDir, HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
  const resolvedDataDir = dataDir || join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  const state = readJson(join(resolvedDataDir, 'launcher-state.json'), {});
  const recorded = typeof state?.hostWindowsDirectLauncherPath === 'string' ? state.hostWindowsDirectLauncherPath.trim() : '';
  if (
    recorded &&
    isHostShortcutName(recorded) &&
    (!sandbox || isStrictChildPath(home, recorded)) &&
    isOwnedHostWindowsShortcut(recorded)
  ) {
    return recorded;
  }
  return defaultHostShortcutPath({ home, env, desktopDir, sandbox });
}

function defaultRunPowerShell(script, psEnv = process.env) {
  const systemRoot =
    psEnv?.SystemRoot ||
    psEnv?.SYSTEMROOT ||
    psEnv?.windir ||
    psEnv?.WINDIR ||
    process.env.SystemRoot ||
    process.env.WINDIR ||
    'C:\\Windows';
  const systemPs = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psExe = existsSync(systemPs) ? systemPs : 'powershell.exe';
  const result = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, ...psEnv }
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
    error: result.error || null
  };
}

function normalizePowerShellResult(raw) {
  if (raw === null || raw === undefined || raw === false) {
    return { ok: false, stdout: '', stderr: '' };
  }
  if (typeof raw === 'string') {
    return { ok: true, stdout: raw.trim(), stderr: '' };
  }
  if (typeof raw === 'object') {
    return {
      ok: Boolean(raw.ok),
      stdout: String(raw.stdout ?? '').trim(),
      stderr: String(raw.stderr ?? '').trim()
    };
  }
  return { ok: false, stdout: '', stderr: '' };
}

export function createHostWindowsLauncher({
  execPath = process.execPath,
  home = homedir(),
  env = process.env,
  dataDir,
  platform = process.platform,
  desktopDir = '',
  sandbox = false,
  runPowerShell = defaultRunPowerShell,
  spawnProcess = spawn
} = {}) {
  const resolvedDataDir = dataDir || join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  const stateFile = join(resolvedDataDir, 'launcher-state.json');

  // Always use the bound real user home/desktopDir/dataDir, ignoring any maintenanceHome passed by native-host RPC handlers.
  function inspect() {
    const sourceExe = platform === 'win32' ? resolveHostWindowsExecutable(execPath) : '';
    const supported = platform === 'win32' && Boolean(sourceExe);
    const cliCommand = hostWindowsDirectLauncherCliCommand(sourceExe);
    if (!supported) {
      return {
        supported: false,
        exists: false,
        optIn: false,
        managedByHost: true,
        shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
        shortcutPath: '',
        appPath: '',
        cliCommand: '',
        sourceExe: '',
        iconUpToDate: false
      };
    }
    const state = readJson(stateFile, {});
    const shortcutPath = resolveActiveHostShortcutPath({ home, env, dataDir: resolvedDataDir, desktopDir, sandbox });
    const exists = isOwnedHostWindowsShortcut(shortcutPath);
    const iconUpToDate = Boolean(
      exists &&
      (!state?.hostWindowsDirectLauncherSourceExe || samePathInsensitive(state.hostWindowsDirectLauncherSourceExe, sourceExe))
    );
    return {
      supported: true,
      exists,
      optIn: Boolean(state?.hostWindowsDirectLauncherOptIn),
      managedByHost: true,
      shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
      shortcutPath,
      appPath: shortcutPath,
      cliCommand,
      sourceExe,
      iconUpToDate
    };
  }

  function create() {
    if (platform !== 'win32') {
      throw new Error('Windows direct launcher is only supported on Windows.');
    }
    const sourceExe = resolveHostWindowsExecutable(execPath);
    if (!sourceExe) {
      throw new Error('Current host executable is unavailable for Windows direct shortcut creation.');
    }

    let explicitShortcutPath = '';
    if (sandbox || desktopDir) {
      const targetDesktop = desktopDir || join(home, 'Desktop');
      explicitShortcutPath = join(targetDesktop, HOST_WINDOWS_DIRECT_LAUNCHER_NAME);
      if (!isStrictChildPath(targetDesktop, explicitShortcutPath) || isSymlinkPath(explicitShortcutPath)) {
        throw new Error('Invalid Windows launcher destination path.');
      }
      if (existsSync(explicitShortcutPath) && !isOwnedHostWindowsShortcut(explicitShortcutPath)) {
        throw new Error('Refusing to overwrite unrecognized shortcut at destination path.');
      }
    }

    const psEnv = {
      ...env,
      AGY_HOST_LNK_PATH: explicitShortcutPath,
      AGY_HOST_LNK_NAME: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
      AGY_HOST_LNK_TARGET: sourceExe,
      AGY_HOST_LNK_ARGS: DEBUG_FLAG,
      AGY_HOST_LNK_WORKDIR: hostDirname(sourceExe),
      AGY_HOST_LNK_ICON: `${sourceExe},0`,
      AGY_HOST_LNK_DESC: HOST_WINDOWS_DIRECT_LAUNCHER_DESCRIPTION,
      AGY_HOST_LNK_MARKER: HOST_WINDOWS_DIRECT_LAUNCHER_MARKER
    };

    const script = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      '$lnkPath = $env:AGY_HOST_LNK_PATH',
      'if (-not $lnkPath) {',
      '  $desktop = [Environment]::GetFolderPath("Desktop")',
      '  if (-not $desktop) { throw "Desktop folder not found" }',
      '  $lnkPath = Join-Path $desktop $env:AGY_HOST_LNK_NAME',
      '}',
      'if (Test-Path -LiteralPath $lnkPath) {',
      '  $item = Get-Item -LiteralPath $lnkPath -Force',
      '  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "SYMLINK_SHORTCUT" }',
      '  $wsCheck = New-Object -ComObject WScript.Shell',
      '  $existing = $wsCheck.CreateShortcut($lnkPath)',
      '  $existingDesc = [string]$existing.Description',
      '  if ($existingDesc.IndexOf($env:AGY_HOST_LNK_MARKER, [StringComparison]::OrdinalIgnoreCase) -lt 0) {',
      '    throw "UNRECOGNIZED_SHORTCUT"',
      '  }',
      '}',
      '$dir = Split-Path -Parent $lnkPath',
      'if ($dir -and -not (Test-Path -LiteralPath $dir)) {',
      '  New-Item -ItemType Directory -Path $dir -Force | Out-Null',
      '}',
      '$ws = New-Object -ComObject WScript.Shell',
      '$s = $ws.CreateShortcut($lnkPath)',
      '$s.TargetPath = $env:AGY_HOST_LNK_TARGET',
      '$s.Arguments = $env:AGY_HOST_LNK_ARGS',
      '$s.WorkingDirectory = $env:AGY_HOST_LNK_WORKDIR',
      '$s.IconLocation = $env:AGY_HOST_LNK_ICON',
      '$s.WindowStyle = 1',
      '$s.Description = $env:AGY_HOST_LNK_DESC',
      '$s.Save()',
      'Write-Output $lnkPath'
    ].join('\n');

    const psResult = normalizePowerShellResult(runPowerShell(script, psEnv));
    if (!psResult.ok) {
      const diag = `${psResult.stderr}\n${psResult.stdout}`;
      if (/SYMLINK_SHORTCUT/i.test(diag)) {
        throw new Error('Refusing to overwrite symlinked shortcut at destination path.');
      }
      if (/UNRECOGNIZED_SHORTCUT/i.test(diag)) {
        throw new Error('Refusing to overwrite unrecognized shortcut at destination path.');
      }
      throw new Error('Failed to create Windows direct launcher shortcut.');
    }

    const rawCreated = psResult.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || '';
    const createdPath = rawCreated || explicitShortcutPath || defaultHostShortcutPath({ home, env, desktopDir, sandbox });
    if (!isHostShortcutName(createdPath)) {
      throw new Error('Invalid Windows launcher destination path.');
    }

    const prevState = readJson(stateFile, { shortcuts: [], desktopEntries: [], macApps: [] });
    const prevList = Array.isArray(prevState.hostWindowsDirectLaunchers) ? prevState.hostWindowsDirectLaunchers : [];
    const nextList = prevList.some(p => samePathInsensitive(p, createdPath))
      ? prevList
      : [...prevList, createdPath];
    writeJson(stateFile, {
      ...prevState,
      hostWindowsDirectLaunchers: nextList,
      hostWindowsDirectLauncherOptIn: true,
      hostWindowsDirectLauncherPath: createdPath,
      hostWindowsDirectLauncherSourceExe: sourceExe
    });

    return {
      ok: true,
      supported: true,
      created: true,
      exists: true,
      optIn: true,
      managedByHost: true,
      shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
      shortcutPath: createdPath,
      appPath: createdPath,
      sourceExe,
      iconConfigured: true,
      iconUpToDate: true,
      windowStyle: 1,
      cliCommand: hostWindowsDirectLauncherCliCommand(sourceExe)
    };
  }

  function remove() {
    if (platform !== 'win32') {
      throw new Error('Windows direct launcher is only supported on Windows.');
    }
    const prevState = readJson(stateFile, { shortcuts: [], desktopEntries: [], macApps: [] });
    const shortcutPath = resolveActiveHostShortcutPath({ home, env, dataDir: resolvedDataDir, desktopDir, sandbox });
    if (!isHostShortcutName(shortcutPath)) {
      throw new Error('Refusing to remove invalid Windows launcher path.');
    }
    if (desktopDir && !isStrictChildPath(desktopDir, shortcutPath)) {
      throw new Error('Refusing to remove launcher outside target Desktop folder.');
    }
    if (!desktopDir && sandbox && !isStrictChildPath(home, shortcutPath)) {
      throw new Error('Refusing to remove launcher outside sandbox home.');
    }

    let removed = false;
    if (existsSync(shortcutPath) || isSymlinkPath(shortcutPath)) {
      if (isSymlinkPath(shortcutPath)) {
        throw new Error('Refusing to remove symlinked launcher shortcut.');
      }
      if (!isOwnedHostWindowsShortcut(shortcutPath)) {
        throw new Error('Refusing to remove unrecognized shortcut (missing host direct launcher marker).');
      }
      unlinkSync(shortcutPath);
      removed = true;
    }

    const trackedExtras = Array.isArray(prevState.hostWindowsDirectLaunchers) ? prevState.hostWindowsDirectLaunchers : [];
    for (const extra of trackedExtras) {
      if (!extra || samePathInsensitive(extra, shortcutPath)) continue;
      if (
        isHostShortcutName(extra) &&
        (!desktopDir || isStrictChildPath(desktopDir, extra)) &&
        (!sandbox || isStrictChildPath(home, extra)) &&
        isOwnedHostWindowsShortcut(extra)
      ) {
        try {
          unlinkSync(extra);
          removed = true;
        } catch {}
      }
    }

    if (existsSync(stateFile) || removed) {
      writeJson(stateFile, {
        ...prevState,
        hostWindowsDirectLaunchers: [],
        hostWindowsDirectLauncherOptIn: false,
        hostWindowsDirectLauncherPath: '',
        hostWindowsDirectLauncherSourceExe: ''
      });
    }

    return {
      ok: true,
      supported: true,
      removed,
      exists: false,
      optIn: false,
      managedByHost: true,
      shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
      shortcutPath,
      appPath: shortcutPath,
      cliCommand: hostWindowsDirectLauncherCliCommand(resolveHostWindowsExecutable(execPath))
    };
  }

  function reveal() {
    const shortcutPath = resolveActiveHostShortcutPath({ home, env, dataDir: resolvedDataDir, desktopDir, sandbox });
    if (platform !== 'win32') {
      return {
        ok: false,
        supported: false,
        revealed: false,
        exists: false,
        managedByHost: true,
        shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
        shortcutPath,
        appPath: shortcutPath,
        reason: 'not-win32'
      };
    }
    if (!isOwnedHostWindowsShortcut(shortcutPath)) {
      return {
        ok: false,
        supported: true,
        revealed: false,
        exists: false,
        managedByHost: true,
        shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
        shortcutPath,
        appPath: shortcutPath,
        reason: 'not-found'
      };
    }
    const normalized = /^[a-zA-Z]:[\\/]/.test(shortcutPath) ? shortcutPath.replace(/\//g, '\\') : shortcutPath;
    const clean = normalized.replace(/\\+$/, '').replace(/"/g, '');
    try {
      const child = spawnProcess('explorer.exe', [`/select,"${clean}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true
      });
      child?.on?.('error', () => {});
      child?.unref?.();
      return {
        ok: true,
        supported: true,
        revealed: true,
        exists: true,
        managedByHost: true,
        shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
        shortcutPath,
        appPath: shortcutPath
      };
    } catch (error) {
      return {
        ok: false,
        supported: true,
        revealed: false,
        exists: true,
        managedByHost: true,
        shortcutName: HOST_WINDOWS_DIRECT_LAUNCHER_NAME,
        shortcutPath,
        appPath: shortcutPath,
        reason: error?.message || 'reveal-failed'
      };
    }
  }

  return { inspect, create, remove, reveal };
}

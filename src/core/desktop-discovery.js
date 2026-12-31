import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
// Desktop updates may remove the registered helper version. Stay within the
// same official installed package; never download or implement its IPC here.
export async function resolveDesktopServer(serverPath) {
  try {
    if (!(await fs.stat(serverPath)).isFile()) throw Error('Desktop helper is not a file');
    return serverPath;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const versionDir = path.dirname(serverPath), packageDir = path.dirname(versionDir);
  const versionPattern = /^\d+\.\d+\.\d+$/;
  if (path.basename(serverPath) !== 'server.mjs' || !versionPattern.test(path.basename(versionDir)) ||
      path.basename(packageDir) !== 'codex-app-tools' || path.basename(path.dirname(packageDir)) !== 'openai-bundled') {
    throw Error('Missing Desktop helper is outside the registered official package');
  }
  const packageRoot = await fs.realpath(packageDir);
  const versions = (await fs.readdir(packageDir, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && versionPattern.test(entry.name)).map(entry => entry.name)
    .sort((a, b) => {
      const left = a.split('.').map(Number), right = b.split('.').map(Number);
      for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return right[i] - left[i];
      return 0;
    });
  const available = [];
  for (const version of versions) {
    try {
      const candidate = await fs.realpath(path.join(packageDir, version, 'server.mjs'));
      if (path.relative(packageRoot, candidate) !== path.join(version, 'server.mjs')) throw Error('Desktop helper path was redirected');
      if ((await fs.stat(candidate)).isFile()) available.push(candidate);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (available.length === 1) return available[0];
  if (available.length > 1) throw Object.assign(Error('Registered helper is missing and several installed versions exist; explicit selection required'), { code: 'HELPER_SELECTION_REQUIRED' });
  throw Error('No installed official Desktop helper is available');
}

export function selectDesktopPipe(candidates, preferred) {
  if (!Array.isArray(candidates) || candidates.some(c => !/^\\\\\.\\pipe\\codex-app-tools-[a-f0-9-]+$/i.test(c.pipePath) || !Number.isInteger(c.processId) || c.processId <= 0)) throw Error('Invalid verified Desktop discovery');
  const known = candidates.find(c => c.pipePath === preferred);
  if (known) return known.pipePath;
  if (candidates.length !== 1) throw Error(candidates.length ? 'Multiple Desktop instances; no unambiguous connection' : 'Desktop is not available');
  return candidates[0].pipePath;
}
export async function discoverDesktopPipe(preferred) {
  if (process.platform !== 'win32') throw Error('Desktop auto-discovery requires Windows');
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = fileURLToPath(new URL('../../scripts/discover-desktop-pipe.ps1', import.meta.url));
  const { stdout } = await execute(executable, ['-NoProfile', '-NonInteractive', '-File', script], { windowsHide: true, timeout: 15000, maxBuffer: 16384 });
  return selectDesktopPipe(JSON.parse(stdout.replace(/^\uFEFF/, '').trim()), preferred);
}

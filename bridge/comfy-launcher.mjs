import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function settings(file, env) {
  const values = {};
  try {
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      const match = line.match(/^\s*(COMFYUI_URL|COMFYUI_DIR|COMFYUI_PYTHON)\s*=(.*)$/);
      if (match) values[match[1]] = unquote(match[2]);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Check read access to the ComfyUI settings in .env.');
  }
  const pick = key => (env[key]?.trim() || values[key]?.trim() || undefined);
  const url = URL.parse(pick('COMFYUI_URL') || 'http://127.0.0.1:8188');
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.port === '0') {
    throw new Error('Set COMFYUI_URL to an HTTP or HTTPS server address without credentials or query parameters.');
  }
  return { url, dir: pick('COMFYUI_DIR'), python: pick('COMFYUI_PYTHON') };
}

async function isFile(file) {
  return stat(file).then(info => info.isFile(), () => false);
}

async function discover({ dir, python }, env) {
  const desktopEntries = [];
  if (env.APPDATA) {
    const desktop = path.join(env.APPDATA, 'Comfy Desktop');
    const installs = await readFile(path.join(desktop, 'installations.json'), 'utf8')
      .then(JSON.parse).catch(() => []);
    if (Array.isArray(installs)) {
      for (const entry of installs) {
        if (typeof entry?.installPath !== 'string' || !path.isAbsolute(entry.installPath)) continue;
        const models = typeof entry.id === 'string' && /^[\w-]+$/.test(entry.id)
          ? path.join(desktop, 'instance-model-paths', `${entry.id}.yaml`) : null;
        desktopEntries.push({ root: entry.installPath, models });
      }
    }
  }
  const home = env.USERPROFILE || env.HOME || homedir();
  const searchRoots = dir ? [path.resolve(dir)] : [
    ...desktopEntries.map(entry => entry.root),
    ...[home, path.join(home, 'Documents'), path.parse(home).root].flatMap(base =>
      ['ComfyUI', 'ComfyUI_windows_portable'].map(name => path.join(base, name))),
  ];

  for (const root of searchRoots) {
    const cwd = await isFile(path.join(root, 'main.py')) ? root : path.join(root, 'ComfyUI');
    if (!await isFile(path.join(cwd, 'main.py'))) continue;
    const desktop = desktopEntries.find(item =>
      item.models && (samePath(cwd, item.root) || samePath(cwd, path.join(item.root, 'ComfyUI'))));
    const portable = path.join(cwd, '..', 'python_embeded', 'python.exe');
    const interpreters = python ? [path.resolve(python)] : [
      portable, ...[cwd, path.dirname(cwd)].flatMap(base =>
        ['.venv', 'venv'].flatMap(name => [
          path.join(base, name, 'Scripts', 'python.exe'), path.join(base, name, 'bin', 'python'),
        ])),
    ];
    for (const exe of interpreters) {
      if (!await isFile(exe)) continue;
      const args = samePath(exe, portable) ? ['-s', 'main.py', '--windows-standalone-build'] : ['main.py'];
      if (desktop && await isFile(desktop.models)) args.push('--extra-model-paths-config', desktop.models);
      return { cwd, exe, args };
    }
  }
  throw new Error('Start ComfyUI manually or set COMFYUI_DIR to its installation folder and COMFYUI_PYTHON to its Python executable.');
}

async function probe(url, request, timeout, { allowTransient = false } = {}) {
  try {
    const response = await request(url.href.replace(/\/$/, '') + '/system_stats', {
      signal: AbortSignal.timeout(timeout), redirect: 'manual',
    });
    if (response.ok && (await response.json())?.system) return true;
    if (!response.bodyUsed) await response.body?.cancel();
  } catch (error) {
    const code = error?.cause?.code || error?.code;
    if (code === 'ECONNREFUSED') return false;
    if (allowTransient && (error?.name === 'TimeoutError' || code === 'ECONNRESET')) return false;
  }
  throw new Error('ComfyUI health check failed. Check COMFYUI_URL and the service using that port.');
}

export function createComfyLauncher({
  env = process.env, file = new URL('../.env', import.meta.url), request = fetch, launch = spawn,
  timeoutMs = 120000, pollMs = 1000,
} = {}) {
  let pending, child, stage;
  const listeners = new Set();
  function report(message) {
    stage = message;
    for (const listener of listeners) {
      try { listener(message); } catch {}
    }
  }

  async function start() {
    report('Checking ComfyUI');
    const config = await settings(file, env);
    const { url } = config;
    if (!await probe(url, request, 5000)) {
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
          url.protocol !== 'http:' || url.pathname !== '/') {
        throw new Error('Start the configured ComfyUI service and check COMFYUI_URL.');
      }
      if (!child) {
        const { exe, args, cwd } = await discover(config, env);
        const host = url.hostname === '[::1]' ? '::1' : '127.0.0.1';
        args.push('--listen', host, '--port', url.port || '80', '--disable-auto-launch');
        report('Starting local ComfyUI');
        try {
          child = launch(exe, args, { cwd, windowsHide: true, shell: false, stdio: 'ignore' });
          const started = child;
          const clear = () => { if (child === started) child = undefined; };
          child.once('error', clear);
          child.once('exit', clear);
          child.unref?.();
        } catch {
          throw new Error('Cannot start ComfyUI. Check COMFYUI_PYTHON and run ComfyUI manually.');
        }
      }
      report('Waiting for ComfyUI');
      const deadline = Date.now() + timeoutMs;
      while (true) {
        if (!child) throw new Error('ComfyUI exited during startup. Check its Python environment and try starting it manually.');
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('ComfyUI startup timed out. Check its startup logs and retry when ready.');
        if (await probe(url, request, Math.min(5000, remaining), { allowTransient: true })) break;
        if (!child) throw new Error('ComfyUI exited during startup. Check its Python environment and try starting it manually.');
        await delay(Math.min(pollMs, remaining));
      }
    }
    report('ComfyUI ready');
  }

  return {
    async ensure(onProgress) {
      const listener = typeof onProgress === 'function' ? onProgress : null;
      if (listener) listeners.add(listener);
      if (pending && listener) {
        try { listener(stage); } catch {}
      }
      pending ??= start().finally(() => {
        pending = undefined;
        listeners.clear();
      });
      return pending;
    },
  };
}

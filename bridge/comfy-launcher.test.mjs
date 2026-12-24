import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createComfyLauncher } from './comfy-launcher.mjs';

const ready = () => Response.json({ system: {}, devices: [] });
function offline() {
  throw new Error('private request detail', { cause: { code: 'ECONNREFUSED' } });
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'comfy launcher '));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function put(name, value = '') {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, value);
    return target;
  }
  const calls = [];
  const options = {
    file: path.join(root, '.env'), env: { USERPROFILE: root, COMFYUI_DIR: root },
    pollMs: 2, timeoutMs: 500, request: offline,
    launch(...args) {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      calls.push({ args, child });
      return child;
    },
  };
  return { root, put, calls, options };
}

test('rechecks a running remote server and never launches locally for remote failures', async t => {
  const { options, calls } = await fixture(t);
  options.env.COMFYUI_URL = 'https://images.example/comfy/';
  let count = 0;
  options.request = (url, init) => {
    assert.equal(url, 'https://images.example/comfy/system_stats');
    assert.equal(init.redirect, 'manual');
    return count++ ? offline() : ready();
  };
  const launcher = createComfyLauncher(options);
  await launcher.ensure();
  await assert.rejects(launcher.ensure(), /configured ComfyUI service/);
  assert.equal(calls.length, 0);
});

test('Desktop discovery shares startup and includes its model paths', async t => {
  const { root, put, calls, options } = await fixture(t);
  delete options.env.COMFYUI_DIR;
  options.env.APPDATA = root;
  const installPath = path.join(root, 'Desktop install');
  await put('Comfy Desktop/installations.json', JSON.stringify([{ installPath, id: 'inst-123' }, {}]));
  const yaml = await put('Comfy Desktop/instance-model-paths/inst-123.yaml');
  await put('Desktop install/ComfyUI/main.py');
  const python = await put('Desktop install/ComfyUI/.venv/Scripts/python.exe');
  let checks = 0;
  options.request = () => ++checks > 2 ? ready() : offline();
  const launcher = createComfyLauncher(options);
  const first = [], second = [];
  await Promise.all([launcher.ensure(s => first.push(s)), launcher.ensure(s => second.push(s))]);
  assert.deepEqual(first, ['Checking ComfyUI', 'Starting local ComfyUI', 'Waiting for ComfyUI', 'ComfyUI ready']);
  assert.deepEqual(second, first);
  await launcher.ensure();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [python, [
    'main.py', '--extra-model-paths-config', yaml, '--listen', '127.0.0.1', '--port', '8188', '--disable-auto-launch',
  ], { cwd: path.join(installPath, 'ComfyUI'), windowsHide: true, shell: false, stdio: 'ignore' }]);
});

test('portable launch survives timeout without duplicating a live process and retries after exit', async t => {
  const { put, calls, options } = await fixture(t);
  await put('ComfyUI/main.py');
  const python = await put('python_embeded/python.exe');
  options.timeoutMs = 15;
  options.env.COMFYUI_URL = 'http://localhost:9000';
  options.request = () => calls.length === 2 ? ready() : offline();
  const launcher = createComfyLauncher(options);
  await assert.rejects(launcher.ensure(), /timed out/);
  await assert.rejects(launcher.ensure(), /timed out/);
  assert.equal(calls.length, 1);
  assert.equal(
    process.platform === 'win32' ? calls[0].args[0].toLowerCase() : calls[0].args[0],
    process.platform === 'win32' ? python.toLowerCase() : python,
  );
  assert.deepEqual(calls[0].args[1], ['-s', 'main.py', '--windows-standalone-build', '--listen', '127.0.0.1', '--port', '9000', '--disable-auto-launch']);
  calls[0].child.emit('exit', 1);
  await launcher.ensure();
});

test('reads overrides on retry and sanitizes spawn errors and progress', async t => {
  const { root, put, calls, options } = await fixture(t);
  delete options.env.COMFYUI_DIR;
  options.env.COMFYUI_PYTHON = path.join(root, 'private python.exe');
  const launch = options.launch;
  options.launch = (...args) => {
    const child = launch(...args);
    queueMicrotask(() => child.emit('error', new Error('private failure')));
    return child;
  };
  const launcher = createComfyLauncher(options);
  await put('.env', 'COMFYUI_DIR=' + root + '\nCOMFYUI_PYTHON=missing\nCOMFYUI_URL=http://[::1]:8189');
  await assert.rejects(launcher.ensure(), /COMFYUI_DIR.*COMFYUI_PYTHON/);
  await put('main.py');
  await put('private python.exe');
  const progress = [];
  await assert.rejects(launcher.ensure(s => progress.push(s)), /exited during startup/);
  assert.doesNotMatch(progress.join(' '), /private/);
  assert.equal(calls[0].args[0], options.env.COMFYUI_PYTHON);
  assert.deepEqual(calls[0].args[1].slice(1, 5), ['--listen', '::1', '--port', '8189']);
});

test('invalid settings, occupied ports and non-loopback hosts never trigger spawn', async t => {
  const { put, calls, options } = await fixture(t);
  await put('main.py');
  await put('venv/Scripts/python.exe');
  for (const address of ['http://user:private@localhost', 'private', 'http://0.0.0.0:8188', 'http://localhost.example']) {
    options.env.COMFYUI_URL = address;
    await assert.rejects(createComfyLauncher(options).ensure(), error =>
      error.message.includes('COMFYUI_URL') && !error.message.includes('private'));
  }
  delete options.env.COMFYUI_URL;
  for (const request of [() => new Response('private'), () => Response.json({}), () => new Response(null, { status: 503 }),
    () => { throw new Error('private'); }]) {
    await assert.rejects(createComfyLauncher({ ...options, request }).ensure(), /health check failed/);
  }
  assert.equal(calls.length, 0);
});

test('reuses an already running local server without spawning', async t => {
  const { options, calls } = await fixture(t);
  delete options.env.COMFYUI_DIR;
  options.request = () => ready();
  const progress = [];
  await createComfyLauncher(options).ensure(s => progress.push(s));
  assert.equal(calls.length, 0);
  assert.deepEqual(progress, ['Checking ComfyUI', 'ComfyUI ready']);
});

test('Desktop extra-model-paths survives COMFYUI_DIR override and selective .env ignores secrets', async t => {
  const { root, put, calls, options } = await fixture(t);
  options.env.APPDATA = root;
  const installPath = path.join(root, 'Desktop Install');
  const comfyDir = path.join(installPath, 'ComfyUI');
  await put('Comfy Desktop/installations.json', JSON.stringify([
    { id: 'inst-cloud', sourceId: 'cloud' },
    { id: 'inst-999', installPath },
  ]));
  const sharedCheckpoint = await put('Comfy-Desktop/ComfyUI-Shared/models/checkpoints/sd_xl_turbo_1.0_fp16.safetensors');
  const yaml = await put(
    'Comfy Desktop/instance-model-paths/inst-999.yaml',
    `comfy.desktop_0:\n  base_path: '${path.dirname(path.dirname(sharedCheckpoint))}'\n  checkpoints: 'checkpoints/'\n`,
  );
  await put('Desktop Install/ComfyUI/main.py');
  const python = await put('Desktop Install/ComfyUI/.venv/Scripts/python.exe');
  delete options.env.COMFYUI_DIR;
  await put('.env', [
    'NEBIUS_API_KEY=super-secret-token',
    '# COMFYUI_URL=http://127.0.0.1:9999',
    'COMFYUI_URL="http://127.0.0.1:8188"',
    `COMFYUI_DIR='${process.platform === 'win32' ? comfyDir.toLowerCase() : comfyDir}'`,
    'COMFYUI_PYTHON=',
  ].join('\n'));
  let checks = 0;
  options.request = () => {
    checks++;
    if (checks === 1) return offline();
    if (checks === 2) throw Object.assign(new Error('private timeout'), { name: 'TimeoutError' });
    return ready();
  };
  const launcher = createComfyLauncher(options);
  await launcher.ensure(() => { throw new Error('private ui error'); });
  assert.equal(calls.length, 1);
  assert.equal(
    process.platform === 'win32' ? calls[0].args[0].toLowerCase() : calls[0].args[0],
    process.platform === 'win32' ? python.toLowerCase() : python,
  );
  assert.deepEqual(calls[0].args[1], [
    'main.py', '--extra-model-paths-config', yaml, '--listen', '127.0.0.1', '--port', '8188', '--disable-auto-launch',
  ]);
  options.launch = () => { throw new Error('private spawn boom'); };
  await assert.rejects(createComfyLauncher({ ...options, request: offline }).ensure(), error =>
    error.message.includes('COMFYUI_PYTHON') && !error.message.includes('private') && !error.message.includes('super-secret-token'));
});

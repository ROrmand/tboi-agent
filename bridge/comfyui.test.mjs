import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { assertComfyUiReady, generateComfyImage } from './comfyui.mjs';

test('ComfyUI forwards an explicit zero seed and randomizes when omitted', async t => {
  const seeds = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    seeds.push(JSON.parse(init.body).prompt['5'].inputs.seed);
    return Response.json({});
  });
  t.mock.method(Math, 'random', () => 0.5);
  for (const seed of [0, 456, undefined]) {
    await assert.rejects(generateComfyImage({ baseUrl: 'http://example.invalid', seed }), /prompt ID/);
  }
  assert.deepEqual(seeds, [0, 456, 1073741823]);
});

async function withServer(status, callback) {
  const server = createServer((_, response) => {
    response.statusCode = status;
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test('ComfyUI preflight gives a clear unavailable-service error before generation', async () => {
  await withServer(503, async url => {
    await assert.rejects(assertComfyUiReady(url), /health check failed.*HTTP 503/);
  });
  await assert.rejects(
    assertComfyUiReady('http://127.0.0.1:1'),
    /ComfyUI is not running at http:\/\/127\.0\.0\.1:1/,
  );
});

test('ComfyUI preflight accepts a healthy local service', async () => {
  await withServer(200, assertComfyUiReady);
});

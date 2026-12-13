import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Load the deployed entrypoint without changing the publication site's module mode.
const source = await readFile(new URL('./src/worker.js', import.meta.url), 'utf8');
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const origin = 'https://install.libreecho.org';
const tag = 'radar-puffin-build-deadbeef';
const assets = [
  'libreecho-lidar-dev.ota.tar',
  'libreecho-lidar-stable.ota.tar',
  'libreecho-lidar-stable.ota-v3.tar',
  'bundle.manifest',
  'libreecho-lidar-dev.ota-v3.tar',
  'libreecho-lidar-v0.15.0.manifest.json',
  'libreecho-lidar-v0.15.0.manifest.sig',
  'libreecho-lidar-v0.15.0-assistant.payload.squashfs',
  'libreecho-lidar-v0.15.0-assistant.manifest.json',
  'libreecho-lidar-v0.15.0-assistant.runtime.squashfs',
  'libreecho-lidar-v0.15.0-assistant.runtime-manifest.json',
  'libreecho-lidar-v0.15.0-SHA256SUMS',
];

async function exercise(path, { method = 'GET', env = {}, headers = {}, status = 200 } = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(method === 'HEAD' ? null : 'fixture asset', {
      status, headers: { etag: '"fixture"', 'accept-ranges': 'bytes' },
    });
  };
  try {
    const response = await worker.fetch(new Request(`https://dl.libreecho.org${path}`, {
      method, headers: { Origin: origin, ...headers },
    }), env);
    return { response, calls };
  } finally {
    globalThis.fetch = original;
  }
}

for (const slug of ['radar-puffin', 'biscuit', 'lidar']) {
  for (const pointer of ['release-pointer.txt', 'release-pointer-v3.txt']) {
    for (const method of ['GET', 'HEAD']) {
      test(`${slug} ${pointer} ${method}: mutable GitHub-only discovery`, async () => {
        const { response, calls } = await exercise(`/download/${slug}-dev-channel/${pointer}`, {
          method,
          env: { ASSETS: { get() { assert.fail('mutable R2 get'); }, head() { assert.fail('mutable R2 head'); } } },
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('access-control-allow-origin'), origin);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `https://github.com/aslater3/LibreEcho/releases/download/${slug}-dev-channel/${pointer}`);
        assert.deepEqual(calls[0].options.cf, { cacheTtl: 0, cacheEverything: false });
        assert.equal(calls[0].options.method, method);
        if (method === 'HEAD') assert.equal(await response.text(), '');
      });
    }
  }
}

for (const asset of assets) {
  test(`stable discovery stays uncached: ${asset}`, async () => {
    const { response, calls } = await exercise(`/latest/download/${asset}`, {
      env: { ASSETS: { get() { assert.fail('latest must bypass R2'); } } },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(calls[0].url, `https://github.com/aslater3/LibreEcho/releases/latest/download/${asset}`);
    assert.deepEqual(calls[0].options.cf, { cacheTtl: 0, cacheEverything: false });
  });
  for (const prefix of ['', '/download']) {
    test(`shared build tag GitHub fallback ${prefix}: ${asset}`, async () => {
      const { response, calls } = await exercise(`${prefix}/${tag}/${asset}`, {
        env: { ASSETS: { async get(key) { assert.equal(key, `${tag}/${asset}`); return null; } } },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-libreecho-source'), 'github');
      assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
      assert.equal(calls[0].url, `https://github.com/aslater3/LibreEcho/releases/download/${tag}/${asset}`);
      assert.deepEqual(calls[0].options.cf, { cacheEverything: true, cacheTtl: 86400 });
    });
    test(`shared build tag R2 hit ${prefix}: ${asset}`, async () => {
      const { response, calls } = await exercise(`${prefix}/${tag}/${asset}`, {
        env: { ASSETS: { async get(key) {
          assert.equal(key, `${tag}/${asset}`);
          return { body: 'fixture', size: 7, httpEtag: '"r2"' };
        } } },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-libreecho-source'), 'r2');
      assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
      assert.equal(await response.text(), 'fixture');
      assert.equal(calls.length, 0);
    });
  }
}

test('Lidar ranged R2 feature payload and HEAD use the exact asset key', async () => {
  const key = `${tag}/${assets.find(name => name.endsWith('-assistant.payload.squashfs'))}`;
  let reads = 0;
  const env = { ASSETS: {
    async get(actual, options) {
      reads++; assert.equal(actual, key); assert.equal(options.range.get('Range'), 'bytes=2-4');
      return { body: 'abc', size: 10, httpEtag: '"r2"', range: { offset: 2, length: 3 } };
    },
    async head(actual) { reads++; assert.equal(actual, key); return { size: 10, httpEtag: '"r2"' }; },
  } };
  const ranged = await exercise(`/download/${key}`, { env, headers: { Range: 'bytes=2-4' } });
  assert.equal(ranged.response.status, 206);
  assert.equal(ranged.response.headers.get('content-range'), 'bytes 2-4/10');
  assert.equal(ranged.response.headers.get('content-length'), '3');
  const head = await exercise(`/download/${key}`, { env, method: 'HEAD' });
  assert.equal(head.response.status, 200);
  assert.equal(head.response.headers.get('content-length'), '10');
  assert.equal(await head.response.text(), '');
  assert.equal(reads, 2);
  assert.equal(ranged.calls.length + head.calls.length, 0);
});

test('GitHub fallback preserves ranges and configurable repository', async () => {
  const { response, calls } = await exercise(`/download/${tag}/${assets.find(name => name.endsWith('-assistant.payload.squashfs'))}`, {
    env: { REPOSITORY: 'example/releases' }, headers: { Range: 'bytes=0-2' }, status: 206,
  });
  assert.equal(response.status, 206);
  assert.equal(calls[0].options.headers.Range, 'bytes=0-2');
  assert.equal(calls[0].url, `https://github.com/example/releases/releases/download/${tag}/${assets.find(name => name.endsWith('-assistant.payload.squashfs'))}`);
});

for (const path of [
  '/download/lidar-dev-channel/arbitrary.txt',
  '/download/lidar-dev-channel/libreecho-lidar-dev.ota.tar',
  '/download/unknown-dev-channel/release-pointer-v3.txt',
  '/download/lidar-build-deadbeef/libreecho-lidar-dev.ota.tar',
  '/download/radar-puffin-build-deadbeef/arbitrary.txt',
  '/download/radar-puffin-build-deadbeef/libreecho-lidar%2Fsecret',
  '/download/radar-puffin-build-deadbeef/%ZZ',
]) {
  test(`reject unsupported path without upstream access: ${path}`, async () => {
    const { response, calls } = await exercise(path);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(calls.length, 0);
  });
}

for (const status of [404, 500]) {
  test(`upstream ${status} is not cached`, async () => {
    const { response } = await exercise(`/download/${tag}/${assets.find(name => name.endsWith('-SHA256SUMS'))}`, { status });
    assert.equal(response.status, status === 404 ? 404 : 502);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
}

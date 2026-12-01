import test from 'node:test';
import assert from 'node:assert/strict';
import { TAG_PATTERN, tagSuffix, isReleaseTag, isStableReleaseTag, assetPrefix } from './tags.js';
import { assetPrefix as releaseAssetPrefix, fetchReleaseIndex } from './release.js';
import { isStableReleaseTag as targetsIsStable, targetsForRelease } from './targets.js';
import { requiredBundleMembers } from './profiles.js';
import worker from '../mirror/worker/src/worker.js';

// Equivalent pairs: the same release under the old and the product-neutral scheme.
const PAIRS = [
  ['radar-puffin-v0.14.6', 'libreecho-v0.14.6'],
  ['radar-puffin-v0.15.0', 'libreecho-v0.15.0'],
  ['radar-puffin-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d',
    'libreecho-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'],
  ['radar-puffin-nightly-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d',
    'libreecho-nightly-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'],
];
const OLD = PAIRS.map(([old]) => old);
const NEW = PAIRS.map(([, neu]) => neu);

const GARBAGE = [
  '', 'libreecho-', 'libreecho-v0.15', 'libreecho-v0.15.0-rc1', 'libreecho-v0.15.0/../x',
  'LibreEcho-v0.15.0', 'libreecho-libreecho-v0.15.0', 'libreecho-build-', 'libreecho-build-zz',
  'libreecho-nightly-', 'radar-puffin-', 'radar-puffin-v0.15', 'radar-puffin-build-test',
  'biscuit-v0.15.0', 'news-feed', 'libreecho-v0.15.0\n', ' libreecho-v0.15.0', null, undefined,
];

test('both tag schemes are accepted with the same kind', () => {
  for (const [old, neu] of PAIRS) {
    assert.equal(TAG_PATTERN.test(old), true, old);
    assert.equal(TAG_PATTERN.test(neu), true, neu);
    assert.equal(tagSuffix(old), tagSuffix(neu), `${old} vs ${neu}`);
    assert.equal(isReleaseTag(old), true);
    assert.equal(isReleaseTag(neu), true);
  }
});

test('garbage and near-miss tags are rejected by every parser', () => {
  for (const tag of GARBAGE) {
    assert.equal(isReleaseTag(tag), false, JSON.stringify(tag));
    assert.equal(isStableReleaseTag(tag), false, JSON.stringify(tag));
    assert.equal(tagSuffix(tag), null, JSON.stringify(tag));
  }
});

test('old tags keep their stable and development classification', () => {
  assert.equal(isStableReleaseTag('radar-puffin-v0.14.6'), true);
  assert.equal(isStableReleaseTag('radar-puffin-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'), false);
  assert.equal(isStableReleaseTag('radar-puffin-nightly-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'), false);
  assert.equal(targetsIsStable('radar-puffin-v0.14.6'), true);
});

test('a new stable tag is stable, not development', () => {
  assert.equal(isStableReleaseTag('libreecho-v0.15.0'), true);
  assert.equal(targetsIsStable('libreecho-v0.15.0'), true);
  assert.equal(isStableReleaseTag('libreecho-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'), false);
  assert.equal(isStableReleaseTag('libreecho-nightly-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'), false);
});

test('an old tag still derives the historical asset prefix', () => {
  for (const old of OLD) {
    assert.equal(assetPrefix(old), `libreecho-${old}`, old);
    assert.equal(releaseAssetPrefix(old), `libreecho-${old}`, old);
  }
  // Unrecognised input keeps the historical derivation too.
  assert.equal(assetPrefix('custom-tag'), 'libreecho-custom-tag');
});

test('an equivalent old and new tag name the same assets', () => {
  for (const [old, neu] of PAIRS) {
    assert.equal(assetPrefix(neu), assetPrefix(old), `${old} vs ${neu}`);
    assert.equal(assetPrefix(neu), `libreecho-radar-puffin-${tagSuffix(old)}`);
    const target = (tag) => targetsForRelease({ tag })[0];
    assert.equal(target(neu).prefix, target(old).prefix, `${old} vs ${neu}`);
    assert.equal(target(neu).prefix, `libreecho-radar-puffin-${tagSuffix(old)}`);
    assert.deepEqual(requiredBundleMembers(neu), requiredBundleMembers(old), `${old} vs ${neu}`);
  }
  assert.equal(assetPrefix('libreecho-v0.15.0'), 'libreecho-radar-puffin-v0.15.0');
  assert.ok(!assetPrefix('libreecho-v0.15.0').includes('libreecho-libreecho'));
});

test('stable required members omit the verification report for both schemes', () => {
  assert.ok(!requiredBundleMembers('libreecho-v0.15.0').some((n) => n.endsWith('-verification.txt')));
  assert.ok(!requiredBundleMembers('radar-puffin-v0.15.0').some((n) => n.endsWith('-verification.txt')));
  const dev = 'libreecho-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d';
  assert.ok(requiredBundleMembers(dev).some((n) => n.endsWith('-verification.txt')));
});

test('release index classifies a new stable tag as stable', async () => {
  const realFetch = globalThis.fetch;
  const releases = [
    { tag_name: 'libreecho-v0.15.0', name: 'LibreEcho 0.15.0', published_at: '2026-12-01T00:00:00Z', assets: [] },
    { tag_name: 'radar-puffin-v0.14.6', name: 'LibreEcho 0.14.6', published_at: '2026-11-01T00:00:00Z', assets: [] },
    { tag_name: 'libreecho-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d', name: 'dev', published_at: '2026-11-30T00:00:00Z', assets: [] },
    { tag_name: 'news-feed', name: 'news', published_at: '2026-11-30T00:00:00Z', assets: [] },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify(releases), { status: 200 });
  try {
    const index = await fetchReleaseIndex();
    const kind = Object.fromEntries(index.map((r) => [r.tag, r.kind]));
    assert.equal(kind['libreecho-v0.15.0'], 'stable');
    assert.equal(kind['radar-puffin-v0.14.6'], 'stable');
    assert.equal(kind['libreecho-build-8de9f9d-fa9c63a7c9141865-34617fcfdeda992d'], 'development');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- Worker -----------------------------------------------------------------

async function workerGet(path) {
  const realFetch = globalThis.fetch;
  const upstream = [];
  globalThis.fetch = async (url) => {
    upstream.push(String(url));
    return new Response('payload', { status: 200 });
  };
  try {
    const res = await worker.fetch(new Request(`https://dl.example/${path}`), {});
    return { status: res.status, upstream };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('the Worker mirrors both tag schemes to the same asset path', async () => {
  for (const [old, neu] of PAIRS) {
    const name = `${assetPrefix(old)}-SHA256SUMS`;
    const a = await workerGet(`${old}/${name}`);
    const b = await workerGet(`${neu}/${name}`);
    assert.equal(a.status, 200, old);
    assert.equal(b.status, 200, neu);
    assert.equal(a.upstream[0], `https://github.com/aslater3/LibreEcho/releases/download/${old}/${name}`);
    assert.equal(b.upstream[0], `https://github.com/aslater3/LibreEcho/releases/download/${neu}/${name}`);
    const viaDownload = await workerGet(`download/${neu}/${name}`);
    assert.equal(viaDownload.status, 200, `download/${neu}`);
  }
});

test('the Worker rejects garbage tags with 404 and never proxies them', async () => {
  for (const tag of ['libreecho-', 'libreecho-v0.15', 'libreecho-v0.15.0-rc1', 'libreecho-libreecho-v0.15.0',
    'news-feed', 'biscuit-v0.15.0']) {
    const res = await workerGet(`${tag}/libreecho-radar-puffin-SHA256SUMS`);
    assert.equal(res.status, 404, tag);
    assert.equal(res.upstream.length, 0, tag);
  }
});

test('the Worker still answers the retired 0.13 pattern with 410 and nothing else changes', async () => {
  const retired = await workerGet('radar-puffin-v0.13.2/libreecho-radar-puffin-v0.13.2-SHA256SUMS');
  assert.equal(retired.status, 410);
  assert.equal(retired.upstream.length, 0);
  const newStyleRetiredLook = await workerGet('libreecho-v0.13.2/libreecho-radar-puffin-v0.13.2-SHA256SUMS');
  assert.equal(newStyleRetiredLook.status, 200, 'retirement is for the old pattern only');
});

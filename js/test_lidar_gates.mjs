// Lidar post-fastboot gates for the browser installer.
//
// The contract these assert: a Lidar is installable from this page only when
// the board is hardware-accepted, fastboot reports the pinned Kaeru release,
// and both boot slots fit the verified boot image. The plan writes exactly
// boot_a and boot_b; no preloader, BOOT0, BOOT1 or expdb write exists.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTALLER_ROUTE_FASTBOOT,
  PIN_RULE_ALREADY_CONVERTED,
  PROFILES,
  kaeruVersionMatches,
  kaeruVersionRefusal,
  payloadForProfile,
  payloadNameCandidates,
  profileForProduct,
  requiresConvertedFastboot,
} from './profiles.js';
import {
  assessIdentity,
  assertBootSlotPlan,
  buildBootSlotPlan,
  flashBootSlots,
  parseFastbootBytes,
  readFastbootIdentity,
} from './stages.js';
import { directPhaseCommand } from './direct-install.js';
import {
  COMBINED_SCHEMA,
  installableBoards,
  offeredBoards,
  parseTargetsJson,
  profileForBoard,
  requiredMembersForTarget,
  targetForBoard,
  targetsForRelease,
} from './targets.js';

const quiet = { line() {}, info() {}, ok() {}, warn() {}, error() {}, command() {}, endProgress() {} };
const capture = () => {
  const ok = [];
  const warn = [];
  return { ok, warn, terminal: { ok: (m) => ok.push(m), warn: (m) => warn.push(m) } };
};

const lidar = PROFILES.find((profile) => profile.id === 'lidar');
const radar = PROFILES.find((profile) => profile.id === 'radar');
const BOOT_BYTES = 32768 * 512;
const TARGET_BOARD = 'lidar';
const TAG = 'lidar-build-abc123';
const PREFIX = `libreecho-${TAG}`;
const BOOT_IMAGE = { name: `${PREFIX}-boot.img`, bytes: new Uint8Array(1024).fill(7), sha256: 'a'.repeat(64) };
const LIDAR_CLI_REFUSAL = /command-line installer[\s\S]*run-one-shot\.sh "\$TAG" --target lidar/;

const accepted = () => ({ ...lidar, hardwareAccepted: true });

function lidarIdentity(overrides = {}) {
  return {
    product: 'LIDAR',
    unlockStatus: 'true',
    lkBuild: '2f7d1b6-20260101_120000',
    plBuild: '',
    kaeruVersion: '2.0.0-g8d24a1a',
    maxDownload: '0x6d00000',
    serialRaw: 'LIDAR-0001',
    secure: 'false',
    rpmbState: '',
    partitionSizes: { boot_a: String(BOOT_BYTES), boot_b: String(BOOT_BYTES) },
    serialMasked: 'LIDAR-…0001',
    profile: accepted(),
    ...overrides,
  };
}

function lidarTarget() {
  return { board: TARGET_BOARD, prefix: PREFIX, product: 'LIDAR', hardwareAccepted: true };
}

// --- profile contract -------------------------------------------------------

test('the Lidar profile declares the fastboot boot-slot route and no Amonet payload', () => {
  assert.ok(lidar, 'no Lidar profile is declared');
  assert.equal(lidar.product, 'LIDAR');
  assert.equal(lidar.board, 'lidar');
  assert.equal(lidar.slug, 'lidar');
  assert.equal(lidar.installerRoute, INSTALLER_ROUTE_FASTBOOT);
  assert.equal(lidar.kaeruVersion, '2.0.0');
  assert.equal(lidar.pinRule, PIN_RULE_ALREADY_CONVERTED);
  assert.equal(requiresConvertedFastboot(lidar), true);
  assert.deepEqual(lidar.bootSlots, ['boot_a', 'boot_b']);
  assert.equal(lidar.archive, undefined, 'Lidar must not declare an Amonet archive');
  assert.equal(lidar.lkBuildMap, undefined, 'Lidar must not declare an LK payload map');
  assert.equal(lidar.fallbackPayload, undefined, 'Lidar must not declare a fallback payload');
  assert.deepEqual(payloadNameCandidates(lidar), []);
  assert.equal(lidar.otaPlan, undefined, 'the unreachable OTA plan is still declared');
  assert.equal(profileForProduct('LIDAR'), lidar);
  assert.equal(profileForBoard('lidar'), lidar);
  assert.equal(profileForProduct('LIDAR_FAKE'), null);
});

test('the Kaeru pin accepts the release with a build suffix and refuses another release', () => {
  assert.equal(kaeruVersionMatches(lidar, '2.0.0'), true);
  assert.equal(kaeruVersionMatches(lidar, '2.0.0-g8d24a1a'), true);
  assert.equal(kaeruVersionMatches(lidar, '2.0.0-g8d24a1a-dirty'), true);
  for (const version of ['', '2.0.1-g8d24a1a', '1.0.0-g8d24a1a', '3.0.0', 'not reported', undefined]) {
    assert.equal(kaeruVersionMatches(lidar, version), false, `${version} matched the pin`);
  }
  assert.equal(kaeruVersionRefusal(lidar, '2.0.0-g8d24a1a'), null);
  assert.match(kaeruVersionRefusal(lidar, '1.0.0'), LIDAR_CLI_REFUSAL);
  assert.doesNotMatch(kaeruVersionRefusal(lidar, '1.0.0'), /--build-lidar-chain|--accept-unaccepted-target/,
    'the refusal named an unmerged CLI flag');
});

test('no LK build or fallback can select an unlock payload for Lidar', () => {
  assert.equal(payloadForProfile(lidar, '2f7d1b6-20260101_120000'), null);
  assert.equal(payloadForProfile(lidar, '2f7d1b6-20260101_120000', { allowUnpinned: true }), null);
});

// --- identity accept / reject ----------------------------------------------

test('readFastbootIdentity reads the Kaeru build and both boot slots', async () => {
  const asked = [];
  const values = {
    product: 'LIDAR', unlock_status: 'true', lk_build_desc: '2f7d1b6-20260101_120000',
    'kaeru-version': '2.0.0-g8d24a1a', serialno: 'LIDAR-0001', 'max-download-size': '0x6d00000',
    'partition-size:boot_a': String(BOOT_BYTES),
    'partition-size:boot_b': String(BOOT_BYTES),
  };
  const identity = await readFastbootIdentity({ getVar: async (name) => { asked.push(name); return values[name] ?? ''; } },
    { line() {}, warn() {} });
  assert.equal(identity.profile, lidar);
  assert.equal(identity.kaeruVersion, '2.0.0-g8d24a1a');
  assert.deepEqual(identity.partitionSizes, { boot_a: String(BOOT_BYTES), boot_b: String(BOOT_BYTES) });
  assert.ok(asked.includes('partition-size:boot_a') && asked.includes('partition-size:boot_b'));
  assert.ok(!asked.includes('partition-size:userdata'), 'a boot-slot-only install read userdata geometry');
});

test('Radar still issues exactly its old getvars, with no partition-size reads', async () => {
  const asked = [];
  await readFastbootIdentity({ getVar: async (name) => { asked.push(name); return ''; } }, quiet);
  assert.ok(!asked.some((name) => name.startsWith('partition-size:')),
    'Radar gained a new fastboot query');
});

test('an accepted unit on the pinned Kaeru release passes the identity gate', () => {
  const { ok, warn } = capture();
  const assessment = assessIdentity(lidarIdentity(), { ok: (m) => ok.push(m), warn: (m) => warn.push(m) });
  assert.deepEqual(assessment.findings, []);
  assert.equal(warn.length, 0);
});

test('a unit without Kaeru, or on a wrong release, is refused and names the CLI', () => {
  for (const kaeruVersion of ['', undefined, '1.0.0-g8d24a1a', '3.0.0']) {
    const assessment = assessIdentity(lidarIdentity({ kaeruVersion }), quiet);
    assert.ok(assessment.findings.some((finding) => /Kaeru/i.test(finding)),
      `kaeru-version ${kaeruVersion} was accepted`);
    assert.ok(assessment.findings.some((finding) => LIDAR_CLI_REFUSAL.test(finding)),
      `kaeru-version ${kaeruVersion} did not name the command-line installer`);
  }
});

test('a unit with a missing boot slot is refused', () => {
  const assessment = assessIdentity(lidarIdentity({ partitionSizes: { boot_a: String(BOOT_BYTES) } }), quiet);
  assert.ok(assessment.findings.some((finding) => /boot_b/i.test(finding)));
});

// --- plan and write set -----------------------------------------------------

test('an accepted unit on Kaeru gets a plan that writes only boot_a and boot_b', () => {
  const plan = buildBootSlotPlan({ profile: accepted(), target: lidarTarget(), identity: lidarIdentity(), bootImage: BOOT_IMAGE });
  assert.equal(plan.target, 'lidar');
  assert.deepEqual(plan.writes.map((write) => write.partition), ['boot_a', 'boot_b']);
  for (const write of plan.writes) {
    assert.equal(write.sha256, BOOT_IMAGE.sha256);
    assert.equal(write.bytes, BOOT_IMAGE.bytes.length);
  }
  assert.equal(plan.writes.some((write) => ['preloader', 'BOOT0', 'BOOT1', 'expdb'].includes(write.partition)), false);
});

test('a plan is refused for an unaccepted board, a wrong product, or a bad Kaeru version', () => {
  assert.throws(() => buildBootSlotPlan({ profile: lidar, target: lidarTarget(), identity: lidarIdentity(), bootImage: BOOT_IMAGE }),
    /hardware acceptance/i);
  assert.throws(() => buildBootSlotPlan({ profile: accepted(), target: lidarTarget(), identity: lidarIdentity({ product: 'RADAR' }), bootImage: BOOT_IMAGE }),
    /not a .*Lidar|not a/i);
  assert.throws(() => buildBootSlotPlan({ profile: accepted(), target: lidarTarget(), identity: lidarIdentity({ kaeruVersion: '1.0.0' }), bootImage: BOOT_IMAGE }),
    LIDAR_CLI_REFUSAL);
  assert.throws(() => buildBootSlotPlan({ profile: accepted(), target: { board: 'radar_puffin' }, identity: lidarIdentity(), bootImage: BOOT_IMAGE }),
    /targets|not a/i);
});

test('a plan is refused when a boot slot is missing or too small for the image', () => {
  const big = { ...BOOT_IMAGE, bytes: new Uint8Array(BOOT_BYTES + 1) };
  assert.throws(() => buildBootSlotPlan({ profile: accepted(), target: lidarTarget(), identity: lidarIdentity(), bootImage: big }),
    /does not fit/i);
  assert.throws(() => buildBootSlotPlan({
    profile: accepted(), target: lidarTarget(),
    identity: lidarIdentity({ partitionSizes: { boot_a: String(BOOT_BYTES) } }), bootImage: BOOT_IMAGE,
  }), /boot_b|does not fit/i);
});

test('flashing a plan writes exactly the two boot slots', async () => {
  const calls = [];
  const client = { flash: async (partition, bytes) => { calls.push({ partition, bytes }); } };
  const plan = buildBootSlotPlan({ profile: accepted(), target: lidarTarget(), identity: lidarIdentity(), bootImage: BOOT_IMAGE });
  const result = await flashBootSlots({ client, plan, profile: accepted(), bootImage: BOOT_IMAGE, terminal: quiet });
  assert.deepEqual(result.written, ['boot_a', 'boot_b']);
  assert.deepEqual(calls.map((call) => call.partition), ['boot_a', 'boot_b']);
  assert.ok(calls.every((call) => call.bytes === BOOT_IMAGE.bytes));
});

test('a plan naming any boot-chain partition is refused before a flash', async () => {
  const calls = [];
  const client = { flash: async (...args) => { calls.push(args); } };
  const plan = buildBootSlotPlan({ profile: accepted(), target: lidarTarget(), identity: lidarIdentity(), bootImage: BOOT_IMAGE });
  for (const partition of ['preloader', 'BOOT0', 'BOOT1', 'expdb', 'boot_a']) {
    const tampered = { ...plan, writes: [...plan.writes, { partition, sha256: BOOT_IMAGE.sha256, bytes: BOOT_IMAGE.bytes.length }] };
    assert.throws(() => assertBootSlotPlan(tampered, accepted()), /outside|twice|exactly/i,
      `${partition} was accepted into the write set`);
    await assert.rejects(flashBootSlots({ client, plan: tampered, profile: accepted(), bootImage: BOOT_IMAGE, terminal: quiet }),
      /outside|twice|exactly/i);
  }
  assert.deepEqual(calls, []);
});

test('the recovery helper refuses to build a phase for Lidar', () => {
  for (const phase of ['prepare', 'initialize', 'transfer', 'finalize']) {
    assert.throws(() => directPhaseCommand({
      phase, bundleManifestSha256: 'a'.repeat(64), target: 'lidar', release: TAG, invocationId: 'b'.repeat(64),
    }), /fastboot|recovery/i, `the browser built a ${phase} recovery phase for Lidar`);
  }
});

// --- selection --------------------------------------------------------------

test('LIDAR is hidden while unaccepted and offered once accepted', () => {
  assert.equal(lidar.hardwareAccepted, false);
  assert.equal(installableBoards().some((board) => board.board === 'lidar'), false);
  const release = { tag: TAG, assets: [
    { name: `libreecho-${TAG}-targets.json` },
    { name: `${PREFIX}-lidar-SHA256SUMS` },
  ] };
  assert.deepEqual(offeredBoards(release), [], 'an unaccepted Lidar was offered');

  const descriptor = JSON.stringify({ schema: COMBINED_SCHEMA, release: TAG,
    targets: [{ board: 'lidar', prefix: PREFIX }] });
  lidar.hardwareAccepted = true;
  try {
    assert.equal(installableBoards().some((board) => board.board === 'lidar'), true);
    assert.deepEqual(offeredBoards(release), ['lidar']);
    const target = targetForBoard({ tag: TAG, board: 'lidar', targetsJson: descriptor });
    assert.equal(target.board, 'lidar');
    assert.equal(target.hardwareAccepted, true);
    assert.deepEqual(targetsForRelease({ tag: TAG, targetsJson: descriptor }).map((entry) => entry.board), ['lidar']);
  } finally {
    lidar.hardwareAccepted = false;
  }
  assert.throws(() => targetForBoard({ tag: TAG, board: 'lidar', targetsJson: descriptor }), /hardware acceptance/i);
});

test('the Lidar required members are the boot image and build metadata only', () => {
  lidar.hardwareAccepted = true;
  try {
    const descriptor = parseTargetsJson(JSON.stringify({ schema: COMBINED_SCHEMA, release: TAG,
      targets: [{ board: 'lidar', prefix: PREFIX }] })).targets[0];
    const members = requiredMembersForTarget(descriptor);
    assert.deepEqual(members.normal, [`${PREFIX}-boot.img`, `${PREFIX}-build.json`]);
    assert.deepEqual(members.recovery, []);
  } finally {
    lidar.hardwareAccepted = false;
  }
});

test('fastboot size replies parse as hex or decimal bytes', () => {
  assert.equal(parseFastbootBytes('0x1000000'), 32768 * 512);
  assert.equal(parseFastbootBytes(String(32768 * 512)), 32768 * 512);
  assert.equal(parseFastbootBytes(''), null);
  assert.equal(parseFastbootBytes('not reported'), null);
});

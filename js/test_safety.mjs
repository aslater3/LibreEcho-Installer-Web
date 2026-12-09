import test from 'node:test';
import assert from 'node:assert/strict';
import { PROFILES, payloadForProfile, supportedProductNames } from './profiles.js';
import { assessIdentity, pushBundle, readFastbootIdentity, rebootAndWait, runRecoveryPhase, submitUnlockPayload, waitForRecovery } from './stages.js';
import * as stages from './stages.js';
import { reattachAdb } from './transports.js';

test('fastboot identity retains serial for continuity but logs only masked form', async () => {
  const lines = [];
  const terminal = { line: (line) => lines.push(line), warn: (line) => lines.push(line) };
  const values = { product: 'BISCUIT', unlock_status: 'false', lk_build_desc: '63cb91b-20221007_072309',
    pl_build_desc: 'bd7ae89-20221003_215949', serialno: 'DOT-12345678', 'max-download-size': '0x6d00000' };
  const identity = await readFastbootIdentity({ getVar: async (name) => values[name] ?? '' }, terminal);
  assert.equal(identity.serialRaw, 'DOT-12345678');
  assert.equal(identity.plBuild, 'bd7ae89-20221003_215949');
  assert.equal(lines.join('\n').includes('DOT-12345678'), false, 'serial leaked into the terminal log');
});

test('an ambiguous unlock submission cannot be re-sent in the same browser session', async () => {
  const previous = globalThis.localStorage;
  const entries = new Map();
  globalThis.localStorage = { getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value) };
  const calls = [];
  const bytes = new Uint8Array([1, 2, 3]);
  const digest = (await import('./sha256.js')).sha256Bytes(bytes);
  const pinned = { ...biscuit, lkBuildMap: { '63cb91b-20221007_072309': {
    payload: 'test.img', size: bytes.length, sha256: await digest } } };
  const args = { client: { flash: async () => { calls.push('brick'); throw new Error('timeout after write'); } },
    profile: pinned, lkBuild: '63cb91b-20221007_072309', payloadBytes: bytes,
    payloadName: 'test.img', serialRaw: 'TEST-DOT', terminal: quiet };
  try {
    assert.equal((await submitUnlockPayload(args)).outcome, 'unknown');
    await assert.rejects(submitUnlockPayload(args), /already submitted|do not re-submit|attempt.*recorded/i);
    assert.deepEqual(calls, ['brick']);
  } finally { globalThis.localStorage = previous; }
});

test('ADB reattachment skips another granted device and selects the matching serial', async () => {
  const wrong = { vendorId: 1, productId: 2, serialNumber: 'OTHER' };
  const target = { vendorId: 1, productId: 3, serialNumber: 'TARGET' };
  const closed = [];
  class FakeTransport {
    static async getDevices() { return [wrong, target]; }
    constructor(device) { this.device = device; }
    async open() { return this; }
    async close() { closed.push(this.device); }
  }
  class FakeAdb {
    constructor(transport) { this.transport = transport; }
    async connect() {}
    async shell() { return { stdout: `${this.transport.device.serialNumber}\n` }; }
    async close() { await this.transport.close(); }
  }
  const session = await reattachAdb({ expectedSerial: 'TARGET', timeoutMs: 25,
    TransportClass: FakeTransport, ClientClass: FakeAdb });
  assert.equal(session.device, target);
  assert.ok(closed.includes(wrong));
});

test('recovery reboot uses TWRP tool rather than a bare shell reboot', async () => {
  const commands = [];
  const adb = { shell: async (command) => { commands.push(command); return { stdout: '' }; } };
  await rebootAndWait({ adb, target: 'recovery', terminal: quiet, settleMs: 0 });
  assert.deepEqual(commands, ['/sbin/twrp reboot recovery']);
});

test('a valid push reports its file count after writing, without throwing', async () => {
  const file = new Blob(['verified bytes']);
  const name = 'libreecho-test-boot.img';
  const expected = await (await import('./sha256.js')).sha256Blob(file);
  const commands = [];
  const adb = { shell: async (command) => { commands.push(command); return { stdout: command.startsWith('df ') ? '/dev/block/mmcblk0p15 1048576 0 1048576 0% /cache\n' : '' }; },
    push: async (path) => { commands.push(`push ${path}`); } };
  const result = await pushBundle({ adb, files: new Map([[name, file]]), sums: new Map([[name, expected]]), terminal: quiet });
  assert.equal(result.fileCount, 1);
  assert.equal(result.pushedBytes, file.size);
  assert.equal(commands.filter((command) => command.startsWith('push ')).length, 1);
});

test('an unqualified LK build suffix never selects a privileged payload', () => {
  const profile = PROFILES.find((entry) => entry.id === 'radar');
  assert.equal(payloadForProfile(profile, '59779ca-20220524_183401-unqualified-rebuild'), null);
  assert.ok(payloadForProfile(profile, '59779ca-20220524_183401'));
});

test('unlock attempt persists across tabs without storing the raw serial', async () => {
  const previousLocal = globalThis.localStorage;
  const previousSession = globalThis.sessionStorage;
  const entries = new Map();
  globalThis.localStorage = { getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value) };
  const bytes = new Uint8Array([1, 2, 3]);
  const pinned = { ...biscuit, lkBuildMap: { '63cb91b-20221007_072309': {
    payload: 'test.img', size: bytes.length,
    sha256: await (await import('./sha256.js')).sha256Bytes(bytes) } } };
  const writes = [];
  const args = { client: { flash: async () => { writes.push('brick'); throw new Error('timeout'); } },
    profile: pinned, lkBuild: '63cb91b-20221007_072309', payloadBytes: bytes,
    payloadName: 'test.img', serialRaw: 'TEST-DOT', terminal: quiet };
  try {
    globalThis.sessionStorage = { getItem() { return null; }, setItem() {} };
    assert.equal((await submitUnlockPayload(args)).outcome, 'unknown');
    globalThis.sessionStorage = { getItem() { return null; }, setItem() {} }; // a second tab
    await assert.rejects(submitUnlockPayload(args), /already submitted|do not re-submit/i);
    assert.deepEqual(writes, ['brick']);
    assert.equal(JSON.stringify([...entries]).includes('TEST-DOT'), false);
  } finally { globalThis.localStorage = previousLocal; globalThis.sessionStorage = previousSession; }
});

test('a different LK build after a reload is still refused for the same serial', async () => {
  // F4: the page-session latch is in memory, so a reload loses it. The durable
  // digest key is keyed on serial:profile:digest, and a partially applied
  // flash:brick writes lk_b — the device can come back to fastboot LOCKED
  // reporting a DIFFERENT lk_build_desc, which selects a different payload,
  // hence a different digest, hence a different localStorage key. Without a
  // serial-scoped key the second submission is allowed through.
  const previousLocal = globalThis.localStorage;
  // One storage shared across "reloads": a fresh call with the same Map stands
  // in for a fresh page session over the same persisted origin storage.
  const entries = new Map();
  globalThis.localStorage = { getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value) };
  const writes = [];
  const serialRaw = 'TEST-DOT';
  try {
    const buildA = '63cb91b-20221007_072309';
    const bytesA = new Uint8Array([1, 2, 3]);
    const profileA = { ...biscuit, lkBuildMap: { [buildA]: {
      payload: 'brick-a.img', size: bytesA.length,
      sha256: await (await import('./sha256.js')).sha256Bytes(bytesA) } } };
    assert.equal((await submitUnlockPayload({ client: { flash: async () => { writes.push('brick-a'); throw new Error('timeout'); } },
      profile: profileA, lkBuild: buildA, payloadBytes: bytesA, payloadName: 'brick-a.img',
      serialRaw, terminal: quiet })).outcome, 'unknown');

    // The device comes back reporting a different LK build after the partial
    // write, so a different (equally pinned) payload is now selected.
    const buildB = '63cb91b1-20230101_000000';
    const bytesB = new Uint8Array([4, 5, 6, 7]);
    const profileB = { ...biscuit, lkBuildMap: { [buildB]: {
      payload: 'brick-b.img', size: bytesB.length,
      sha256: await (await import('./sha256.js')).sha256Bytes(bytesB) } } };
    const argsB = { client: { flash: async () => { writes.push('brick-b'); throw new Error('timeout'); } },
      profile: profileB, lkBuild: buildB, payloadBytes: bytesB, payloadName: 'brick-b.img',
      serialRaw, terminal: quiet };

    // Same page session, and then a simulated reload: the digest key is
    // different in both cases, so only the serial-scoped key can refuse.
    await assert.rejects(submitUnlockPayload(argsB), /already submitted|do not re-submit/i,
      'a second submission with a different LK build was allowed after a reload');
    await assert.rejects(submitUnlockPayload(argsB), /already submitted|do not re-submit/i,
      'the refusal did not persist across a simulated reload');
    assert.deepEqual(writes, ['brick-a'], 'flash:brick left the host a second time for one serial');
    // Serial-scoped, so a genuinely different device is unaffected.
    assert.ok(!JSON.stringify([...entries]).includes(serialRaw), 'the raw serial was written to storage');
  } finally { globalThis.localStorage = previousLocal; }
});

test('a recovery ZIP phase never silently repeats after a receipt or unknown outcome', async () => {
  const prior = globalThis.localStorage;
  const entries = new Map();
  globalThis.localStorage = { getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value) };
  const commands = [];
  const adb = { shell: async (command) => { commands.push(command);
    return { stdout: command.startsWith('twrp install') ? '__RECEIPT__result=installed\n' : '' }; } };
  const args = { adb, tag: 'radar-puffin-v0.14.0', serialRaw: 'TEST-DOT', phase: 'prepare' };
  try {
    assert.equal((await runRecoveryPhase(args, { terminal: quiet })).result, 'installed');
    const count = commands.length;
    await assert.rejects(runRecoveryPhase(args, { terminal: quiet }), /already attempted|pending|classif/i);
    assert.equal(commands.length, count, 'a second ZIP attempt reached ADB');
  } finally { globalThis.localStorage = prior; }
});

test('a disconnected recovery ZIP remains pending and cannot be retried', async () => {
  const prior = globalThis.localStorage;
  const entries = new Map();
  globalThis.localStorage = { getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value) };
  const commands = [];
  const adb = { shell: async (command) => { commands.push(command);
    if (command.startsWith('twrp install')) throw new Error('USB disconnected');
    return { stdout: '' };
  } };
  const args = { adb, tag: 'radar-puffin-v0.14.1', serialRaw: 'TEST-DOT', phase: 'prepare' };
  try {
    await assert.rejects(runRecoveryPhase(args, { terminal: quiet }), /USB disconnected/);
    const count = commands.length;
    await assert.rejects(runRecoveryPhase(args, { terminal: quiet }), /already attempted|pending|classif/i);
    assert.equal(commands.length, count);
  } finally { globalThis.localStorage = prior; }
});

test('each target declares an exact pinned Amonet ZIP and member path', () => {
  const biscuit = PROFILES.find((profile) => profile.id === 'biscuit');
  const radar = PROFILES.find((profile) => profile.id === 'radar');
  assert.deepEqual(biscuit.archive, {
    name: 'amonet-biscuit-v2.0.0.zip', size: 55989416,
    sha256: '98297293701082bc7272efe077f941c56fc7b6e1f27ef6f2e93b6e4c6fc7b62d',
  });
  assert.deepEqual(radar.archive, {
    name: 'amonet-radar-v1.0.0.zip', size: 58531162,
    sha256: 'ecdb07bc05a508532e5ffed77121592d492b1a91572839e0f17545421f398f1a',
  });
  assert.equal(payloadForProfile(biscuit, '63cb91b-20221007_072309').payload, 'fastbrick-20221007.img');
  assert.equal(payloadForProfile(radar, '59779ca-20220524_183401').payload, 'fastbrick-20220524.img');
});

const biscuit = PROFILES.find((profile) => profile.id === 'biscuit');
const radar = PROFILES.find((profile) => profile.id === 'radar');
const capture = () => {
  const warnings = [];
  return { warnings, terminal: { ok() {}, warn: (message) => warnings.push(message) } };
};

// This replaces the old "Biscuit always warns that Radar is experimental"
// expectation. That warning was unconditional, so it fired even when the selected
// build was itself Biscuit-targeted — which is the correct pairing — and told the
// operator something that was not true. The build-vs-device warning is now driven
// by the selected build's board, and the real block for a mismatched build is
// unchanged in runInstall.
test('a Biscuit device with a Biscuit-targeted build gets no experimental warning', () => {
  const { warnings, terminal } = capture();
  assessIdentity({ product: 'BISCUIT', profile: biscuit, unlockStatus: 'false', serialRaw: 'TEST-DOT' },
    terminal, { selectedBoard: 'biscuit' });
  assert.deepEqual(warnings, [], 'a correctly matched Biscuit build produced a warning');
});

test('a Biscuit device warns only when the selected build is for a different board', () => {
  const { warnings, terminal } = capture();
  assessIdentity({ product: 'BISCUIT', profile: biscuit, unlockStatus: 'false', serialRaw: 'TEST-DOT' },
    terminal, { selectedBoard: radar.board });
  assert.equal(warnings.length, 1, 'a board-mismatched build produced no warning');
  assert.match(warnings[0], new RegExp(radar.board, 'i'));
  assert.match(warnings[0], /biscuit/i);
});

test('no selected build makes no build-vs-device claim at all', () => {
  const { warnings, terminal } = capture();
  const assessment = assessIdentity({ product: 'BISCUIT', profile: biscuit, unlockStatus: 'false',
    serialRaw: 'TEST-DOT' }, terminal);
  assert.deepEqual(warnings, [], 'a device-only assessment invented a build mismatch');
  assert.deepEqual(assessment.findings, [], 'a well-identified locked Biscuit device has findings');
});

const quiet = { line() {}, info() {}, ok() {}, warn() {}, error() {}, command() {}, endProgress() {} };

test('an unknown fastboot product is refused with every declared product name', () => {
  const assessment = assessIdentity({ product: 'PINEAPPLE', profile: null, serialRaw: 'TEST' }, quiet);
  const refusal = assessment.findings.find((finding) => /not a LibreEcho target/i.test(finding));
  assert.ok(refusal, 'an unknown product was not refused');
  for (const name of supportedProductNames().split(', ')) {
    assert.ok(refusal.includes(name), `the refusal omitted ${name}: ${refusal}`);
  }
});

test('rehearsal never sends a recovery command or creates a device flag', async () => {
  const commands = [];
  const adb = { shell: async (command) => {
    commands.push(command);
    return { stdout: '__RECEIPT__result=installed\n' };
  } };
  await runRecoveryPhase({ adb, tag: 'radar-puffin-v0.14.0' }, { dryRun: true, terminal: quiet });
  assert.deepEqual(commands, [], `rehearsal wrote to the device: ${commands.join(' | ')}`);
});

test('incorrect Biscuit payload cannot reach flash:brick', async () => {
  const calls = [];
  const client = { flash: async (...args) => { calls.push(args); } };
  await assert.rejects(
    submitUnlockPayload({ client, profile: biscuit, lkBuild: '63cb91b-20221007_072309',
      payloadBytes: new Uint8Array([1, 2, 3]), payloadName: 'fastbrick-20221007.img', terminal: quiet }),
    /digest|size|payload/i,
  );
  assert.deepEqual(calls, [], 'invalid payload was sent to flash:brick');
});

test('a bundle digest mismatch is refused before mkdir or push', async () => {
  const calls = [];
  const adb = {
    shell: async (...args) => { calls.push(['shell', ...args]); return { stdout: '' }; },
    push: async (...args) => { calls.push(['push', ...args]); },
  };
  const filename = 'libreecho-test-boot.img';
  const files = new Map([[filename, new Blob(['incorrect'])]]);
  const sums = new Map([[filename, '0'.repeat(64)]]);
  await assert.rejects(pushBundle({ adb, files, sums, terminal: quiet }), /digest|hash|verified|mismatch/i);
  assert.deepEqual(calls, [], 'unverified bytes reached ADB');
});

test('missing unlock_status is not classified as a locked device', () => {
  const assessment = assessIdentity({ product: 'BISCUIT', profile: biscuit, unlockStatus: '' }, quiet);
  assert.ok(assessment.findings.some((finding) => /unlock_status|lock state/i.test(finding)),
    'missing lock status must block unlock');
});

test('Kaeru preflight reads expdb header and refuses FASTBOOT_PLEASE without writing', async () => {
  assert.equal(typeof stages.readKaeruHeader, 'function', 'Kaeru reader is required before recovery writes');
  const calls = [];
  const adb = { shell: async (command) => {
    calls.push(command);
    if (command.includes('uevent')) return { stdout: 'PARTNAME=expdb\n' };
    if (command.includes('/size')) return { stdout: '20480\n' };
    return { stdout: '46 41 53 54 42 4f 4f 54 5f 50 4c 45 41 53 45 00\n' };
  } };
  await assert.rejects(stages.readKaeruHeader(adb), /FASTBOOT_PLEASE|Kaeru|expdb/i);
  assert.ok(calls.length >= 3, 'the partition identity and its bytes were not inspected');
  assert.ok(calls.every((command) => !/of=|rm -|erase|printf FASTBOOT/.test(command)), 'the guard wrote to the device');
});

test('Kaeru preflight returns an exact header for before/after comparison', async () => {
  assert.equal(typeof stages.readKaeruHeader, 'function');
  const adb = { shell: async (command) => ({ stdout: command.includes('uevent') ? 'PARTNAME=expdb\n'
    : command.includes('/size') ? '20480\n'
      : '88 16 88 58 70 b2 03 00 4c 4b 00 00 00 00 00 00\n' }) };
  assert.equal(await stages.readKaeruHeader(adb), '8816885870b203004c4b000000000000');
});

test('Kaeru preflight reads expdb through /dev/block (TWRP has no /dev/mmcblk0p7)', async () => {
  // [measured 2026-10-03, TWRP 3.7.0_9-0 on the Echo Dot] /dev/mmcblk0p7 does not
  // exist; the node is /dev/block/mmcblk0p7. The old path made dd print nothing,
  // so a healthy device was refused with "cannot read the complete expdb Kaeru header".
  const adb = { shell: async (command) => ({ stdout: command.includes('uevent') ? 'PARTNAME=expdb\n'
    : command.includes('/size') ? '20480\n'
      : command.includes('if=/dev/block/mmcblk0p7 ') ? '88 16 88 58 70 b2 03 00 4c 4b 00 00 00 00 00 00\n' : '' }) };
  assert.equal(await stages.readKaeruHeader(adb), '8816885870b203004c4b000000000000');
});

test('recovery wait rejects another granted USB device even when it says TWRP', async () => {
  let closed = 0;
  const session = { client: { shell: async () => ({ stdout: '3.7.0_9-0\nbiscuit\nOTHER-DEVICE\n' }), close: async () => { closed += 1; } } };
  await assert.rejects(waitForRecovery({ timeoutMs: 8, intervalMs: 1, expectedSerial: 'TARGET-DOT',
    openSession: async () => session, terminal: quiet }), /timed out|different device|serial/i);
  assert.ok(closed > 0, 'wrong TWRP session was never inspected/closed');
});

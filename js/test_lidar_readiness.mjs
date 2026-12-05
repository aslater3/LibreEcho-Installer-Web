// Readiness for a post-fastboot Lidar.
//
// The page must name the command-line route for a Lidar that is not on the
// pinned Kaeru release, and report ready (no recovery check) when the build and
// the pinned Kaeru fastboot are both verified. These tests drive the real page
// module against a deterministic DOM: no USB, no chooser, no device writes.

import test from 'node:test';
import assert from 'node:assert/strict';

import { PROFILES } from './profiles.js';

class Element {
  constructor() {
    this.children = [];
    this.listeners = new Map();
    this.queryNodes = new Map();
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.classList = { add() {}, remove() {} };
    this.textContent = '';
    this.disabled = false;
    this.hidden = false;
  }
  addEventListener(event, listener) { this.listeners.set(event, listener); }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { this.children.push(...children); }
  querySelector(selector) {
    if (!this.queryNodes.has(selector)) this.queryNodes.set(selector, new Element());
    return this.queryNodes.get(selector);
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  focus() {}
  scrollIntoView() {}
  remove() {}
  set innerHTML(value) { this._html = value; this.children = []; }
  get innerHTML() { return this._html ?? ''; }
}

const elements = new Map();
globalThis.document = {
  getElementById: (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  },
  createElement: () => new Element(),
};
globalThis.window = {
  isSecureContext: false,
  location: { search: '', origin: 'http://localhost', hostname: 'localhost', protocol: 'http:', href: 'http://localhost/' },
};
const store = new Map();
globalThis.localStorage = {
  getItem: (key) => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};

const app = await import('./app.js');

const lidar = PROFILES.find((profile) => profile.id === 'lidar');
const radar = PROFILES.find((profile) => profile.id === 'radar');
const LIDAR_CLI_REFUSAL = /command-line installer[\s\S]*run-one-shot\.sh "\$TAG" --target lidar/;

function lidarIdentity(overrides = {}) {
  return {
    product: 'LIDAR',
    unlockStatus: 'true',
    profile: { ...lidar, hardwareAccepted: true },
    serialRaw: 'LIDAR-0001',
    kaeruVersion: '2.0.0-g8d24a1a',
    partitionSizes: { boot_a: '16777216', boot_b: '16777216' },
    ...overrides,
  };
}

function blankPage(overrides = {}) {
  Object.assign(app.state, {
    releases: [], release: null, board: null, target: null, targetsJson: null, sums: null,
    files: new Map(), payloadBytes: null, payloadName: '', fastboot: null, identity: null,
    deviceQueryEpoch: 0, adb: null, recoverySerial: null, kaeruHeader: null, receipts: [],
    bundleReady: false, bundleBoard: null, bundleHardwareAccepted: false, installProtocol: null,
    fastbootBootImage: null, running: false, abort: false, fetchingBundle: false, downloadedBundle: null,
    recoveryWaiting: false, recoveryDeadline: null, recoveryAbort: null,
    recoveryGrantInFlight: false, recoveryOtherSerial: null, recoveryAlreadyGranted: false,
    recoverySession: null, recoveryAcceptedEpoch: 0, recoveryEpoch: 0,
    unlockSubmitted: null, stageProgress: {},
  }, overrides);
}

const readinessText = () => elements.get('install-readiness').textContent;
const prerequisiteText = () => elements.get('install-prereqs').children.map((node) => node.textContent).join('\n');

function readyPage(identity) {
  blankPage({
    identity,
    board: 'lidar',
    release: { tag: 'lidar-build-abc123', assets: [], board: 'lidar' },
    target: { board: 'lidar', prefix: 'libreecho-lidar-build-abc123', hardwareAccepted: true },
    bundleReady: true,
    bundleBoard: 'lidar',
    bundleHardwareAccepted: true,
    installProtocol: null,
    fastbootBootImage: { name: 'libreecho-lidar-build-abc123-boot.img', bytes: new Uint8Array(16), sha256: 'a'.repeat(64) },
  });
}

test('a verified Lidar on the pinned Kaeru release is ready without a recovery check', () => {
  lidar.hardwareAccepted = true;
  try {
    readyPage(lidarIdentity());
    app.refreshControls();
    assert.doesNotMatch(readinessText(), /blocked/i, readinessText());
    assert.doesNotMatch(readinessText(), /Recovery is checked/i);
    assert.equal(prerequisiteText(), '');
    assert.equal(elements.get('btn-download').disabled, false);
  } finally {
    lidar.hardwareAccepted = false;
  }
});

test('a Lidar without Kaeru, or on a wrong Kaeru release, is refused with the CLI route', () => {
  lidar.hardwareAccepted = true;
  try {
    for (const kaeruVersion of ['', '1.0.0-g8d24a1a']) {
      readyPage(lidarIdentity({ kaeruVersion }));
      app.refreshControls();
      assert.match(readinessText(), LIDAR_CLI_REFUSAL, `kaeru-version ${kaeruVersion} was not refused`);
      assert.match(prerequisiteText(), LIDAR_CLI_REFUSAL);
    }
  } finally {
    lidar.hardwareAccepted = false;
  }
});

test('an unaccepted Lidar is still refused, and an accepted Radar keeps its readiness', () => {
  readyPage(lidarIdentity({ profile: lidar }));
  app.refreshControls();
  assert.match(readinessText(), /hardware acceptance/i);

  blankPage({
    identity: { product: 'RADAR', unlockStatus: 'true', profile: radar, serialRaw: 'RADAR-0001' },
    board: 'radar_puffin',
    release: { tag: 'radar-puffin-v0.14.0', assets: [], board: 'radar_puffin' },
    target: { board: 'radar_puffin', hardwareAccepted: true },
    bundleReady: true,
    bundleBoard: 'radar_puffin',
    bundleHardwareAccepted: true,
    installProtocol: 2,
  });
  app.refreshControls();
  assert.equal(readinessText(), 'Published build verified for this device. Recovery is checked before any install write.');
  assert.equal(prerequisiteText(), '');
});

test('no identity asks for the fastboot query', () => {
  blankPage({ identity: null });
  assert.doesNotThrow(() => app.refreshControls());
  assert.equal(readinessText(), 'Install blocked: query the device in fastboot first.');
});

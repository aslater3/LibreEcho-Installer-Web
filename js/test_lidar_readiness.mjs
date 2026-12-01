// A detected Lidar must be told its command-line route in both readiness gates.
//
// The profile is CLI-only, so targetForBoard refuses it and state.target stays
// null. Readiness used to inspect only state.target, which left a recognised
// Lidar with "download and verify first" or "release board mismatch" guidance
// instead of the route the page promises. These tests drive the real page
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

const LIDAR_CLI_REFUSAL = /command-line installer[\s\S]*run-one-shot\.sh "\$TAG" --target lidar --build-lidar-chain --accept-unaccepted-target/;
const lidar = PROFILES.find((profile) => profile.id === 'lidar');
const radar = PROFILES.find((profile) => profile.id === 'radar');

function lidarIdentity() {
  return {
    product: 'LIDAR',
    unlockStatus: 'true',
    profile: lidar,
    serialRaw: 'LIDAR-0001',
    kaeruVersion: '2.0.0-abcdef',
    partitionSizes: {
      userdata: String(9647071 * 512),
      boot_a: '16777216',
      boot_b: '16777216',
    },
  };
}

function blankPage(overrides = {}) {
  Object.assign(app.state, {
    releases: [], release: null, board: null, target: null, targetsJson: null, sums: null,
    files: new Map(), payloadBytes: null, payloadName: '', fastboot: null, identity: null,
    deviceQueryEpoch: 0, adb: null, recoverySerial: null, kaeruHeader: null, receipts: [],
    bundleReady: false, bundleBoard: null, bundleHardwareAccepted: false, installProtocol: null,
    running: false, abort: false, fetchingBundle: false, downloadedBundle: null,
    recoveryWaiting: false, recoveryDeadline: null, recoveryAbort: null,
    recoveryGrantInFlight: false, recoveryOtherSerial: null, recoveryAlreadyGranted: false,
    recoverySession: null, recoveryAcceptedEpoch: 0, recoveryEpoch: 0,
    unlockSubmitted: null, stageProgress: {},
  }, overrides);
}

const readinessText = () => elements.get('install-readiness').textContent;
const prerequisiteText = () => elements.get('install-prereqs').children.map((node) => node.textContent).join('\n');

test('a detected Lidar surfaces the command-line route before any target resolves', () => {
  blankPage({
    identity: lidarIdentity(),
    board: 'lidar',
    release: { tag: 'lidar-build-abc123', assets: [], board: 'lidar' },
    // Exactly the post-detection state: target resolution refused the board.
    target: null,
    bundleReady: false,
  });
  app.refreshControls();

  assert.match(readinessText(), LIDAR_CLI_REFUSAL,
    'the readiness line did not name the command-line installer');
  assert.doesNotMatch(readinessText(), /download and verify/i,
    'a recognised Lidar got generic download guidance');
  assert.doesNotMatch(readinessText(), /release board mismatch/i,
    'a recognised Lidar got generic board-mismatch guidance');
  assert.equal(elements.get('btn-download').disabled, true,
    'a recognised Lidar was offered the browser download');

  const unmet = prerequisiteText();
  assert.match(unmet, LIDAR_CLI_REFUSAL, 'the prerequisite list did not name the command-line installer');
  assert.doesNotMatch(unmet, /Download and verify the complete published build/,
    'the prerequisite list still demanded a browser download for a CLI-only target');
  assert.doesNotMatch(unmet, /Release board mismatch/,
    'the prerequisite list still reported a board mismatch for a CLI-only target');
});

test('the detected Lidar route holds even after a build is verified', () => {
  blankPage({
    identity: lidarIdentity(),
    board: 'lidar',
    release: { tag: 'lidar-build-abc123', assets: [], board: 'lidar' },
    target: null,
    bundleReady: true,
    bundleBoard: 'lidar',
    bundleHardwareAccepted: true,
    installProtocol: 2,
  });
  app.refreshControls();

  assert.match(readinessText(), LIDAR_CLI_REFUSAL,
    'a verified build let a CLI-only Lidar past the route gate');
});

test('an accepted existing target keeps its verified readiness', () => {
  blankPage({
    identity: {
      product: 'RADAR',
      unlockStatus: 'true',
      profile: radar,
      serialRaw: 'RADAR-0001',
    },
    board: 'radar_puffin',
    release: { tag: 'radar-puffin-v0.14.0', assets: [], board: 'radar_puffin' },
    target: { board: 'radar_puffin' },
    bundleReady: true,
    bundleBoard: 'radar_puffin',
    bundleHardwareAccepted: true,
    installProtocol: 2,
  });
  app.refreshControls();

  assert.equal(readinessText(),
    'Published build verified for this device. Recovery is checked before any install write.');
  assert.equal(prerequisiteText(), '');
  assert.equal(elements.get('btn-download').disabled, false,
    'an accepted device lost its download affordance');
});

test('no identity is handled safely and the target still refuses a CLI-only board', () => {
  blankPage({ identity: null, target: { board: 'lidar' } });
  assert.doesNotThrow(() => app.refreshControls());
  assert.equal(readinessText(), 'Install blocked: query the device in fastboot first.');

  // Defence in depth: hand-assembled state with no identity still refuses the
  // CLI-only target, so removing the detected-profile check cannot open a path.
  blankPage({ identity: null, target: { board: 'lidar' } });
  app.refreshControls();
  assert.match(prerequisiteText(), LIDAR_CLI_REFUSAL,
    'the target-only path stopped naming the command-line route');
});

// Browser one-shot installer — UI and run orchestration.
//
// Step order and safety rules mirror the reviewed host installer. Nothing is
// written until the release inventory, the device identity and the unlock
// payload (when needed) have all been read and checked; every stage reports what
// it verified, and a failed stage stops the run.

import { Terminal } from "./terminal.js";
import { isReleaseTag } from "./tags.js";
import { webusbSupport, describeUsbDevice, requestRecoveryDevice, recoveryChooserFilters, maskSerial } from "./device.js";
import { protocolSupport, openFastboot, openAdb, grantedAdbDevices, RECOVERY_NOT_FASTBOOT_CODE } from "./transports.js";
import {
  installerConfig,
  fetchReleaseIndex,
  verifyBundleFiles,
  sha256OfBlob,
  parseSums,
  releasePageUrl,
  amonetArchiveUrl,
} from "./release.js";
import { STAGES, StageError, RecoveryStopped, RecoverySerialMismatch, InstalledLibreEchoFound, probeInstalledLibreEcho, MANUAL_RECOVERY_STEPS, createMutex, validateRecoverySession, readFastbootIdentity, assessIdentity, submitUnlockPayload, readKaeruHeader, verifyKaeruChain, rebootAndWait, buildBootSlotPlan, flashBootSlots, RECOVERY_TIMEOUT_MS, RECOVERY_POLL_INTERVAL_MS } from "./stages.js";
import { DIRECT_PROTOCOL, DIRECT_INCOMING_DIR, prepareDirectInstall, pushDirectControl, pushDirectPayloads, runDirectPhase, inspectDirectTransaction } from "./direct-install.js";
import { payloadForProfile, isBuildDescription, requiresConvertedFastboot, isPostFastbootInstaller, kaeruVersionRefusal, recoveryProductNames, supportedProductNames, targetHardwareAccepted } from "./profiles.js";
import {
  installableBoards,
  profileForBoard,
  isInstallableBoard,
  hardwareAcceptanceError,
  releaseOffersBoard,
  targetForBoard,
  inventoryNamesForTarget,
  requiredMembersForTarget,
  recoveryManifestNameForTarget,
  recoveryMembersForTarget,
  parseBundleManifest,
  targetsForRelease,
  releaseDeclaresTargets,
  targetsAssetName,
} from "./targets.js";
import { discoverMirror, fetchReleaseBundle, fetchTargetsJson, createBundleStore } from "./auto-fetch.js";
import { extractRecoveryMetadata } from "./recovery-metadata.js";
import { formatSize, formatDuration, computeEta } from "./progress.js";
import { buildIssueReport, redact } from "./report.js";
import { RUNNING_ADB_FILTERS, pollRunningEcho, SETUP_COMMANDS, SETUP_URL, SETUP_GUIDE_URL } from "./post-install.js";

const config = installerConfig();

const dom = {
  terminal: document.getElementById("terminal"),
  capability: document.getElementById("capability"),
  deviceSelect: document.getElementById("device-select"),
  releaseSelect: document.getElementById("release-select"),
  releaseMeta: document.getElementById("release-meta"),
  downloadPanel: document.getElementById("download-panel"),
  downloadPhase: document.getElementById("download-phase"),
  downloadPercent: document.getElementById("download-percent"),
  downloadBar: document.getElementById("download-bar"),
  downloadBytes: document.getElementById("download-bytes"),
  downloadFiles: document.getElementById("download-files"),
  downloadEta: document.getElementById("download-eta"),
  downloadError: document.getElementById("download-error"),
  bundleInput: document.getElementById("bundle-input"),
  bundleFolderInput: document.getElementById("bundle-folder-input"),
  payloadInput: document.getElementById("payload-input"),
  archiveInput: document.getElementById("amonet-archive-input"),
  amonetPanel: document.getElementById("amonet-panel"),
  amonetRoute: document.getElementById("amonet-route"),
  allowUnpinnedWrap: document.getElementById("allow-unpinned-wrap"),
  allowUnpinnedInput: document.getElementById("allow-unpinned-lk"),
  statusRelease: document.getElementById("status-release"),
  statusBundle: document.getElementById("status-bundle"),
  statusDevice: document.getElementById("status-device"),
  statusPayload: document.getElementById("status-payload"),
  devicePanel: document.getElementById("device-panel"),
  recoveryWait: document.getElementById("recovery-wait"),
  recoveryCountdown: document.getElementById("recovery-countdown"),
  continueFromTwrp: document.getElementById("btn-continue-twrp"),
  stepList: document.getElementById("step-list"),
  statusBar: document.getElementById("status-bar"),
  statusBarStage: document.getElementById("status-bar-stage"),
  statusBarTitle: document.getElementById("status-bar-title"),
  statusBarMessage: document.getElementById("status-bar-message"),
  statusBarProgress: document.getElementById("status-bar-progress"),
  statusBarFill: document.getElementById("status-bar-fill"),
  statusBarActionRow: document.getElementById("status-bar-action-row"),
  statusBarAction: document.getElementById("status-bar-action"),
  statusBarHint: document.getElementById("status-bar-hint"),
  statusBarSecondary: document.getElementById("status-bar-secondary"),
  capabilitySummary: document.getElementById("capability-summary"),
  prereqWrap: document.getElementById("install-prereq-wrap"),
  prereqList: document.getElementById("install-prereqs"),
  logCard: document.getElementById("log-card"),
  logToggle: document.getElementById("btn-log-toggle"),
  buttons: {
    refresh: document.getElementById("btn-refresh"),
    download: document.getElementById("btn-download"),
    retry: document.getElementById("btn-retry"),
    verifyBundle: document.getElementById("btn-bundle"),
    connect: document.getElementById("btn-connect"),
    selectArchive: document.getElementById("btn-amonet-archive"),
    fetchArchive: document.getElementById("btn-fetch-amonet"),
    dryRun: document.getElementById("btn-dry-run"),
    run: document.getElementById("btn-run"),
    abort: document.getElementById("btn-abort"),
    recovery: document.getElementById("btn-recovery"),
    grantRecovery: document.getElementById("btn-grant-recovery"),
    recoveryEntry: document.getElementById("btn-recovery-entry"),
    connectAny: document.getElementById("btn-connect-any"),
  },
  deviceModeChoice: document.getElementById("device-mode-choice"),
  deviceModeChoiceDone: document.getElementById("device-mode-choice-done"),
};

export const terminal = new Terminal(dom.terminal, {
  // Errors and warnings are mirrored into the sticky bar so nothing important
  // is only in the log — the operator reported exactly that problem (issue 14:
  // "basically silent unless you scroll back up").
  onLine: ({ kind, message }) => mirrorToStatusBar({ kind, message }),
});

export const state = {
  releases: [],
  release: null,
  board: null,
  target: null,
  targetsJson: null,
  sums: null,
  files: new Map(),
  payloadBytes: null,
  payloadName: "",
  // Operator opt-in for an LK build with no pinned payload. Never implied,
  // never persisted, and cleared whenever the device no longer needs it.
  allowUnpinnedLk: false,
  fastboot: null,
  identity: null,
  deviceQueryEpoch: 0,
  adb: null,
  recoverySerial: null,
  kaeruHeader: null,
  receipts: [],
  bundleReady: false,
  bundleBoard: null,
  bundleHardwareAccepted: false,
  installProtocol: null,
  fastbootBootImage: null,
  directRelease: null,
  directHelper: null,
  directManifestText: null,
  directManifestSha: null,
  directRoles: null,
  directTransferTotal: null,
  running: false,
  abort: false,
  fetchingBundle: false,
  downloadController: null,
  downloadedBundle: null,
  downloadTimer: null,
  recoveryWaiting: false,
  recoveryDeadline: null,
  recoveryAbort: null,
  recoveryGrantInFlight: false,
  // Masked serial of an Echo in TWRP whose ADB serial is not the fastboot
  // serial, seen during the current or last recovery wait. It is never used
  // automatically; it points the operator at "My Echo is already in recovery".
  recoveryOtherSerial: null,
  // Set when, during the current or last recovery wait, the device that answered
  // ADB was an installed LibreEcho (18d1:d001) rather than TWRP:
  // `{ sameSerial, target }`. Issue #28: the page used to say only "TWRP is not
  // running" and keep waiting.
  recoveryLibreEcho: null,
  // True once this run has sent its first install phase to the helper. A
  // LibreEcho that boots instead of TWRP before that means "already installed";
  // after it (the reboot after prepare), it means "enter recovery by hand".
  installPhaseStarted: false,
  // Set by the silent already-granted probe; suppresses the permission button
  // entirely when this page already holds access for the selected device.
  recoveryAlreadyGranted: false,
  recoverySession: null,
  recoveryAcceptedEpoch: 0,
  recoveryEpoch: 0,
  // Set the moment this page session submits flash:brick, keyed to the serial.
  // A second Run click must never re-enter the unlock branch: assessIdentity still
  // reads the stale locked fastboot identity long after the payload was sent, so
  // the run would otherwise submit `brick` a second time against a device whose
  // unlock outcome is unknown. Never cleared by a run's `finally`.
  unlockSubmitted: null,
  // After a finished install: what the running Echo reported (see
  // post-install.js) — null, "booting", "checking", "needs-setup", "done",
  // "offline", "no-permission" or "timeout".
  postInstall: null,
  postInstallIp: null,
  postInstallSerial: "",
  postInstallGeneration: 0,
  // True when the post-install check was started for an Echo found already
  // running LibreEcho, rather than right after this page's own install.
  postInstallFound: false,
};

function setStatus(node, text, kind = "pending") {
  if (!node) return;
  node.textContent = text;
  node.dataset.state = kind;
}

function renderStepList(activeId = null) {
  dom.stepList.innerHTML = "";
  const order = STAGES.findIndex((stage) => stage.id === activeId);
  STAGES.forEach((stage, index) => {
    const item = document.createElement("li");
    const done = order > index || (order === -1 && state.stageProgress?.[stage.id] === "done");
    item.className = "step-item";
    if (activeId === stage.id) item.classList.add("step-active");
    else if (done) item.classList.add("step-done");
    item.innerHTML = `<span class="step-index">${String(index + 1).padStart(2, "0")}</span><span class="step-title"></span>`;
    item.querySelector(".step-title").textContent = stage.title;
    dom.stepList.appendChild(item);
  });
}

function currentStage(id) {
  renderStepList(id);
  // A stage change is the primary driver of the sticky bar: it re-points the
  // step counter, the title and the progress bar at the card the operator
  // should be looking at.
  const step = stepCardForStage(id);
  if (step) setStatusBar({ step, message: stageMessage(step), kind: "pending" });
}

/** One plain-English line per wizard step: what is happening / what to do now. */
function stageMessage(step) {
  const blocked = installReadinessReason();
  switch (step) {
    case "device-build":
      return state.board
        ? `Installing for ${boardLabel(state.board)} on build ${state.release?.tag ?? "(choose a build)"}.`
        : "Choose your device to see the builds made for it.";
    case "download-verify":
      if (state.bundleReady) return `Build verified: ${state.files.size} file(s) checked against the published checksums.`;
      if (state.fetchingBundle) return "Downloading the build and checking every file. Keep this tab open.";
      if (!state.board) return "Waiting for you to choose your device in step 1 — the build to download depends on it.";
      return state.release ? "Press Download and verify to fetch and check the published build."
        : "Choose a build first, then download and verify it.";
    case "connect-device":
      if (state.identity) {
        const blockedHere = installReadinessReason();
        return blockedHere ? `Device found (${state.identity.product}). Install is blocked: ${blockedHere}.`
          : `Device found (${state.identity.product}). Everything is checked — press Run the install in step 5.`;
      }
      return "Press Query device and choose your Echo in Chrome's list. This only reads; it writes nothing. Already in TWRP? Press “My Echo is already in recovery” instead.";
    case "unlock-payload":
      return state.payloadBytes ? `Unlock payload ${state.payloadName} is verified and ready.`
        : "This device is locked: select the pinned Amonet ZIP so the unlock stage has its verified payload.";
    case "install":
      if (state.running) return "Install in progress. Watch the progress bar; do not unplug the device.";
      if (state.stageProgress?.finalize === "done") return "Install finished and a reboot was requested. The running OS is not verified by this page.";
      return blocked ? `Install is not available yet: ${blocked}.` : "Everything is verified. Press Run the install.";
    default:
      return "Working…";
  }
}

// --- wizard status bar + step cards ----------------------------------------
//
// The whole point of this rewrite: the operator must never have to scroll back
// up to find out what is happening. Every stage change, operator action,
// success and failure is republished through ONE function, setStatusBar, so the
// sticky bar and the step cards can never disagree with each other or with the
// log. Nothing important lives only in the terminal panel.

// The five wizard steps, in the order the operator does them. `stage` maps a
// card to the STAGES entry that makes it active, so the run can highlight the
// right card as it progresses.
const WIZARD_STEPS = [
  { id: "device-build", title: "Device & build", summary: () => {
    const build = state.release?.tag;
    return build ? `${boardLabel(state.board)} · ${build}` : "No build selected yet.";
  } },
  { id: "download-verify", title: "Download & verify", summary: () => {
    if (state.bundleReady) return `Verified ${state.files.size} file(s) for ${boardLabel(state.board)}.`;
    if (state.fetchingBundle) return "Downloading and checking the published build…";
    return "Nothing downloaded yet.";
  } },
  { id: "connect-device", title: "Connect the device", summary: () => {
    if (!state.identity) return "No device queried yet.";
    return `${state.identity.profile?.marketing ?? state.identity.product ?? "Device"} · ${state.identity.serialMasked ?? ""}`.trim();
  } },
  { id: "unlock-payload", title: "Unlock payload", summary: () => state.payloadBytes
    ? `${state.payloadName} verified and ready.` : "Not needed." },
  { id: "install", title: "Install", summary: () => {
    const blocked = installReadinessReason();
    if (state.running) return "Install in progress.";
    if (state.stageProgress?.finalize === "done") return "Installed; reboot requested.";
    return blocked ? `Blocked: ${blocked}` : "Ready to run the install.";
  } },
];

const STEP_STAGE_MAP = {
  "device-build": null,
  "download-verify": "release",
  "connect-device": "device",
  "unlock-payload": "unlock",
  install: "stage",
};

/** Which wizard card a run stage belongs to, or null when it spans the run. */
function stepCardForStage(stageId) {
  return STEP_STAGE_MAP[stageId] ? stageId : Object.keys(STEP_STAGE_MAP).find((key) => STEP_STAGE_MAP[key] === stageId) ?? null;
}

const cardNode = (id) => document.getElementById(`card-${id}`) ?? (id === "unlock-payload" ? document.getElementById("amonet-panel") : null);
const badgeNode = (id) => document.getElementById(`badge-${id}`);
const summaryNode = (id) => document.getElementById(`summary-${id}`);

/**
 * Repaints the numbered step cards: badge, one-line summary, and which one is
 * active. `activeStep` is a wizard step id; the active card is scrolled into
 * view so a change of step is never silent.
 */
export function renderStepCards(activeStep = null) {
  for (const step of WIZARD_STEPS) {
    const badge = badgeNode(step.id);
    const summary = summaryNode(step.id);
    let status = "waiting";
    if (step.id === activeStep) status = "active";
    else if (stepDone(step.id)) status = "done";
    else if (stepReady(step.id)) status = "ready";
    const card = cardNode(step.id);
    if (card) card.dataset.state = status;
    if (badge) {
      badge.dataset.state = status === "active" ? "ready" : status;
      badge.textContent = status === "active" ? "do this now"
        : status === "done" ? "done" : status === "ready" ? "ready" : "waiting";
    }
    if (summary) summary.textContent = step.summary();
  }
  // The unlock card only exists for a locked device, exactly as before.
  const unlockCard = cardNode("unlock-payload");
  if (unlockCard && amonetRequirement().mode !== "required") unlockCard.dataset.state = "waiting";
  if (activeStep) scrollCardIntoView(activeStep);
}

/** A card is done when the work it gates is complete. */
function stepDone(id) {
  // A release is pre-selected before any device is chosen, so "a release exists"
  // alone must not mark step 1 finished — the device choice is part of it.
  if (id === "device-build") return Boolean(state.board) && Boolean(state.release);
  if (id === "download-verify") return state.bundleReady === true;
  if (id === "connect-device") return Boolean(state.identity);
  if (id === "unlock-payload") return Boolean(state.payloadBytes);
  return state.stageProgress?.finalize === "done" || installReadinessReason() === null;
}

function stepReady(id) {
  if (id === "device-build") return !state.board || (Boolean(state.board) && !state.release);
  if (id === "download-verify") return Boolean(state.board) && Boolean(state.release) && !state.bundleReady && !state.fetchingBundle;
  if (id === "connect-device") return Boolean(state.bundleReady) && !state.identity;
  if (id === "unlock-payload") return amonetRequirement().mode === "required" && !state.payloadBytes;
  return state.identity ? installReadinessReason() === null : false;
}

/**
 * Brings the active card into view. Deliberately tolerant: `scrollIntoView` is
 * absent from the node test DOM stubs, and a missing scroll hint must never be
 * able to break a run.
 */
function scrollCardIntoView(id) {
  const card = cardNode(id);
  try {
    card?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  } catch { /* no scroll support in this environment */ }
}

let statusBarActionHandler = null;
// The last published payload, so a mirrored log line can update the message
// WITHOUT clearing the primary action the operator is being asked to press.
let lastStatusBar = { step: null, message: "", kind: "pending", action: null, hint: "", secondary: "" };

/**
 * The single status-bar publisher. `action` is the one primary button the
 * operator may press now; it is delegated so the same handler can be offered
 * from the bar, and its label is written into the button rather than baked into
 * the markup. Passing `null` for action removes the button entirely.
 */
export function setStatusBar({ step = null, message = "", kind = "pending", action = null, hint = "", secondary = "", focusAction = false } = {}) {
  const stepDef = WIZARD_STEPS.find((entry) => entry.id === step) ?? null;
  const activeStage = stepDef ? STAGES.findIndex((stage) => stage.id === STEP_STAGE_MAP[stepDef.id]) : -1;
  if (dom.statusBarStage) {
    dom.statusBarStage.textContent = stepDef
      ? `Step ${WIZARD_STEPS.indexOf(stepDef) + 1} of ${WIZARD_STEPS.length}`
      : "LibreEcho installer";
  }
  if (dom.statusBarTitle) dom.statusBarTitle.textContent = stepDef ? stepDef.title : "Ready";
  if (dom.statusBarMessage) dom.statusBarMessage.textContent = message;
  if (dom.statusBar) dom.statusBar.dataset.kind = kind;
  const percent = Math.max(0, Math.min(100, Math.round(
    (activeStage >= 0 ? (activeStage / Math.max(1, STAGES.length - 1)) * 100 : 0))));
  if (dom.statusBarFill) dom.statusBarFill.style.width = `${percent}%`;
  // ARIA progress value is set defensively: a host without setAttribute (the node
  // test DOM stubs) must not be able to break a run.
  try { dom.statusBarProgress?.setAttribute?.("aria-valuenow", String(percent)); } catch { /* no ARIA support */ }
  statusBarActionHandler = typeof action === "function" ? action : null;
  if (dom.statusBarActionRow) dom.statusBarActionRow.hidden = !action;
  if (dom.statusBarAction && action) {
    dom.statusBarAction.textContent = action.label ?? "Continue";
    dom.statusBarAction.dataset.actionLabel = action.label ?? "";
    dom.statusBarAction.disabled = action.disabled === true;
  }
  if (dom.statusBarHint) dom.statusBarHint.textContent = hint;
  if (dom.statusBarSecondary) dom.statusBarSecondary.textContent = secondary;
  lastStatusBar = { step, message, kind, action, hint, secondary };
  renderStepCards(step);
  if (focusAction && dom.statusBarAction) {
    try { dom.statusBarAction.focus?.(); } catch { /* no focus support */ }
    try { dom.statusBarAction.scrollIntoView?.({ block: "nearest" }); } catch { /* no scroll support */ }
  }
}

/**
 * Mirrors a log line into the bar when it matters, so nothing is log-only.
 *
 * The pending primary action is deliberately PRESERVED: an operator who is
 * being told "no USB device was chosen; still waiting" must not also have the
 * button they need to press removed from under them. A later real state change
 * (refreshControls) republishes the correct action anyway.
 */
export function mirrorToStatusBar({ kind, message } = {}) {
  if (kind !== "error" && kind !== "warn") return;
  const action = lastStatusBar.action;
  setStatusBar({
    step: lastStatusBar.step,
    message,
    kind,
    action: action ? { label: action.label ?? "Continue" } : null,
    hint: lastStatusBar.hint,
    secondary: lastStatusBar.secondary,
  });
}

// --- capability ------------------------------------------------------------

async function reportCapabilities() {
  const support = webusbSupport();
  const protocols = await protocolSupport();
  const rows = [
    ["WebUSB", support.ok ? "available" : "unavailable", support.ok ? "ok" : "bad", support.reason],
    ["Secure context", support.secure ? "yes" : "no", support.secure ? "ok" : "bad", "WebUSB requires HTTPS."],
    ["Fastboot module", protocols.fastboot.ok ? "loaded" : "missing", protocols.fastboot.ok ? "ok" : "bad", protocols.fastboot.reason ?? ""],
    ["Fastboot transport", protocols.fastbootTransport.ok ? "loaded" : "missing", protocols.fastbootTransport.ok ? "ok" : "bad", protocols.fastbootTransport.reason ?? ""],
    ["ADB module", protocols.adb.ok ? "loaded" : "missing", protocols.adb.ok ? "ok" : "bad", protocols.adb.reason ?? ""],
    ["ADB transport", protocols.adbTransport.ok ? "loaded" : "missing", protocols.adbTransport.ok ? "ok" : "bad", protocols.adbTransport.reason ?? ""],
  ];
  dom.capability.innerHTML = "";
  for (const [label, value, kind, note] of rows) {
    const row = document.createElement("div");
    row.className = "capability-row";
    row.innerHTML = `<span class="capability-label"></span><span class="capability-value"></span><span class="capability-note"></span>`;
    row.querySelector(".capability-label").textContent = label;
    const valueNode = row.querySelector(".capability-value");
    valueNode.textContent = value;
    valueNode.dataset.state = kind;
    row.querySelector(".capability-note").textContent = note ?? "";
    dom.capability.appendChild(row);
  }
  // Everything that matters is one line unless something is actually wrong; the
  // per-capability table stays available in the <details> above the steps.
  const failures = rows.filter(([, , kind]) => kind === "bad");
  if (dom.capabilitySummary) {
    if (failures.length === 0) {
      dom.capabilitySummary.textContent = "Browser ready ✓ — WebUSB and the protocol modules are loaded.";
      dom.capabilitySummary.dataset.state = "ok";
    } else {
      dom.capabilitySummary.textContent = `${failures.length} browser requirement(s) not met — open the details below.`;
      dom.capabilitySummary.dataset.state = "bad";
    }
  }
  if (!support.ok) {
    terminal.warn(support.reason);
    // A browser that cannot do the job is a page-level failure, not a log line.
    setStatusBar({ step: "device-build", message: support.reason, kind: "bad",
      action: null, secondary: "Open the capability details to see which check failed." });
  }
  return { support, protocols };
}

// --- releases and download --------------------------------------------------

const boards = installableBoards();

function boardLabel(board) {
  return profileForBoard(board)?.marketing ?? board ?? "your device";
}

function clearBundleReadiness() {
  state.bundleReady = false;
  state.bundleBoard = null;
  state.bundleHardwareAccepted = false;
  state.target = null;
  state.targetsJson = null;
  state.files = new Map();
  state.sums = null;
}

function discardAutomaticBundle() {
  state.downloadController?.abort();
  state.downloadController = null;
  state.fetchingBundle = false;
  stopDownloadTimer();
  const old = state.downloadedBundle;
  state.downloadedBundle = null;
  if (old) old.dispose().catch(error => terminal.warn(`download cleanup: ${error.message}`));
}

async function resolveSources() {
  const source = await discoverMirror({ mirrorBase: config.mirrorBase, origin: window.location.origin });
  const local = config.mirrorBase && !config.amonetMirrorBase
    ? await discoverMirror({ origin: window.location.origin }) : source;
  if (local?.amonetMirrorBase && !config.amonetMirrorBase) config.amonetMirrorBase = local.amonetMirrorBase;
  return source?.mirrorBase || config.bootstrapBase;
}

// --- plain-language helpers -------------------------------------------------

const KIND_WORD = { stable: "Stable release", development: "Development build" };

function kindWord(release) {
  return KIND_WORD[release?.kind] ?? "Build";
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown date";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** Best-effort size of one board's assets, read from the verified GitHub listing. */
function targetBytes(release, board) {
  const profile = profileForBoard(board);
  if (!release || !profile) return 0;
  const scoped = release.assets.filter(asset => asset.name.startsWith(`libreecho-${profile.slug}`));
  const list = scoped.length ? scoped : release.assets;
  return list.reduce((sum, asset) => sum + (asset.size ?? 0), 0);
}

function releasesForBoard() {
  if (!state.board) return state.releases;
  return state.releases.filter(release => releaseOffersBoard(release, state.board));
}

function renderBoardOptions() {
  if (!dom.deviceSelect) return;
  dom.deviceSelect.innerHTML = "";
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Choose your device…";
  dom.deviceSelect.appendChild(placeholder);
  for (const board of boards) {
    const option = document.createElement("option");
    option.value = board.board;
    option.textContent = board.marketing;
    dom.deviceSelect.appendChild(option);
  }
  dom.deviceSelect.value = state.board ?? "";
}

function pickDefaultRelease() {
  const candidates = [...releasesForBoard()].sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
  return candidates.find(release => release.kind === "stable") ?? candidates[0] ?? null;
}

function renderReleaseOptions() {
  if (!dom.releaseSelect) return;
  dom.releaseSelect.innerHTML = "";
  if (!state.board) {
    const hint = document.createElement("option");
    hint.value = "";
    hint.textContent = "Choose your device first";
    dom.releaseSelect.appendChild(hint);
    state.release = pickDefaultRelease();
    dom.releaseSelect.value = state.release?.tag ?? "";
    return;
  }
  const list = [...releasesForBoard()].sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
  if (list.length === 0) {
    const none = document.createElement("option");
    none.value = "";
    none.textContent = `No builds available for ${boardLabel(state.board)}`;
    dom.releaseSelect.appendChild(none);
    state.release = null;
    dom.releaseSelect.value = "";
    return;
  }
  for (const release of list) {
    const option = document.createElement("option");
    option.value = release.tag;
    option.textContent = `${kindWord(release)} · ${formatDate(release.publishedAt)} · ${formatSize(targetBytes(release, state.board))}`;
    dom.releaseSelect.appendChild(option);
  }
  state.release = pickDefaultRelease();
  dom.releaseSelect.value = state.release?.tag ?? "";
}

// --- download progress ------------------------------------------------------

function ensureDownloadPanel(visible) {
  if (dom.downloadPanel) dom.downloadPanel.style.display = visible ? "" : "none";
}

function setDownloadPhase(phase) {
  if (dom.downloadPhase) dom.downloadPhase.textContent = phase;
}

function renderDownloadProgress({ percent = 0, done = 0, total = 0, index = 0, count = 0, etaMs = null } = {}) {
  const clamped = Math.max(0, Math.min(100, percent));
  if (dom.downloadBar) dom.downloadBar.style.width = `${clamped.toFixed(1)}%`;
  if (dom.downloadPercent) dom.downloadPercent.textContent = `${Math.round(clamped)}%`;
  if (dom.downloadBytes) dom.downloadBytes.textContent = `${formatSize(done)} of ${formatSize(total)}`;
  if (dom.downloadFiles) dom.downloadFiles.textContent = count ? `file ${Math.min(Math.max(index, 1), count)} of ${count}` : "";
  if (dom.downloadEta) dom.downloadEta.textContent = Number.isFinite(etaMs) && etaMs > 0 ? `about ${formatDuration(etaMs)} left` : "";
}

function resetProgressClock() {
  state.progressClock = { startedAt: Date.now(), done: 0, total: 0, rate: 0 };
}

function etaFor(done, total) {
  const clock = state.progressClock;
  if (!clock || !total || done <= 0) return null;
  const elapsed = Math.max(1, Date.now() - clock.startedAt);
  clock.rate = done / elapsed;
  clock.done = done;
  clock.total = total;
  return computeEta({ done, total, elapsedMs: elapsed });
}

function startDownloadTimer() {
  stopDownloadTimer();
  state.downloadTimer = setInterval(() => {
    const clock = state.progressClock;
    if (!clock || !clock.total || clock.done >= clock.total) return;
    const percent = (clock.done / clock.total) * 100;
    renderDownloadProgress({ percent, done: clock.done, total: clock.total, index: clock.index ?? 0, count: clock.count ?? 0, etaMs: etaFor(clock.done, clock.total) });
  }, 1000);
}

function stopDownloadTimer() {
  if (state.downloadTimer) { clearInterval(state.downloadTimer); state.downloadTimer = null; }
}

function showDownloadError(message) {
  if (dom.downloadError) { dom.downloadError.textContent = message; dom.downloadError.style.display = ""; }
  if (dom.buttons.retry) dom.buttons.retry.style.display = "";
}

function hideDownloadError() {
  if (dom.downloadError) { dom.downloadError.textContent = ""; dom.downloadError.style.display = "none"; }
  if (dom.buttons.retry) dom.buttons.retry.style.display = "none";
}

export function handleDownloadEvent(event) {
  if (!event) return;
  if (event.phase === "preparing") {
    setDownloadPhase("Preparing");
    if (dom.downloadFiles) dom.downloadFiles.textContent = event.name ? `reading ${event.name}` : "";
    return;
  }
  if (event.phase === "downloading") {
    setDownloadPhase("Downloading");
    const clock = state.progressClock;
    if (clock) { clock.index = event.index; clock.count = event.count; }
    renderDownloadProgress({
      percent: event.total ? (event.done / event.total) * 100 : 0,
      done: event.done, total: event.total, index: event.index, count: event.count,
      etaMs: etaFor(event.done, event.total),
    });
    if (event.fileBytes === 0 && event.name) {
      terminal.line(`[${event.index}/${event.count}] ${event.name} — ${formatSize(event.fileTotal)}`);
    }
    return;
  }
  if (event.phase === "verifying") {
    setDownloadPhase("Checking files");
    const clock = state.progressClock;
    if (clock) {
      if (Number.isFinite(event.index) && event.index > 0) clock.index = event.index;
      if (Number.isFinite(event.count) && event.count > 0) clock.count = event.count;
    }
    const index = clock?.index ?? 0;
    const count = clock?.count ?? 0;
    // Keep the file X of Y counter visible while hashing; filenames belong in
    // the log, not in the compact counter. The ETA is unknown during hashing.
    if (dom.downloadFiles && count > 0) {
      dom.downloadFiles.textContent = `file ${Math.min(Math.max(index, 1), count)} of ${count}`;
    }
    if (dom.downloadEta) dom.downloadEta.textContent = "";
    if (event.name) terminal.line(`checking ${event.name}`);
    return;
  }
  if (event.phase === "complete") {
    renderDownloadProgress({ percent: 100, done: event.total, total: event.total, index: event.count, count: event.count });
  }
}


export async function fetchBundleAutomatically({ mirrorBase = null, reuse = false, board = null, onEvent = handleDownloadEvent } = {}) {
  if (state.running) throw new Error("cannot download during an active run");
  const release = state.release;
  if (!release) return false;
  const chosenBoard = board ?? state.board ?? "radar_puffin";
  const chosenProfile = profileForBoard(chosenBoard);
  // Name the acceptance gate for a board that exists but is not offered; a
  // forged board or a hand-set state.board never reaches a download.
  if (chosenProfile && !targetHardwareAccepted(chosenProfile)) {
    showDownloadError(hardwareAcceptanceError(chosenProfile));
    return false;
  }
  if (!isInstallableBoard(chosenBoard)) {
    showDownloadError("Choose your device first, then download its build.");
    return false;
  }
  if (!releaseOffersBoard(release, chosenBoard)) {
    showDownloadError(`This build is not offered for ${boardLabel(chosenBoard)}. Choose a build made for your device.`);
    return false;
  }
  if (!reuse || state.downloadedBundle?.release !== release || state.downloadedBundle?.board !== chosenBoard) discardAutomaticBundle();
  state.downloadController?.abort();
  const controller = new AbortController();
  state.downloadController = controller;
  state.fetchingBundle = true;
  clearBundleReadiness();
  state.board = chosenBoard;
  setRunning(false);
  hideDownloadError();
  resetProgressClock();
  startDownloadTimer();
  ensureDownloadPanel(true);
  if (dom.downloadPanel) dom.downloadPanel.dataset.state = "";
  setDownloadPhase("Preparing");
  renderDownloadProgress({ percent: 0, done: 0, total: 0, index: 0, count: 0 });
  setStatus(dom.statusBundle, "downloading and checking", "pending");
  terminal.info(`preparing ${kindWord(release).toLowerCase()} ${release.tag} for ${boardLabel(chosenBoard)}`);
  let bundle;
  let store;
  try {
    mirrorBase ||= await resolveSources();
    controller.signal.throwIfAborted();
    if (!mirrorBase) throw new Error("no download source is configured for this page; use the advanced option to verify files you already downloaded");
    store = await createBundleStore();
    const targetsJson = await fetchTargetsJson(release, { mirrorBase, signal: controller.signal, store, onEvent });
    const target = targetForBoard({ tag: release.tag, board: chosenBoard, targetsJson });
    state.targetsJson = targetsJson;
    state.target = target;
    bundle = state.downloadedBundle ?? await fetchReleaseBundle(release, {
      board: chosenBoard, targetsJson, mirrorBase, signal: controller.signal, store, onEvent,
    });
    if (state.release !== release || state.downloadController !== controller) throw new Error("build changed during download");
    bundle.release = release;
    bundle.board = chosenBoard;
    state.downloadedBundle = bundle;
    const byName = new Map(bundle.files.map(file => [file.name, file]));
    controller.signal.throwIfAborted();
    await verifyBundle([...byName.values()], { automatic: true, target });
    if (state.bundleReady) {
      if (dom.downloadPanel) dom.downloadPanel.dataset.state = "ok";
      setDownloadPhase("Verified");
      renderDownloadProgress({ percent: 100, done: bundle.totalBytes ?? 0, total: bundle.totalBytes ?? 0, index: bundle.fileCount ?? 0, count: bundle.fileCount ?? 0 });
    }
    return state.bundleReady;
  } catch (error) {
    if (state.downloadController === controller) {
      clearBundleReadiness();
      state.downloadedBundle = null;
      setStatus(dom.statusBundle, "download failed", "bad");
      terminal.error(error.message);
      showDownloadError(error.message);
    }
    if (bundle) await bundle.dispose();
    else if (store?.dispose) { try { await store.dispose(); } catch { /* already disposed */ } }
    return false;
  } finally {
    if (state.downloadController === controller) {
      state.downloadController = null;
      state.fetchingBundle = false;
      terminal.endProgress();
      stopDownloadTimer();
      setRunning(false);
    }
  }
}


export async function loadReleases() {
  if (state.running) throw new Error("cannot refresh builds during an active run");
  discardAutomaticBundle();
  state.sums = null;
  state.files = new Map();
  state.bundleReady = false;
  state.bundleBoard = null;
  state.bundleHardwareAccepted = false;
  state.target = null;
  state.targetsJson = null;
  setRunning(false);
  hideDownloadError();
  ensureDownloadPanel(false);
  setStatus(dom.statusBundle, "nothing downloaded", "pending");
  setStatus(dom.statusRelease, "loading", "pending");
  terminal.info(`reading the build list for ${config.repository} (api.github.com)`);
  try {
    state.releases = await fetchReleaseIndex(config.repository);
  } catch (error) {
    setStatus(dom.statusRelease, "unavailable", "bad");
    terminal.error(`build list unavailable: ${error.message}`);
    terminal.warn("the installer still works: use the advanced option to verify files you downloaded yourself.");
    return;
  }
  renderBoardOptions();
  renderReleaseOptions();
  const preferredTag = config.releaseTag;
  if (preferredTag) {
    const preferred = state.releases.find((release) => release.tag === preferredTag
      && (!state.board || releaseOffersBoard(release, state.board)));
    if (preferred) { state.release = preferred; dom.releaseSelect.value = preferred.tag; }
  }
  describeSelectedRelease();
  setStatus(dom.statusRelease, state.release ? "ready" : "none", state.release ? "ok" : "bad");
  if (!state.board) terminal.info("choose your device above to see the builds made for it");
  else if (!state.release) terminal.warn(`no build for ${boardLabel(state.board)} is published yet`);
  else terminal.ok(`latest build for ${boardLabel(state.board)}: ${state.release.tag}`);
  setRunning(false);
}

function describeSelectedRelease() {
  if (!dom.releaseMeta) return;
  const release = state.release;
  dom.releaseMeta.innerHTML = "";
  if (!release) {
    const note = document.createElement("p");
    note.className = "fine-print";
    note.textContent = state.board
      ? `No build for ${boardLabel(state.board)} is available yet.`
      : "Choose your device to see the builds made for it.";
    dom.releaseMeta.appendChild(note);
    return;
  }
  const lines = [
    `${kindWord(release)} for ${state.board ? boardLabel(state.board) : "a supported device"} · ${formatDate(release.publishedAt)} · ${formatSize(targetBytes(release, state.board ?? "radar_puffin"))}`,
  ];
  if (release.prerelease) lines.push("This is a development preview, not a final release.");
  for (const line of lines) {
    const row = document.createElement("p");
    row.className = "fine-print";
    row.textContent = line;
    dom.releaseMeta.appendChild(row);
  }
  const tag = document.createElement("p");
  tag.className = "fine-print";
  tag.textContent = `build id: ${release.tag}`;
  dom.releaseMeta.appendChild(tag);
  const link = document.createElement("a");
  link.className = "text-link";
  link.href = releasePageUrl(release.tag, config.repository);
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "Open the release page";
  dom.releaseMeta.appendChild(link);
}

// --- bundle ----------------------------------------------------------------

export function resolveSelectionTarget(release, files = [], { target = state.target, targetsJson = state.targetsJson, board = state.board } = {}) {
  if (target) return target;
  if (!release) throw new Error("select a build first");
  // A combined release names its targets in a descriptor. Without the verified
  // descriptor there is no safe way to pick a board, so never fall back to the
  // legacy Radar alias for a release that advertises one.
  if (releaseDeclaresTargets(release) && !targetsJson) {
    throw new Error("this combined build needs its verified targets.json before a target can be resolved");
  }
  if (!targetsJson) return targetsForRelease({ tag: release.tag })[0];
  if (board) return targetForBoard({ tag: release.tag, board, targetsJson });
  const inventory = files.find((file) => typeof file?.name === "string"
    && file.name.endsWith("-SHA256SUMS") && !file.name.endsWith("-TWRPINSTALL-SHA256SUMS"));
  if (!inventory) throw new Error("choose your device first, or include the release's -SHA256SUMS file");
  const prefix = inventory.name.slice(0, -"-SHA256SUMS".length);
  const match = targetsForRelease({ tag: release.tag, targetsJson }).find((entry) => entry.prefix === prefix);
  if (!match) throw new Error("these files do not match any target published by this build");
  return match;
}

/**
 * For a combined release selected by hand, finds the advertised targets.json in
 * the selection, verifies its size and SHA-256 against the release API's record,
 * and returns its text. A release that advertises a descriptor but does not
 * carry a verifiable one is refused rather than treated as legacy Radar.
 */
async function resolveSelectedTargetsJson(release, byName) {
  if (!releaseDeclaresTargets(release)) return null;
  const name = targetsAssetName(release.tag);
  const file = byName.get(name);
  const asset = release.assets.find((entry) => entry.name === name);
  if (!file || !asset || !/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? "") || file.size !== asset.size) {
    throw new Error(`this combined build needs its verified ${name}: select it with the other files, or use Download`);
  }
  const actual = await sha256OfBlob(file);
  if (actual !== asset.digest.slice(7)) {
    throw new Error(`${name}: checksum does not match GitHub's record for this build`);
  }
  return file.text();
}

export async function verifyBundle(fileList, { automatic = false, target = null } = {}) {
  if (state.running) throw new Error("cannot change bundle during an active run");
  if (!automatic) discardAutomaticBundle();
  const release = state.release;
  const downloadController = automatic ? state.downloadController : null;
  state.bundleReady = false;
  state.bundleBoard = null;
  state.bundleHardwareAccepted = false;
  state.files = new Map();
  state.sums = null;
  state.installProtocol = null;
  state.fastbootBootImage = null;
  state.directRelease = null;
  state.directHelper = null;
  state.directManifestText = null;
  state.directManifestSha = null;
  state.directRoles = null;
  state.directTransferTotal = null;
  refreshControls();
  if (!release) {
    terminal.error("select a build first");
    return;
  }
  const files = [...fileList];
  const byName = new Map();
  for (const file of files) {
    if (byName.has(file.name)) {
      terminal.error(`duplicate selected asset: ${file.name}`);
      return;
    }
    byName.set(file.name, file);
  }
  let resolved;
  let selectedTargetsJson = null;
  try {
    // A hand-selected combined release carries its own descriptor; verify it
    // against the API record and resolve the board from it, never from a legacy
    // fallback or a stale target.
    selectedTargetsJson = target ? null : await resolveSelectedTargetsJson(release, byName);
    resolved = target ?? resolveSelectionTarget(release, files, { target: null, targetsJson: selectedTargetsJson, board: state.board });
  } catch (error) {
    terminal.error(error.message);
    if (automatic) showDownloadError(error.message);
    return;
  }
  const { normal: normalName, recovery: recoveryNames } = inventoryNamesForTarget({ tag: release.tag, target: resolved });
  try {
    const readPinnedInventory = async (name) => {
      const file = byName.get(name);
      const asset = release.assets.find((entry) => entry.name === name);
      if (!file || !asset || !/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? "") || file.size !== asset.size) {
        throw new Error(`${name}: missing published checksum file`);
      }
      const actual = await sha256OfBlob(file);
      if (actual !== asset.digest.slice(7)) throw new Error(`${name}: checksum inventory digest mismatch against GitHub's record`);
      return parseSums(await file.text());
    };
    const postFastboot = isPostFastbootInstaller(profileForBoard(resolved.board));
    const normal = await readPinnedInventory(normalName);
    const recovery = new Map();
    if (!postFastboot) {
      for (const name of recoveryNames) {
        for (const [entry, expected] of await readPinnedInventory(name)) {
          if (recovery.has(entry) && recovery.get(entry) !== expected) throw new Error(`${entry}: conflicting checksum inventories`);
          recovery.set(entry, expected);
        }
      }
    }
    const required = requiredMembersForTarget(resolved);
    for (const name of required.normal) {
      if (!normal.has(name)) throw new Error(`${name}: missing from the correct release checksum inventory`);
    }
    for (const name of required.recovery) {
      if (!recovery.has(name)) throw new Error(`${name}: missing from the recovery checksum inventory`);
    }
    const sums = new Map(normal);
    for (const [name, expected] of recovery) {
      if (sums.has(name) && sums.get(name) !== expected) throw new Error(`${name}: conflicting checksum inventories`);
      sums.set(name, expected);
    }
    for (const [name, expected] of sums) {
      const asset = release.assets.find((entry) => entry.name === name);
      if (!asset || asset.digest !== `sha256:${expected}` || byName.get(name)?.size !== asset.size) {
        throw new Error(`${name}: missing asset or published digest/size differs from the checksum listing`);
      }
    }
    const result = await verifyBundleFiles(files, {
      sums,
      onProgress: (fraction, name) => terminal.progress("checking files", fraction, name),
    });
    terminal.endProgress();
    if (result.failed.length || result.missing.length) {
      throw new Error(`not complete: ${result.failed.length} file(s) did not match, ${result.missing.length} missing`);
    }
    const build = JSON.parse(await result.byName.get(`${resolved.prefix}-build.json`).text());
    if (!build.board || String(build.board).toLowerCase() !== resolved.board) {
      throw new Error(`the build metadata names ${build.board ?? "no board"}, not ${resolved.board}`);
    }
    if (postFastboot) {
      // The fastboot boot-slot route consumes the verified boot image only. It
      // never extracts the recovery helper, verifies a recovery bundle or reads
      // OTA metadata, so a release without a TWRP bundle is still installable.
      const bootName = `${resolved.prefix}-boot.img`;
      const boot = result.byName.get(bootName);
      if (!boot) throw new Error(`the verified build is missing ${bootName}`);
      const bootBytes = new Uint8Array(await boot.arrayBuffer());
      if (bootBytes.length === 0) throw new Error(`${bootName} is empty`);
      const bootSha = await sha256OfBlob(boot);
      if (sums.get(bootName) !== bootSha) throw new Error(`${bootName}: digest changed after verification`);
      state.fastbootBootImage = { name: bootName, bytes: bootBytes, sha256: bootSha, size: bootBytes.length };
      state.installProtocol = null;
    } else {
      const manifestName = recoveryManifestNameForTarget(resolved);
      const manifest = result.byName.get(manifestName);
      if (!manifest) throw new Error(`the recovery bundle manifest (${manifestName}) is missing`);
      const parsedManifest = parseBundleManifest(await manifest.text(), resolved);
      const metadata = await extractRecoveryMetadata(result.byName, { prefix: resolved.prefix, manifestName });
      for (const [name, digest] of metadata.sums) {
        if (sums.has(name)) throw new Error(`${name}: derived metadata collides with inventory`);
        sums.set(name, digest);
        result.byName.set(name, metadata.files.get(name));
        result.checked.push({ name, sha256: digest, size: metadata.files.get(name).size });
      }
      // A protocol-2 release is fully verified on the computer here: every exact
      // transfer role resolves to a verified blob, the byte total matches, the
      // signed manifest verifies against the published key, and the bounded helper
      // extracts from the verified ZIP. A protocol-less bundle is left as legacy
      // for runInstall to refuse before unlock; a present-but-wrong protocol was
      // already rejected by parseBundleManifest.
      if (parsedManifest.protocol === DIRECT_PROTOCOL) {
        const prepared = await prepareDirectInstall({ parsed: parsedManifest, files: result.byName, sums, target: resolved, manifestName });
        state.installProtocol = DIRECT_PROTOCOL;
        state.directRoles = prepared.roles;
        state.directTransferTotal = prepared.transferBytesTotal;
        state.directHelper = prepared.helper;
        state.directManifestText = prepared.manifestText;
        state.directManifestSha = prepared.manifestSha256;
        state.directRelease = String(parsedManifest.fields.release ?? "");
      }
    }
    if (state.release !== release || (automatic && (downloadController?.signal.aborted || state.downloadController !== downloadController))) throw new Error("build selection changed during checking");
    state.target = resolved;
    if (selectedTargetsJson) state.targetsJson = selectedTargetsJson;
    state.sums = sums;
    state.files = result.byName;
    state.bundleBoard = build.board;
    state.bundleHardwareAccepted = build.hardware_accepted === true;
    state.bundleReady = true;
    setRunning(false);
    setStatus(dom.statusBundle, `${result.checked.length} files verified`, "ok");
    terminal.ok(`complete bundle verified against the published checksums and GitHub's record (${build.board})`);
    if (!state.bundleHardwareAccepted) {
      terminal.warn("this build is not marked hardware-accepted; it can be verified but not installed by this page");
    }
  } catch (error) {
    if (automatic && state.downloadController !== downloadController) return;
    terminal.endProgress();
    setStatus(dom.statusBundle, "checking failed", "bad");
    terminal.error(error.message);
    if (automatic) showDownloadError(error.message);
  }
}

// --- device ----------------------------------------------------------------

/**
 * What the operator is told when a fastboot query read nothing at all.
 *
 * The page must not remember an empty identity: it would both block the install
 * ("fastboot serialno is missing") and refuse the recovery entry ("a device is
 * already identified"), leaving a reloaded page with no way forward.
 */
export const EMPTY_FASTBOOT_IDENTITY_MESSAGE = "the device did not answer fastboot";

export async function queryDevice({ any = false, open = openFastboot, recoveryOpen = openAdb } = {}) {
  // The page opens one USB connection at a time. Taken BEFORE any await and
  // before the state reset below, so a refused query cannot invalidate an
  // identity an in-flight ADB operation is still using.
  // `shareWith: ["query"]` — a second query is superseded, not refused: the
  // deviceQueryEpoch contract already makes the older one close its own session.
  const releaseOperation = beginDeviceOperation("query", { shareWith: ["query"] });
  if (!releaseOperation) return null;
  let inRecovery = null;
  try {
    return await runDeviceQuery({ any, open });
  } catch (error) {
    // The chosen Echo is in TWRP, not fastboot. The operator already granted this
    // exact USB device, so carry straight on into the recovery entry with it
    // rather than sending them to another button (issue #322). Never during a
    // run: a run's own query must fail closed exactly as before.
    if (error?.code !== RECOVERY_NOT_FASTBOOT_CODE || !error.recoveryDevice || state.running || state.identity) throw error;
    inRecovery = error.recoveryDevice;
  } finally {
    releaseOperation();
  }
  terminal.info("this Echo is in recovery, not fastboot; reading its identity from recovery on the same USB device "
    + "(no second permission prompt, and the unlock is never sent from here)");
  try {
    return await startFromRecovery({ request: async () => inRecovery, open: recoveryOpen });
  } catch (error) {
    terminal.error(`starting from recovery failed: ${error.message}`);
    return null;
  }
}

/** The body of `queryDevice`, with the page-wide USB slot already claimed. */
async function runDeviceQuery({ any, open }) {
  // Never carry a previous unlock decision into a failed or superseded query.
  // This function also serves the run-owned query when no device is selected.
  const epoch = ++state.deviceQueryEpoch;
  endPostInstall();
  state.fastboot = null;
  state.identity = null;
  state.payloadBytes = null;
  state.payloadName = "";
  dom.archiveInput.value = "";
  dom.payloadInput.value = "";
  invalidateRecovery({ close: true });
  dom.devicePanel.innerHTML = "";
  refreshControls();
  currentStage("device");
  // Set when the device answered nothing, so the failure handler below can keep
  // the refusal as the LAST thing it publishes — a repaint after the message
  // would overwrite the sticky status bar with the generic stage text.
  let answeredNothing = false;
  try {
    if (any) terminal.info("unfiltered chooser: the browser will list every USB device on this machine");
    const session = await open({ onLog: (line) => terminal.line(line), any });
    if (state.deviceQueryEpoch !== epoch) {
      await closeRecoverySession(session);
      throw new StageError("device", "device query superseded by another selection");
    }
    state.fastboot = session;
    terminal.ok(`fastboot device ready: ${describeUsbDevice(session.device)}`);
    currentStage("identity");
    const identity = await readFastbootIdentity(session.client, terminal);
    if (state.deviceQueryEpoch !== epoch) {
      await closeRecoverySession(session);
      throw new StageError("device", "device query superseded by another selection");
    }
    // A device that answered NOTHING is not an identity. Storing one — even an
    // all-empty one — is what wedged the page on 2026-10-03: the status bar then
    // said "Install is not available yet: fastboot serialno is missing" and the
    // recovery entry was refused as "a device is already identified", so a
    // reloaded page could not continue. Product AND serial both empty is exactly
    // what adbd (or a wedged interface) looks like to a fastboot client: refuse,
    // close, leave state.identity null so the recovery entry stays available.
    if (!identity.product && !identity.serialRaw) {
      await closeRecoverySession(session);
      state.fastboot = null;
      dom.devicePanel.innerHTML = "";
      answeredNothing = true;
      throw new StageError("device", EMPTY_FASTBOOT_IDENTITY_MESSAGE);
    }
    state.identity = identity;
    state.payloadBytes = null;
    state.payloadName = "";
    setStatus(dom.statusPayload, "select the pinned archive for this device", "pending");
    state.adb = null;
    state.recoverySerial = null;
    state.kaeruHeader = null;
    const assessment = assessIdentity(identity, terminal, { selectedBoard: state.target?.board ?? state.bundleBoard ?? null });
    renderDevicePanel(identity, assessment);
    setStatus(
      dom.statusDevice,
      `${identity.product || "unknown"} · ${assessment.unlocked ? "unlocked" : "locked"} · ${identity.serialMasked}`,
      identity.profile ? (assessment.unlocked ? "ok" : "warn") : "bad",
    );
    refreshControls();
    if (state.downloadedBundle && !state.fetchingBundle) await fetchBundleAutomatically({ reuse: true });
    if (state.deviceQueryEpoch === epoch && config.amonetMirrorBase
      && amonetRequirement().mode === "required" && !state.payloadBytes) {
      await fetchPinnedAmonetArchive().catch(error => {
        if (state.deviceQueryEpoch !== epoch) return;
        setStatus(dom.statusPayload, "select the pinned archive for this device", "pending");
        terminal.warn(`select pinned Amonet ZIP manually: ${error.message}`);
      });
    }
    return identity;
  } catch (error) {
    if (state.deviceQueryEpoch === epoch) {
      state.identity = null;
      state.fastboot = null;
      state.payloadBytes = null;
      state.payloadName = "";
      invalidateRecovery({ close: true });
      dom.devicePanel.innerHTML = "";
      // A device that answered nothing is reported as exactly that, not as
      // "not connected": nothing was ever read from it, so the operator must be
      // pointed at the recovery entry rather than at a cable they already have
      // plugged in. Published AFTER the repaint so nothing overwrites it.
      setStatus(dom.statusDevice, answeredNothing ? "did not answer" : "not connected", "bad");
      refreshControls();
      if (answeredNothing) {
        terminal.error("the device did not answer fastboot — nothing was read from it. "
          + "If your Echo is in recovery, use “My Echo is already in recovery” instead.");
      }
    }
    throw error;
  }
}

function renderDevicePanel(identity, assessment) {
  dom.devicePanel.innerHTML = "";
  const blocked = installReadinessReason();
  // A recovery-entered identity has no fastboot getvar to report, so the rows it
  // cannot honestly fill are replaced with what it *can* prove: how the device
  // was found, and that the unlock was therefore already applied.
  const fromRecovery = identity.source === "recovery";
  const rows = fromRecovery ? [
    ["model", `${identity.profile.marketing} (read from the running TWRP)`],
    ["recovery board", identity.recoveryBoard || "(not reported)"],
    ["TWRP version", identity.twrpVersion || "(not reported)"],
    ["USB serial", identity.serialRaw || "(not reported)"],
    ["unlock_status", "unlocked (Kaeru LK header intact in expdb)"],
    ["found by", "reading the device from recovery — no fastboot identity existed on this page"],
    ["serial privacy", "shown only in this local panel; masked in the log"],
    ["recognised target", `${identity.profile.marketing} — ${identity.profile.libreEcho}`],
    ["userdata contract", identity.profile ? `${(identity.profile.userdataContractSectors ?? []).join(" or ")} sectors` : "—"],
    ["next step", blocked ? `install blocked: ${blocked}` : "recovery verification"],
  ] : [
    ["model", identity.profile ? `${identity.profile.marketing} (inferred from LK product)` : "unrecognised LK product"],
    ["fastboot product", identity.product || "(not reported)"],
    ["USB serial", identity.serialRaw || "(not reported)"],
    ["unlock_status", identity.unlockStatus || "(not reported)"],
    ["LK build description", identity.lkBuild || "(not reported)"],
    ["preloader build description", identity.plBuild || "(not reported)"],
    ["secure", identity.secure || "(not reported)"],
    ["rpmb_state", identity.rpmbState || "(not reported)"],
    ["max-download-size", identity.maxDownload || "(not reported)"],
    ["serial privacy", "shown only in this local panel; masked in the log"],
    ["recognised target", identity.profile ? `${identity.profile.marketing} — ${identity.profile.libreEcho}` : "not a declared LibreEcho target"],
    ["userdata contract", identity.profile ? `${(identity.profile.userdataContractSectors ?? []).join(" or ")} sectors` : "—"],
    ["next step", blocked ? `install blocked: ${blocked}` : (assessment.unlocked ? "recovery verification" : "unlock preflight")],
  ];
  for (const [label, value] of rows) {
    const row = document.createElement("div");
    row.className = "device-row";
    row.innerHTML = "<span></span><strong></strong>";
    row.querySelector("span").textContent = label;
    row.querySelector("strong").textContent = value;
    dom.devicePanel.appendChild(row);
  }
}

/**
 * How long the page waits for TWRP before giving up, in milliseconds.
 *
 * Ten minutes, not three: the operator may have to reboot the device by hand and
 * then find Chrome's device chooser. A short deadline expired while a perfectly
 * healthy TWRP was waiting on a human, and the only recovery was reloading the
 * page — which loses every verified artifact. The wait is still bounded and the
 * countdown is visible, and a timeout after a submitted unlock is recoverable
 * in-page via "Continue from TWRP" (see state.unlockSubmitted).
 *
 * Re-exported from ./stages.js so the page wait and the standalone
 * `waitForRecovery` helper share one deadline instead of drifting apart.
 */
export { RECOVERY_TIMEOUT_MS, RECOVERY_POLL_INTERVAL_MS } from "./stages.js";

/** "9:58" / "45s" — the countdown shown while waiting for TWRP. */
export function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(Number(ms ?? 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}:${String(seconds).padStart(2, "0")}` : `${seconds}s`;
}

// --- recovery handoff ------------------------------------------------------

// One lock for the whole page: the background recovery poll and a user-granted
// chooser must never open the same USB interface at the same time.
const recoveryLock = createMutex();
let recoveryWake = null;

// Exactly one owner per USB device at a time.
//
// Serialising validation behind a mutex is not enough. While the poller is
// opening a device and the operator clicks "Allow TWRP access", the second open
// is queued but still *starts* against the same physical interface, so two
// USBDevice opens and two CNXN handshakes interleave on one USB interface and
// both fail ("waiting for CNXN/AUTH", "no more data from the device") even
// though TWRP is healthy. This registry makes ownership exclusive per device so
// a contender skips instead of queueing. The mutex stays as the final
// serialisation point for the case where two owners disagree about a key.
const recoveryClaims = new Map();

/**
 * ONE device operation in flight for the whole page.
 *
 * The per-device registry above cannot see the fastboot query at all: `queryDevice`
 * opens a fastboot transport without ever claiming a recovery key, so a fastboot
 * open and an ADB open could run against the same physical interface at once —
 * the live 2026-10-03 interleaved-CNXN failure. Ownership has to be page-wide, not
 * per-key, because the page has exactly one Echo.
 *
 * The guard is a plain token, never a queue: a contender refuses immediately with
 * a terminal.warn and a status-bar message rather than waiting, because "wait,
 * then open the same interface anyway" is precisely the race. It is taken before
 * the first await of each entry point and released in a finally, so a refusal, a
 * cancel, a timeout and a thrown transport error all free it.
 *
 * A token object rather than the kind alone, so a same-kind re-entry cannot have
 * its release clear the newer holder's claim.
 */
let deviceOperation = null;

/** Human-readable names, used in the refusal the operator reads. */
const DEVICE_OPERATION_LABELS = {
  query: "Query device",
  entry: "My Echo is already in recovery",
  grant: "Allow USB access to TWRP",
  poll: "waiting for TWRP",
};

function describeOperation(kind) {
  return DEVICE_OPERATION_LABELS[kind] ?? "another USB operation";
}

/** The kind of operation this page currently owns, or null. */
function currentDeviceOperation() {
  return deviceOperation?.kind ?? null;
}

/** True while this page owns its single USB operation slot. */
function deviceOperationBusy() {
  return deviceOperation !== null;
}

/**
 * Claims the page's single USB operation slot.
 *
 * Returns a release function instead of throwing, so every caller can release it
 * in its own `finally` without a try/catch dance. `null` is returned when a
 * *different* operation already holds the slot — after warning the operator,
 * which is the whole point of refusing rather than queueing.
 *
 * `shareWith` names kinds that may coexist with this one. Only `queryDevice` uses
 * it: a second query is not a second USB owner, because the epoch contract
 * (`state.deviceQueryEpoch`) already makes an older in-flight query close its
 * own late session and throw "superseded" instead of binding. Two different
 * operations, by contrast, have no such contract and would interleave.
 */
function beginDeviceOperation(kind, { shareWith = [] } = {}) {
  if (deviceOperation && deviceOperation.kind !== kind && !shareWith.includes(deviceOperation.kind)) {
    // Repaint the controls FIRST. The warning below is mirrored into the status
    // bar by the terminal's onLine hook, and any repaint afterwards would
    // overwrite that message with the generic stage text — so the refusal has to
    // be the last thing this function does.
    refreshControls();
    terminal.warn(`${describeOperation(kind)} refused: ${describeOperation(deviceOperation.kind)} `
      + "is already running on this page. Only one USB connection is opened at a time — "
      + "wait for it to finish, then press this again.");
    return null;
  }
  const token = { kind };
  deviceOperation = token;
  return () => {
    if (deviceOperation !== token) return;
    deviceOperation = null;
    // The holder repainted the controls while it still held the slot, so the USB
    // buttons are still disabled. Re-enable only those: a full repaint here would
    // overwrite a failure message the holder just put in the status bar.
    refreshUsbButtons();
  };
}

/**
 * Identity of a granted USBDevice for ownership purposes. The descriptor serial
 * is the strongest key; otherwise the vendor/product pair. A key is only ever a
 * *claim* identity — the ADB-reported serial in claimRecoveryDevice stays the
 * authoritative acceptance gate.
 */
function claimKey(device) {
  const serial = String(device?.serialNumber ?? "").trim();
  if (serial) return `serial:${serial}`;
  return `usb:${device?.vendorId ?? "?"}:${device?.productId ?? "?"}`;
}

/** True when someone else already owns this device, so a contender must skip. */
function isRecoveryDeviceBusy(device) {
  return recoveryClaims.has(claimKey(device));
}

/** Raised when a claim is refused because another owner holds the device. */
class RecoveryDeviceBusy extends StageError {
  constructor(device) {
    super("recovery", `another part of this page already has this USB device open (${device?.vendorId ?? "?"}:${device?.productId ?? "?"})`);
    this.name = "RecoveryDeviceBusy";
    this.busy = true;
  }
}

// `state.abort` only means "the operator stopped an active run"; a standalone
// recovery grant or find (no run in progress) must not be blocked by a stale
// flag left over from a previous stopped run.
function isStopped() {
  return state.running && state.abort;
}

// Every wait owns a generation. A generation is invalidated by a stop, a
// timeout, the end of the run, or a newer wait replacing this one, so a poll or
// chooser that resolves late can never bind a session to a superseded run.
function nextRecoveryEpoch() {
  state.recoveryEpoch += 1;
  return state.recoveryEpoch;
}

function isEpochStale(epoch) {
  return epoch != null && epoch !== state.recoveryEpoch;
}

// A session the current generation still owns, matching the frozen serial,
// satisfies a claim without opening a second USB interface.
function acceptedRecoveryFor(expectedSerial) {
  return Boolean(state.adb && state.kaeruHeader && state.recoverySerial === expectedSerial
    && !isEpochStale(state.recoveryAcceptedEpoch));
}

/**
 * Drops the bound recovery session and invalidates every in-flight wait/grant.
 * Used on stop, timeout, run-end and after a recovery reboot, where the previous
 * session has already been disconnected by the reboot.
 */
export function invalidateRecovery({ close = true } = {}) {
  const session = state.recoverySession;
  nextRecoveryEpoch();
  state.recoverySession = null;
  state.recoveryAcceptedEpoch = 0;
  state.adb = null;
  state.recoverySerial = null;
  state.kaeruHeader = null;
  if (close && session) closeRecoverySession(session).catch(() => { /* the reboot already disconnected it */ });
  return session;
}

function isChooserCancel(error) {
  const name = String(error?.name ?? "");
  const message = String(error?.message ?? error ?? "");
  return name === "NotFoundError" || /no device selected|cancelled|canceled|user (denied|aborted)/i.test(message);
}

async function closeRecoverySession(session) {
  if (!session) return;
  try {
    await (session.client?.close?.() ?? session.close?.());
  } catch { /* disconnect during a USB mode change */ }
}

function recoverySleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || isStopped()) { reject(new RecoveryStopped()); return; }
    let done = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if (recoveryWake === wake) recoveryWake = null;
    };
    const finish = (settle, value) => {
      if (done) return;
      done = true;
      cleanup();
      settle(value);
    };
    const onAbort = () => finish(reject, new RecoveryStopped());
    const wake = () => finish(resolve);
    timer = setTimeout(() => finish(resolve), Math.max(0, ms));
    signal?.addEventListener?.("abort", onAbort);
    recoveryWake = wake;
  });
}

function wakeRecoveryWaiter() {
  if (recoveryWake) { const wake = recoveryWake; wake(); }
}

/**
 * Rejects as soon as `signal` aborts, without cancelling the underlying work.
 *
 * F7: when the deadline fires, this rejects the wait but the in-flight
 * `claimRecoveryDevice` keeps running — it holds its `recoveryClaims` entry and
 * the open interface until its own ADB deadlines expire. An immediately
 * following "Continue from TWRP" wait therefore skips that device as
 * `RecoveryDeviceBusy` for a few seconds. That is correct and self-healing: the
 * claim's `finally` releases both. Do NOT "fix" it by removing that `finally`.
 */
function abortable(promise, signal) {
  if (signal?.aborted) return Promise.reject(new RecoveryStopped());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new RecoveryStopped());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Stop button entry point: cancel any in-flight wait promptly. */
export function requestStop() {
  state.abort = true;
  nextRecoveryEpoch(); // every generation captured before the stop is now stale
  try { state.recoveryAbort?.abort(); } catch { /* already aborted */ }
  wakeRecoveryWaiter();
}

// The wait UI carries a visible countdown, because a human (Chrome's chooser)
// is inside this deadline. `state.recoveryDeadline` is the absolute time the
// wait expires; null when not waiting.
function enterRecoveryWaitingUI(deadline = null) {
  state.recoveryWaiting = true;
  state.recoveryDeadline = deadline;
  // A new wait must re-earn its prompt: a grant probe from an earlier wait must
  // not silently suppress a click this run genuinely needs.
  state.recoveryAlreadyGranted = false;
  state.recoveryOtherSerial = null;
  state.recoveryLibreEcho = null;
  if (dom.buttons.grantRecovery) dom.buttons.grantRecovery.textContent = "Allow USB access to TWRP…";
  if (dom.recoveryWait) {
    dom.recoveryWait.style.display = "";
    dom.recoveryWait.textContent =
      "Waiting for TWRP to appear. When it does, choose the new USB device named “Echo” in Chrome's prompt. "
      + "The install continues automatically once it is connected.";
  }
  renderRecoveryCallout();
  paintRecoveryCountdown(deadline);
  refreshControls();
  // A permission granted on an earlier run persists in Chrome, so before asking
  // for a click we look — silently, never opening a chooser — at the devices
  // this origin already holds. If ours is among them the background poller
  // binds it and the operator is never prompted at all.
  checkAlreadyGranted().catch(() => { /* the prompt stays available */ });
}

/**
 * True when this page already holds a permission for the selected device's
 * recovery identity. Read-only: getDevices never opens an interface, so this
 * cannot race the poller or the single-ownership rule.
 */
export async function checkAlreadyGranted({ grantedDevices = grantedAdbDevices, serial = null } = {}) {
  const expected = String(serial ?? state.identity?.serialRaw ?? "").trim();
  if (!expected) return false;
  const devices = await grantedDevices();
  if (!Array.isArray(devices)) return false;
  // Only a granted device whose USB serial is this Echo's counts. Any other
  // granted TWRP device (a phone, another Echo) must not hide the button.
  const found = devices.some((device) => deviceSerialVerdict(device, expected) === "match");
  if (found) {
    state.recoveryAlreadyGranted = true;
    terminal.line("this page already holds USB access for your Echo; no permission click is needed");
  }
  return found;
}

/**
 * The large operator prompt, shown in the active step card as well as the bar.
 * The countdown lives in this node too, so the number the operator reads is the
 * number the page is enforcing.
 */
function renderRecoveryCallout() {
  const node = document.getElementById("callout-connect-device");
  if (!node) return;
  if (!state.recoveryWaiting) {
    node.hidden = true;
    node.textContent = "";
    return;
  }
  node.hidden = false;
  node.innerHTML = "";
  const title = document.createElement("strong");
  title.textContent = "Your Echo needs one click from you";
  const body = document.createElement("span");
  const countdown = document.createElement("span");
  countdown.id = "recovery-callout-countdown";
  if (state.recoveryLibreEcho?.sameSerial) {
    title.textContent = "Your Echo started LibreEcho, not TWRP";
    body.textContent = ` ${libreEchoDuringWaitText()} `;
  } else if (state.recoveryOtherSerial) {
    title.textContent = "An Echo in recovery reports a different serial";
    body.textContent = ` It reports ${state.recoveryOtherSerial}, not ${state.identity?.serialMasked ?? "the fastboot serial"}, so this page will not use it by itself. `
      + "If it is the Echo you just unlocked, stop waiting, then press “My Echo is already in recovery”. "
      + "Its identity is then read from recovery, and the unlock is not sent again.";
  } else {
    body.textContent = " Press the button below, then choose the USB device named “Echo” in Chrome’s list. "
      + "It can take about 15 seconds to appear while your Echo restarts, and the list updates by itself. "
      + "The install then continues automatically.";
  }
  node.append(title, body);
  const tail = document.createElement("div");
  tail.id = "recovery-callout-tail";
  tail.className = "fine-print";
  node.appendChild(tail);
  paintCalloutCountdown();
}

/** Repaints the countdown in the callout only; the prompt text is not rewritten. */
function paintCalloutCountdown() {
  const tail = document.getElementById("recovery-callout-tail");
  if (!tail || !state.recoveryWaiting) return;
  tail.textContent = state.recoveryDeadline == null
    ? "Waiting. This page keeps looking until you stop it."
    : `${formatCountdown(state.recoveryDeadline - Date.now())} left before this page gives up. You can keep waiting and press the button again.`;
}

/** Repaints the visible countdown. The surrounding prompt text is not rewritten. */
function paintRecoveryCountdown(deadline) {
  if (deadline == null) {
    if (dom.recoveryCountdown) dom.recoveryCountdown.textContent = "";
    return;
  }
  if (dom.recoveryCountdown) dom.recoveryCountdown.textContent = `${formatCountdown(deadline - Date.now())} left`;
  paintCalloutCountdown();
}

function leaveRecoveryWaitingUI() {
  state.recoveryWaiting = false;
  state.recoveryDeadline = null;
  if (dom.buttons.grantRecovery) dom.buttons.grantRecovery.textContent = "Allow USB access to TWRP";
  if (dom.recoveryWait) { dom.recoveryWait.style.display = "none"; dom.recoveryWait.textContent = ""; }
  if (dom.recoveryCountdown) dom.recoveryCountdown.textContent = "";
  renderRecoveryCallout();
}

/**
 * Runs `body` as the page's single owner of one recovery USB device.
 *
 * Ownership is taken BEFORE the mutex, because serialising behind it is not
 * enough: a queued open still *starts* against the same physical interface, and
 * two USBDevice opens interleave two CNXN handshakes on one cable. The registry
 * entry is released in a finally on every path — success, refusal, timeout or
 * transport error — so a contender skips rather than waits, and the next attempt
 * starts from a clean registry.
 */
async function withExclusiveRecoveryClaim(device, { epoch = null, stale = null, body } = {}) {
  const key = claimKey(device);
  // Refuse before any await: a queued open is exactly the interleaved-CNXN race.
  if (isRecoveryDeviceBusy(device)) throw new RecoveryDeviceBusy(device);
  recoveryClaims.set(key, { epoch: epoch ?? state.recoveryEpoch, at: Date.now() });
  try {
    return await recoveryLock.run(async () => {
      if (stale?.()) throw new RecoveryStopped();
      return await body();
    });
  } finally {
    recoveryClaims.delete(key);
  }
}

/**
 * Opens one candidate device, validates it as the selected TWRP device (serial,
 * board, Kaeru) and only then binds it to the run. The frozen identity and the
 * caller's generation/abort token are re-checked inside the lock and again after
 * every awaited validation, so a stop, a newer wait or a late result is disposed
 * rather than bound, and an already-accepted session is reused instead of
 * opening a second interface.
 *
 * Ownership is exclusive per USB device and is taken BEFORE the mutex, so a
 * poller and a grant click on the same physical device never both start an open.
 * The registry entry is released in a finally on every path — success, refusal,
 * timeout or transport error — and the session itself is always closed before the
 * claim is dropped, so the next attempt opens a clean interface.
 */
async function claimRecoveryDevice(device, { expectedSerial, expectedBoard, identity = null,
  epoch = null, open = openAdb, openSession = null, signal = null } = {}) {
  const stale = () => signal?.aborted || isStopped() || isEpochStale(epoch)
    || (identity != null && state.identity !== identity);
  return withExclusiveRecoveryClaim(device, { epoch, stale, body: async () => {
    if (!expectedBoard) {
      throw new StageError("recovery", "the selected device has no declared board; refusing an unqualified recovery session");
    }
    // A session already accepted for this generation satisfies the claim without
    // opening a second interface for the same device.
    if (acceptedRecoveryFor(expectedSerial)) return state.recoverySession ?? { client: state.adb };
    const session = openSession
      ? await openSession()
      : await open({ device, onLog: (line) => terminal.line(line) });
    if (!session) throw new StageError("recovery", "the browser returned no recovery device");
    if (stale()) { await closeRecoverySession(session); throw new RecoveryStopped(); }
    try {
      const validated = await validateRecoverySession({ client: session.client, expectedSerial, expectedBoard, terminal });
      // Re-check after the awaited validation: a stop or a newer generation must
      // never bind a session that arrived late.
      if (stale()) throw new RecoveryStopped();
      state.adb = session.client;
      state.recoverySession = session;
      state.recoveryAcceptedEpoch = epoch ?? state.recoveryEpoch;
      state.kaeruHeader = validated.header;
      state.recoverySerial = expectedSerial;
      refreshControls();
      session.validated = validated;
      return session;
    } catch (error) {
      // Release the interface before the claim is dropped, so the next poll or
      // grant gets a clean retry rather than inheriting a half-open transport.
      await closeRecoverySession(session);
      throw error;
    }
  } });
}

/**
 * "Start from recovery": the only entry for a page that was reloaded (or opened
 * for the first time) while the Echo is already unlocked and sitting in TWRP.
 *
 * Everything else on this page derives from a fastboot `getvar` identity, so a
 * fresh page had no way to continue: awaitRecovery/grantRecovery refuse without
 * one, and re-querying fastboot is impossible because the device is not in
 * fastboot. This reads the identity from the recovery environment itself and
 * builds the same shape `readFastbootIdentity` produces, so every downstream
 * gate is unchanged.
 *
 * It never trusts the chooser. Chrome's list is scoped to the measured TWRP
 * VID:PID and nothing else — there is no serial to narrow it with yet — so the
 * serial, board, TWRP version and Kaeru expdb header are ALL read back from the
 * device and every one of them must qualify before any state is bound. A device
 * that fails any of them is closed, and nothing is remembered: the next attempt
 * starts clean.
 */
export async function startFromRecovery({ request = null, open = openAdb } = {}) {
  // A download in progress does not block it: like the fastboot query, it only
  // reads the device, and every install gate is evaluated again at Run. Issue
  // #322: the button was greyed out during the download, so the operator
  // pressed the only enabled recovery button, which needed a fastboot identity.
  if (state.running) {
    throw new StageError("recovery", "starting from recovery is only available while no install is running");
  }
  if (state.identity) {
    throw new StageError("recovery", "a device is already identified; query the device in fastboot instead of replacing that identity");
  }
  // Claimed before requestDevice: it must stay the first device action for the
  // button's user activation, and no chooser may open while a fastboot query or
  // an ADB poll already has this one USB interface.
  const releaseOperation = beginDeviceOperation("entry");
  if (!releaseOperation) return null;
  let found = null;
  try {
    return await runRecoveryEntry({ request, open });
  } catch (error) {
    if (!(error instanceof InstalledLibreEchoFound)) throw error;
    found = error;
  } finally {
    releaseOperation();
  }
  // The operator chose an Echo that is running LibreEcho (18d1:d001): it is
  // installed, not in recovery. Nothing is identified or bound; the device is
  // the one they picked in Chrome's list, so hand over to the read-only
  // post-install check for that serial, which shows how to open setup.
  terminal.ok(`${found.message}; it needs nothing from the recovery step`);
  terminal.info("checking LibreEcho on this Echo (read-only), then showing how to open its setup page; "
    + `to install again instead, put it into recovery by hand: ${MANUAL_RECOVERY_STEPS}`);
  await (postInstallHook ?? waitForLibreEcho)({ serial: found.serial, found: true })
    .catch((error) => terminal.warn(`checking LibreEcho failed: ${error.message}`));
  return null;
}

/** The body of `startFromRecovery`, with the page-wide USB slot already claimed. */
async function runRecoveryEntry({ request, open }) {
  if (state.recoveryGrantInFlight) {
    terminal.warn("a browser USB permission chooser is already open; finish that one first");
    return null;
  }
  state.recoveryGrantInFlight = true;
  // requestDevice must be the FIRST device action so the button's user
  // activation is still valid: no await precedes it.
  const choose = request ?? ((options) => requestRecoveryDevice(options));
  let device;
  try {
    device = await choose({ serial: null });
  } catch (error) {
    if (isChooserCancel(error)) {
      terminal.warn("no USB device was chosen; your Echo is unchanged");
      refreshControls();
      return null;
    }
    throw new StageError("recovery", `the browser device chooser failed: ${error.message}`);
  }
  // This entry owns a fresh generation: any older in-flight wait or grant is now
  // stale, so a late result can never bind over this session.
  const epoch = nextRecoveryEpoch();
  let session;
  try {
    session = await withExclusiveRecoveryClaim(device, {
      epoch,
      stale: () => isStopped() || isEpochStale(epoch),
      body: async () => {
        const opened = await open({ device, onLog: (line) => terminal.line(line) });
        if (!opened) throw new StageError("recovery", "the browser returned no recovery device");
        try {
          const probe = await probeRecoveryEntry({ client: opened.client, terminal });
          if (isStopped() || isEpochStale(epoch)) throw new RecoveryStopped();
          // The same five fields claimRecoveryDevice binds, so every later gate
          // (acceptedRecoveryFor, the Kaeru before/after comparison, runInstall's
          // resumedRecovery short-circuit) treats this exactly like a polled
          // recovery session.
          state.adb = opened.client;
          state.recoverySession = opened;
          state.recoveryAcceptedEpoch = epoch;
          state.kaeruHeader = probe.header;
          state.recoverySerial = probe.serial;
          state.identity = recoveryEntryIdentity(probe);
          opened.validated = probe;
          return opened;
        } catch (error) {
          // Never leave a half-verified interface open, and never leave a partial
          // identity behind: a refusal must be exactly as clean as before the click.
          await closeRecoverySession(opened);
          state.identity = null;
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof RecoveryDeviceBusy) {
      terminal.warn("another part of this page already has this USB device open; wait a few seconds and press the button again");
      refreshControls();
      return null;
    }
    throw error;
  } finally {
    state.recoveryGrantInFlight = false;
  }
  const identity = state.identity;
  // The target is the board the device reported, never the menu choice. When
  // the selected build is for another board, say so now: the install gate
  // already refuses it, and the operator should not find out at Run.
  renderDevicePanel(identity, assessIdentity(identity, terminal,
    { selectedBoard: state.target?.board ?? state.bundleBoard ?? null }));
  setStatus(dom.statusDevice, `${identity.product} · unlocked · found in recovery · ${identity.serialMasked}`, "ok");
  setStatus(dom.statusPayload, "not needed — unlock skipped (device was already unlocked)", "ok");
  terminal.ok(`${identity.profile.marketing} found in recovery (TWRP ${session.validated.twrpVersion}) with an intact Kaeru expdb header`);
  terminal.line(`recovery entry identity: board=${identity.profile.board} serial=${identity.serialMasked} (masked); no fastboot identity was available on this page`);
  if (state.downloadedBundle && !state.fetchingBundle) await fetchBundleAutomatically({ reuse: true });
  refreshControls();
  return identity;
}

/**
 * The recovery-side equivalent of `readFastbootIdentity`: reads the properties a
 * TWRP environment can answer, and refuses unless every one of them qualifies.
 *
 * The bar is deliberately high. A serial alone does not identify a device, a
 * recognised board alone does not prove this is the board the operator chose, and
 * an intact Kaeru expdb header is the one thing that proves the LK unlock this
 * page would otherwise have performed has already happened. All four must hold,
 * plus a running TWRP, before any identity exists.
 */
export async function probeRecoveryEntry({ client, terminal } = {}) {
  const probe = await client.shell("getprop ro.twrp.version; getprop ro.product.device; getprop ro.serialno");
  const [twrpVersion = "", device = "", serial = ""] = String(probe?.stdout ?? "")
    .split(/\r?\n/).map((line) => line.trim());
  terminal?.line(`recovery probe: twrp=${twrpVersion || "(none)"} device=${device || "(none)"} serial=${maskSerial(serial)}`);
  // The TWRP marker: the command-line installer's charset bound, and a version
  // number. An installed LibreEcho answers ADB on its own 18d1:d001 and has no
  // getprop at all, so this is what tells the two apart. When the device then
  // shows LibreEcho's own markers it is reported as exactly that (issue #28).
  if (!/^\d/.test(twrpVersion) || !TWRP_MARKER.test(twrpVersion)) {
    const running = await probeInstalledLibreEcho(client);
    if (running) throw new InstalledLibreEchoFound(running);
    throw new StageError("recovery", "ADB answered but TWRP is not running on the device you chose. "
      + "If the Echo shows the black fastboot screen, use “Query device” instead; if it is already running LibreEcho, it is installed and needs nothing from this step");
  }
  if (!serial) {
    throw new StageError("recovery", "the chosen device reports no serial; refusing to identify it from recovery alone");
  }
  const profile = recoveryProfileForBoard(device);
  if (!profile) {
    throw new StageError("recovery",
      `recovery board ${device || "(empty)"} is not a LibreEcho target (recovery is built for only ${recoveryProductNames()}); refusing to continue`);
  }
  // Both reads are required. readKaeruHeader pins expdb's geometry and returns
  // the 16-byte header every later write compares against; verifyKaeruChain is
  // the command-line installer's full LK -> Kaeru chain check, which is what
  // proves the unlock happened on an Echo this page never unlocked.
  const header = await readKaeruHeader(client);
  try {
    await verifyKaeruChain(client);
  } catch (error) {
    throw new StageError("recovery", `${error.message}. Nothing was written. Do not run the unlock again from this page; `
      + "report this with the log so the device's state can be checked first");
  }
  terminal?.ok(`recovery identity checks passed: TWRP ${twrpVersion}, board ${device}, expdb LK → Kaeru chain intact`);
  return { twrpVersion, device, serial, profile, header };
}

/** `ro.twrp.version` as the command-line installer bounds it. */
const TWRP_MARKER = /^[A-Za-z0-9._+-]{1,64}$/;

/**
 * The profile a recovery environment's `ro.product.device` names. Biscuit's
 * kernel answers with the platform codename (`omni_biscuit`) as well as with the
 * board name. Only the exact names in RECOVERY_DEVICE_NAMES are accepted.
 */
function recoveryProfileForBoard(observed) {
  const name = String(observed ?? "").trim().toLowerCase();
  for (const [board, names] of Object.entries(RECOVERY_DEVICE_NAMES)) {
    if (names.includes(name)) return profileForBoard(board);
  }
  return null;
}

/**
 * The exact `ro.product.device` values a LibreEcho TWRP reports. The first of
 * each is the command-line installer's `ADB_DEVICE_PROP`; the others are the
 * board name itself and Biscuit's omni codename. An exact list, never a substring.
 */
const RECOVERY_DEVICE_NAMES = Object.freeze({
  radar_puffin: Object.freeze(["radar", "radar_puffin"]),
  biscuit: Object.freeze(["biscuit", "omni_biscuit"]),
});

/**
 * The identity a recovery entry earns, in the shape every existing gate reads.
 *
 * `unlockStatus: "true"` is a conclusion, not a guess: an intact Kaeru LK header
 * in expdb is written by the unlock this page would otherwise submit, so reaching
 * TWRP with it intact means the unlock is already applied. It is also the reason
 * the unlock is never offered from here — `amonetRequirement` returns skip for
 * `source: "recovery"`, so flash:brick has no path to a device that entered
 * through this button.
 */
function recoveryEntryIdentity(probe) {
  return {
    product: probe.profile.product,
    unlockStatus: "true",
    lkBuild: "",
    plBuild: "",
    maxDownload: "",
    serialRaw: probe.serial,
    serialMasked: maskSerial(probe.serial),
    profile: probe.profile,
    twrpVersion: probe.twrpVersion,
    recoveryBoard: probe.device,
    source: "recovery",
  };
}

/**
 * What a granted USBDevice's USB descriptor serial says about it being the
 * selected device. It only orders the candidates: matching first, then blank,
 * then a different serial. It never excludes one. The acceptance gate is the
 * ADB-reported `ro.serialno` in `validateRecoverySession`.
 *
 * The descriptor serial cannot be the gate because TWRP does not always present
 * the bootloader's serial. On one unit the descriptor serial matched the
 * fastboot `getvar serialno`; on a new Echo the page skipped its own TWRP device
 * for the whole wait because they differed. Matching is trimmed and
 * case-insensitive; a blank or absent serial is "unknown".
 */
function deviceSerialVerdict(device, expectedSerial) {
  const declared = String(device?.serialNumber ?? "").trim();
  if (declared === "") return "unknown";
  const expected = String(expectedSerial ?? "").trim();
  if (expected === "") return "unknown";
  return declared.toUpperCase() === expected.toUpperCase() ? "match" : "mismatch";
}

const SERIAL_ORDER = { match: 0, unknown: 1, mismatch: 2 };

/**
 * How often one wait re-probes a granted device whose descriptor serial differs
 * and whose ADB serial is not known yet (TWRP's adbd may still be starting).
 * Once ADB has reported its serial the device is not opened again in that wait.
 */
const MISMATCH_RETRY_MS = 8000;

/**
 * Per-wait bookkeeping for granted devices whose descriptor serial differs from
 * the fastboot serial. Each is logged once, probed only in a round where no
 * matching or blank candidate is present, at most every MISMATCH_RETRY_MS, and
 * never again once ADB has identified it as a different serial.
 */
function createMismatchTracker({ now = () => Date.now(), retryMs = MISMATCH_RETRY_MS } = {}) {
  const seen = new Map();
  const entry = (device) => {
    const key = claimKey(device);
    if (!seen.has(key)) seen.set(key, { lastProbe: -Infinity, identified: false, logged: false });
    return seen.get(key);
  };
  return {
    shouldProbe(device, roundHasPreferred) {
      const item = entry(device);
      if (!item.logged) {
        item.logged = true;
        terminal.line(`a granted Echo in recovery (${device.vendorId}:${device.productId}) reports USB serial `
          + `${maskSerial(device.serialNumber)}, not the fastboot serial; its ADB serial decides whether it is yours`);
      }
      if (item.identified || roundHasPreferred) return false;
      if (now() - item.lastProbe < retryMs) return false;
      item.lastProbe = now();
      return true;
    },
    identified(device) { entry(device).identified = true; },
  };
}

/**
 * True when the browser refused to open the USB interface because another
 * program (or another tab) already has it. Chrome reports this as
 * "Unable to claim interface"; other USB errors (a transfer error, a device
 * that went away) are not this and keep their own message.
 */
export function isUsbInterfaceBusy(error) {
  const text = `${error?.name ?? ""} ${error?.message ?? ""}`;
  return /claim ?interface/i.test(text);
}

/** The operator-facing fix for `isUsbInterfaceBusy`. Never names a serial. */
export const USB_BUSY_HINT = "Another program on this computer is using your Echo's USB connection. "
  + "Close adb (run `adb kill-server`), Android Studio, scrcpy and any other tab with this installer, "
  + "then press the button again. If it still fails, reload this page and press “My Echo is already in recovery” — "
  + "the unlock is never sent again from there.";

/**
 * What to tell the operator when their own Echo answers as LibreEcho during a
 * recovery wait. Before this run sent any install phase, LibreEcho running means
 * it is already installed: Stop hands over to setup. After a phase (the reboot
 * that follows prepare), the install is part-way and must continue from TWRP.
 */
function libreEchoDuringWaitText() {
  const manual = `put it into recovery by hand: ${MANUAL_RECOVERY_STEPS}. This page keeps waiting and continues by itself when TWRP appears`;
  return state.installPhaseStarted
    ? `The install is part-way through and must continue from TWRP, so ${manual}. If the countdown runs out first, `
      + "press Install again: the page reads the Echo's own install state and resumes from it, without repeating anything whose outcome is unknown."
    : "LibreEcho is already installed on it. To finish setting it up, press Stop: the page then checks LibreEcho and shows how to open setup. "
      + `To install again instead, ${manual}.`;
}

/**
 * Records what a refused recovery candidate means for the operator: an Echo in
 * TWRP whose ADB serial is not the fastboot serial (shown in the wait UI with
 * the way forward), or a USB interface held by another program. Each kind is
 * logged once per wait so the log stays readable.
 */
function noteRecoveryRefusal(error, logged) {
  if (error instanceof InstalledLibreEchoFound) {
    if (error.sameSerial) {
      if (!state.recoveryLibreEcho?.sameSerial) {
        state.recoveryLibreEcho = { sameSerial: true, target: error.target };
        renderRecoveryCallout();
        refreshControls();
      }
      if (!logged.has("libreecho:same")) {
        logged.add("libreecho:same");
        terminal.warn(`your Echo answered as LibreEcho (target ${error.target}), not TWRP. ${libreEchoDuringWaitText()}`);
      }
    } else if (!logged.has(`libreecho:${error.serial}`)) {
      logged.add(`libreecho:${error.serial}`);
      terminal.warn(`an Echo running LibreEcho (serial ${maskSerial(error.serial)}) is connected; it is not the Echo `
        + "this page identified, so it is not used");
    }
    return true;
  }
  if (error instanceof RecoverySerialMismatch) {
    const masked = maskSerial(error.observedSerial);
    if (state.recoveryOtherSerial !== masked) {
      state.recoveryOtherSerial = masked;
      renderRecoveryCallout();
      refreshControls();
    }
    if (!logged.has(`serial:${masked}`)) {
      logged.add(`serial:${masked}`);
      terminal.warn(`an Echo in recovery reports serial ${masked}, not ${state.identity?.serialMasked ?? "the fastboot serial"}, `
        + "so it is not used automatically. If it is the Echo you just unlocked, press Stop, then "
        + "“My Echo is already in recovery”; the unlock is not sent again.");
    }
    return true;
  }
  if (isUsbInterfaceBusy(error)) {
    if (!logged.has("busy")) {
      logged.add("busy");
      terminal.warn(USB_BUSY_HINT);
    }
    return true;
  }
  return false;
}

/**
 * Tries every already-granted device without ever opening a chooser.
 *
 * Candidates are tried in descriptor-serial order (matching, blank, different).
 * A different-serial candidate goes through `mismatch.shouldProbe`, which only
 * lets it be opened in a round with no better candidate and never after ADB has
 * identified it, so an unrelated granted device is not reopened every round.
 */
async function pollGrantedRecovery({ expectedSerial, expectedBoard, identity, epoch,
  grantedDevices, open, openSession, signal, mismatch = null, refusals = new Set() }) {
  // While the operator's permission chooser is open, the page owns the device
  // search. Polling in parallel is what produced two interleaved CNXN handshakes
  // on one interface; skip the whole round and let the grant resolve.
  if (state.recoveryGrantInFlight) {
    terminal.line("recovery poll paused while the USB permission chooser is open");
    return null;
  }
  let devices;
  try {
    devices = await grantedDevices();
  } catch (error) {
    terminal.line(`recovery poll unavailable: ${error.message}`);
    return null;
  }
  if (!Array.isArray(devices) || devices.length === 0) return null;
  const ordered = devices
    .map((device) => ({ device, verdict: deviceSerialVerdict(device, expectedSerial) }))
    .sort((a, b) => SERIAL_ORDER[a.verdict] - SERIAL_ORDER[b.verdict]);
  const roundHasPreferred = ordered.some(({ verdict }) => verdict !== "mismatch");
  for (const { device, verdict } of ordered) {
    if (signal?.aborted || isStopped() || isEpochStale(epoch)) throw new RecoveryStopped();
    if (verdict === "mismatch" && !(mismatch?.shouldProbe(device, roundHasPreferred) ?? true)) continue;
    try {
      return await claimRecoveryDevice(device, { expectedSerial, expectedBoard, identity, epoch, open, openSession, signal });
    } catch (error) {
      if (error instanceof RecoveryStopped) throw error;
      // Another owner has this device right now (a grant click, or a newer wait).
      // Skip it this round; the next poll retries cleanly once the owner is done.
      if (error instanceof RecoveryDeviceBusy) {
        terminal.line(`skipping a recovery candidate another owner is already opening (${device.vendorId}:${device.productId})`);
        continue;
      }
      // ADB has answered with a serial: this device is settled for the wait.
      if (error instanceof RecoverySerialMismatch) mismatch?.identified(device);
      if (error instanceof InstalledLibreEchoFound && !error.sameSerial) mismatch?.identified(device);
      if (!noteRecoveryRefusal(error, refusals)) terminal.line(`ignoring a granted recovery candidate: ${error.message}`);
    }
  }
  return null;
}

/**
 * Waits for the selected TWRP device. It polls already-granted devices in the
 * background (no prompt) and exposes a dedicated permission action while
 * waiting, so a first-time grant the operator makes by hand is accepted and the
 * run continues automatically. Cancellation is prompt even while a claim is
 * mid-open or mid-validation: the wait settles immediately and the in-flight
 * claim disposes its late session instead of binding it.
 */
export async function awaitRecovery({ timeoutMs = RECOVERY_TIMEOUT_MS, intervalMs = RECOVERY_POLL_INTERVAL_MS,
  grantedDevices = grantedAdbDevices, open = openAdb, openSession = null } = {}) {
  const identity = state.identity;
  if (!identity?.serialRaw) throw new StageError("recovery", "select and identify the fastboot device first");
  if (!identity.profile?.board) throw new StageError("recovery", "the selected device has no declared board; recovery cannot be verified");
  const expectedSerial = identity.serialRaw;
  const expectedBoard = identity.profile.board;
  const epoch = nextRecoveryEpoch(); // a new wait replaces and invalidates any older one
  const controller = new AbortController();
  state.recoveryAbort = controller;
  const deadline = Date.now() + timeoutMs;
  enterRecoveryWaitingUI(deadline);
  // Bound the whole wait, including an unresolved USB open or identity probe.
  // Checking the deadline only between polls leaves a hung probe unbounded.
  let timedOut = false;
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(0, timeoutMs));
  // A one-second repaint keeps the visible countdown honest without coupling it
  // to the poll interval.
  const countdownTimer = setInterval(() => paintRecoveryCountdown(deadline), 1000);
  let accepted = false;
  // Different-descriptor-serial candidates and refusals already reported, both
  // scoped to this wait so a new wait starts clean.
  const mismatch = createMismatchTracker();
  const refusals = new Set();
  try {
    for (;;) {
      if (isStopped() || controller.signal.aborted || isEpochStale(epoch)) throw new RecoveryStopped();
      if (acceptedRecoveryFor(expectedSerial)) {
        terminal.ok("recovery session is ready on the selected serial");
        accepted = true;
        return { client: state.adb, header: state.kaeruHeader };
      }
      let claimed = null;
      try {
        const devices = await grantedDevices();
        // One page-wide USB owner, per round. The claim is taken around the
        // open+validate only and released every round, and it may coexist with a
        // grant: the grant button is the operator's way INTO this wait, and the
        // per-device claim registry below already refuses a grant whose device the
        // poll is opening. Holding the slot for the whole countdown would make
        // the only recovery from a stuck poll unavailable. A round refuses
        // outright (no queue, no second open) when a fastboot query or a
        // recovery entry currently owns the device; the next round retries
        // cleanly once that owner is done.
        const releaseOperation = beginDeviceOperation("poll", { shareWith: ["grant"] });
        if (!releaseOperation) {
          await recoverySleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())), controller.signal);
          continue;
        }
        try {
          claimed = await abortable(pollGrantedRecovery({ expectedSerial, expectedBoard, identity, epoch,
            grantedDevices: async () => devices, open, openSession, signal: controller.signal,
            mismatch, refusals }), controller.signal);
        } finally {
          releaseOperation();
        }
      } catch (error) {
        if (error instanceof RecoveryStopped) throw error;
        terminal.line(`recovery poll failed: ${error.message}`);
      }
      if (claimed) { accepted = true; return { client: claimed.client, header: state.kaeruHeader }; }
      if (Date.now() >= deadline) throw recoveryTimeoutError();
      await recoverySleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())), controller.signal);
    }
  } catch (error) {
    if (timedOut) throw recoveryTimeoutError();
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    clearInterval(countdownTimer);
    // Only the owner of the current generation may clear the shared wait state.
    if (state.recoveryAbort === controller) {
      state.recoveryAbort = null;
      leaveRecoveryWaitingUI();
      // A stop/timeout while still the owner invalidates every captured
      // generation; a superseded wait leaves the newer generation untouched.
      if (!accepted && state.recoveryEpoch === epoch) {
        if (state.recoveryAcceptedEpoch === epoch) invalidateRecovery({ close: true });
        else nextRecoveryEpoch();
      }
    }
    refreshControls();
  }
}

/**
 * The recovery-wait timeout. When the identified Echo answered as LibreEcho
 * during the wait, TWRP is not coming back by itself: say how to enter it by
 * hand and that Install resumes from the Echo's own state.
 */
function recoveryTimeoutError() {
  if (!state.recoveryLibreEcho?.sameSerial) {
    return new StageError("recovery", "timed out waiting for TWRP on the selected serial");
  }
  return new StageError("recovery", "timed out waiting for TWRP: your Echo started LibreEcho instead. "
    + `Put it into recovery by hand: ${MANUAL_RECOVERY_STEPS}. Then press Install again: the page reads the Echo's own `
    + "install state and resumes from it, without repeating anything whose outcome is unknown");
}

export async function grantRecovery(options = {}) {
  // Freeze the run identity, the generation and the abort token BEFORE any
  // await: the permission chooser must be the first device action so the click's
  // user activation stays valid, and a stop that lands while the chooser is open
  // must still invalidate its late result.
  const identity = state.identity;
  if (!identity?.serialRaw) throw new StageError("recovery", "select and identify the fastboot device first");
  if (!identity.profile?.board) throw new StageError("recovery", "the selected device has no declared board; recovery cannot be verified");
  if (state.running && !state.recoveryWaiting) {
    throw new StageError("recovery", "recovery permission can only be granted while the install is waiting for TWRP");
  }
  // The page-wide slot, so a grant click can never race a fastboot query, a
  // recovery entry or a second grant. Claimed after the gates above (which must
  // still throw their own StageErrors) and before the chooser is opened.
  // `shareWith: ["grant", "poll"]` — the grant button IS the operator's way into
  // a poll's wait, and the per-device claim registry refuses the actual open when
  // the poll already holds the device. Everything else refuses immediately.
  const releaseOperation = beginDeviceOperation("grant", { shareWith: ["grant", "poll"] });
  if (!releaseOperation) return null;
  try {
    return await runRecoveryGrant(options);
  } finally {
    releaseOperation();
  }
}

/** The body of `grantRecovery`, with the page-wide USB slot already claimed. */
async function runRecoveryGrant({ request = null, open = openAdb,
  openSession = null, signal = null } = {}) {
  const identity = state.identity;
  const expectedSerial = identity.serialRaw;
  const expectedBoard = identity.profile.board;
  const epoch = state.recoveryEpoch;
  const capturedSignal = signal ?? state.recoveryAbort?.signal ?? null;
  if (state.recoveryGrantInFlight) {
    terminal.warn("a browser USB permission chooser is already open; finish that one first");
    return null;
  }
  state.recoveryGrantInFlight = true;
  // The chooser lists the TWRP VID:PID only. It is not narrowed by serial: TWRP's
  // USB serial does not always equal the fastboot serial, and a serial-narrowed
  // list then shows nothing at all. The ADB-reported serial checked below is
  // what decides whether the chosen device is accepted.
  // requestDevice must be the first device action, so the browser's user
  // activation from the button click is still valid: no await precedes it.
  const choose = request ?? ((options) => requestRecoveryDevice(options));
  let pending;
  try {
    pending = choose({ serial: expectedSerial });
  } catch (error) {
    state.recoveryGrantInFlight = false;
    throw new StageError("recovery", `could not open the browser device chooser: ${error.message}`);
  }
  let device;
  try {
    device = await pending;
  } catch (error) {
    if (isChooserCancel(error)) {
      state.recoveryGrantInFlight = false;
      terminal.warn("no USB device was chosen; still waiting for TWRP — you can try again");
      refreshControls();
      return null;
    }
    state.recoveryGrantInFlight = false;
    throw new StageError("recovery", `the browser device chooser failed: ${error.message}`);
  }
  try {
    device = await claimRecoveryDevice(device, { expectedSerial, expectedBoard, identity, epoch,
      open, openSession, signal: capturedSignal });
    terminal.ok("USB access granted to the selected TWRP device; Kaeru header intact");
    return device;
  } catch (error) {
    if (error instanceof RecoveryStopped) return null;
    // A poll already owns this device: it will bind the same interface, so the
    // grant simply steps aside rather than opening a second one.
    if (error instanceof RecoveryDeviceBusy) {
      // The wait is not stuck and no second connection was opened, so say both
      // plainly: the operator's click did nothing harmful, the existing attempt
      // is still running, and a second click is the right recovery if the wait
      // times out — rather than leaving them believing an install is progressing
      // when the owning poll can still fail its own validation seconds later.
      terminal.warn("Your Echo is already being connected — wait a few seconds. If nothing happens before the countdown ends, press the button again.");
      refreshControls();
      return null;
    }
    // A serial mismatch or a busy interface gets its own explanation; anything
    // else is reported as it is.
    if (!noteRecoveryRefusal(error, new Set())) terminal.warn(`the chosen device was not accepted: ${error.message}`);
    refreshControls();
    return null;
  } finally {
    state.recoveryGrantInFlight = false;
    wakeRecoveryWaiter();
  }
}

function findRecovery() {
  // With no fastboot identity there is no serial to look for, so this button
  // used to fail with "select and identify the fastboot device first" while the
  // fastboot query pointed back at recovery (issue #322). Read the identity from
  // recovery instead. No await precedes it, so the click still opens Chrome's list.
  if (!state.identity) {
    terminal.info("no device is identified on this page yet; reading your Echo's identity from recovery instead");
    return startFromRecovery();
  }
  return findIdentifiedRecovery();
}

async function findIdentifiedRecovery() {
  currentStage("recovery");
  const session = await awaitRecovery({ timeoutMs: 30000 });
  terminal.ok("the selected TWRP device has an intact Kaeru expdb header");
  const receipt = await session.client.shell("cat /cache/libreecho-install-receipt 2>/dev/null || true");
  if (String(receipt.stdout ?? "").trim()) {
    terminal.info("an existing install receipt is present on the device:");
    for (const line of String(receipt.stdout).trim().split(/\r?\n/)) terminal.line(line);
  }
  return session;
}

// --- unlock payload --------------------------------------------------------

// This decides only whether an UNLOCK payload is needed, not whether the
// recovery/boot chain is compatible. Unlocked fastboot still has to pass the
// same-serial, target and Kaeru recovery gates; it never earns install readiness.
function amonetRequirement() {
  const identity = state.identity;
  if (!identity) return { mode: "pending", message: "Query the device to determine whether an Amonet unlock ZIP is needed." };
  const assessment = assessIdentity(identity, { ok() {}, warn() {} },
    { selectedBoard: state.target?.board ?? state.bundleBoard ?? null });
  if (assessment.findings.length) return { mode: "blocked", message: `Install blocked: ${assessment.findings[0]}. No unlock archive can resolve this automatically.` };
  // Lidar has no Amonet stage at all. The identity gate already proved its
  // Kaeru build; there is no archive to offer and no boot-chain write to make.
  if (requiresConvertedFastboot(identity.profile)) {
    return { mode: "skip", message: `${identity.profile.marketing} is already Kaeru fastboot. It has no Amonet stage, so no unlock payload is needed or sent.` };
  }
  if (acceptedRecoveryFor(identity.serialRaw)) return { mode: "skip", message: "Same-device TWRP and Kaeru header verified — no Amonet unlock ZIP needed." };
  // A recovery-entered device is unlocked by construction: it was only accepted
  // because an intact Kaeru LK header is already in expdb. Offering an unlock ZIP
  // here would be the one path that could re-send flash:brick to a device this
  // page never put into recovery, so it is a hard skip, not a preference.
  if (identity.source === "recovery") return { mode: "skip", message: "Your Echo was found already in recovery, so it is already unlocked — no Amonet unlock ZIP is needed and none will be sent." };
  if (assessment.unlocked) return { mode: "skip", message: "Already unlocked — no Amonet unlock ZIP needed. Same-device TWRP and the Kaeru boot chain must still be verified before installation." };
  const selection = payloadForProfile(identity.profile, identity.lkBuild, { allowUnpinned: state.allowUnpinnedLk });
  if (!selection) {
    if (!isBuildDescription(identity.lkBuild)) {
      return { mode: "blocked", message: `Install blocked: the LK build description “${identity.lkBuild}” is not a recognisable build, so no unlock payload can be chosen for it.` };
    }
    return { mode: "blocked", code: "lk-unpinned",
      message: `Install blocked: LK build ${identity.lkBuild} is not pinned to a tested unlock payload. `
        + "Tick “Allow untested LK build” in step 4 to send the archive default instead — that combination is untested." };
  }
  if (selection.matched === "fallback") {
    return { mode: "required", code: "lk-unpinned",
      message: `Locked device — LK build ${identity.lkBuild} is not pinned; the archive default ${selection.payload} will be used because you allowed an untested LK build.` };
  }
  return { mode: "required", message: "Locked device — the matching pinned Amonet ZIP is required for the unlock phase." };
}

function refreshAmonetControls() {
  const requirement = amonetRequirement();
  const enabled = requirement.mode === "required" && !state.running;
  // The panel also opens for the unpinned-LK case, because the opt-in lives
  // inside it: a hidden panel would hide the only control that can unblock it.
  const unpinnedOffer = requirement.code === "lk-unpinned";
  if (dom.amonetPanel) dom.amonetPanel.hidden = requirement.mode !== "required" && !unpinnedOffer;
  if (dom.allowUnpinnedWrap) dom.allowUnpinnedWrap.hidden = !unpinnedOffer;
  if (dom.allowUnpinnedInput) {
    dom.allowUnpinnedInput.checked = state.allowUnpinnedLk === true;
    dom.allowUnpinnedInput.disabled = state.running;
  }
  // A tick can only ever apply to the device whose LK build produced it. When
  // the offer disappears (device changed, build became pinned, device unlocked)
  // the permission goes with it rather than silently following the operator.
  if (!unpinnedOffer && state.allowUnpinnedLk) state.allowUnpinnedLk = false;
  if (dom.amonetRoute) dom.amonetRoute.textContent = requirement.message;
  dom.payloadInput.disabled = !enabled;
  dom.archiveInput.disabled = !enabled;
  dom.buttons.selectArchive.disabled = !enabled;
  dom.buttons.fetchArchive.disabled = !enabled || !config.amonetMirrorBase;
  if (requirement.mode !== "required") {
    setStatus(dom.statusPayload, requirement.mode === "skip" ? "not needed — unlock skipped"
      : requirement.mode === "blocked" ? "blocked — device identity unverified" : "query the device first",
    requirement.mode === "skip" ? "ok" : requirement.mode === "blocked" ? "bad" : "pending");
  }
}

function assertAmonetRequired() {
  const requirement = amonetRequirement();
  if (requirement.mode !== "required") throw new StageError("unlock", requirement.mode === "skip"
    ? "Amonet unlock payload not required: already unlocked or verified in recovery"
    : requirement.message);
}

/**
 * Every unmet prerequisite for the Install button, as plain bullets.
 *
 * The Install button used to sit at the bottom of the page and stay greyed out
 * with no explanation (issue 7), so the operator could not tell a missing
 * prerequisite from a broken page. This reuses the SAME fail-closed gates as
 * installReadinessReason — it never softens one, it only enumerates them, so
 * every item here is something the gate itself is actually enforcing.
 */
export function unmetPrerequisites() {
  const unmet = [];
  if (!state.board) unmet.push("Choose which device you are installing.");
  if (!state.release) unmet.push("Choose a published build for that device.");
  if (!state.identity) unmet.push("Query the device in fastboot (step 3) so its identity can be read from the device itself — or, if it is already in TWRP, use “My Echo is already in recovery” there.");
  else {
    const assessment = assessIdentity(state.identity, undefined,
      { selectedBoard: state.target?.board ?? state.bundleBoard ?? null });
    if (assessment.findings.length) {
      for (const finding of assessment.findings) unmet.push(`Device check: ${finding}`);
    }
  }
  const detectedProfile = state.identity?.profile ?? null;
  if (!state.bundleReady) unmet.push("Download and verify the published build for this device.");
  const board = detectedProfile?.board ?? null;
  if (board && state.release && (state.target?.board ?? state.bundleBoard) !== board) {
    unmet.push(`Release board mismatch: the selected build is for ${state.target?.board ?? state.bundleBoard}, this device is ${board}.`);
  }
  const targetProfile = state.target ? profileForBoard(state.target.board) : null;
  if (targetProfile && !targetHardwareAccepted(targetProfile)) {
    unmet.push(`${hardwareAcceptanceError(targetProfile)}, so no device write is allowed.`);
  }
  if (state.bundleReady && !state.bundleHardwareAccepted) {
    unmet.push("This build is not marked hardware-accepted, so no device write is allowed.");
  }
  const postFastboot = isPostFastbootInstaller(detectedProfile ?? targetProfile);
  if (state.bundleReady && postFastboot && !state.fastbootBootImage) {
    unmet.push("The verified build has no boot image for the fastboot boot-slot install.");
  }
  if (state.bundleReady && !postFastboot && state.installProtocol !== DIRECT_PROTOCOL) {
    unmet.push("This release does not publish direct-userdata protocol v2 metadata, which the browser install requires.");
  }
  const amonet = amonetRequirement();
  if (amonet.mode === "required" && !state.payloadBytes) {
    unmet.push("Select the pinned Amonet unlock ZIP for this device's LK build (step 4).");
  }
  if (amonet.code === "lk-unpinned" && !state.allowUnpinnedLk) {
    unmet.push("This device's LK build is not pinned. Tick “Allow untested LK build” in step 4 to send the archive's default fastbrick payload — untested on this build, and no automatic retry.");
  }
  if (state.running) unmet.push("Wait for the current run to finish.");
  if (state.fetchingBundle) unmet.push("Wait for the download to finish.");
  return unmet;
}

/** Paints the unmet-prerequisite bullet list next to the Install button. */
function renderPrerequisites() {
  if (!dom.prereqList || !dom.prereqWrap) return;
  const unmet = installReadinessReason() === null && !state.running && !state.fetchingBundle ? [] : unmetPrerequisites();
  dom.prereqList.innerHTML = "";
  for (const item of unmet) {
    const node = document.createElement("li");
    node.textContent = item;
    dom.prereqList.appendChild(node);
  }
  dom.prereqWrap.dataset.empty = unmet.length === 0 ? "true" : "false";
}

/**
 * The single primary action the operator may press right now, or null when the
 * next step is not a button. Priority order mirrors what actually blocks a
 * run: a waiting-for-the-human recovery grant outranks everything, then a
 * missing build, a missing download, an unqueried device, the unlock payload,
 * and finally the install itself.
 */
function primaryAction() {
  if (!state.running) {
    const post = postInstallAction();
    if (post) return post;
  }
  if (state.running) {
    if (state.recoveryWaiting && state.recoveryLibreEcho?.sameSerial) {
      // Issue #28: the identified Echo answered as LibreEcho, not TWRP.
      return state.installPhaseStarted
        ? { step: "connect-device", label: "Waiting for TWRP", kind: "warn", suppressed: true,
          message: "Your Echo started LibreEcho instead of TWRP. The install is part-way through and continues from TWRP.",
          hint: `Put it into recovery by hand: ${MANUAL_RECOVERY_STEPS}. This page continues by itself when TWRP appears.`,
          secondary: "If the countdown runs out, press Install again: it resumes from the Echo's own install state." }
        : { step: "connect-device", label: "Stop and check LibreEcho", kind: "action", focus: true,
          message: "Your Echo is running LibreEcho, so LibreEcho is already installed on it.",
          hint: "To finish setting it up, press this: the page checks LibreEcho and shows how to open setup. "
            + `To install again instead, put it into recovery by hand: ${MANUAL_RECOVERY_STEPS}.`,
          secondary: "Checking only reads; nothing is reinstalled.", run: () => requestStop() };
    }
    if (state.recoveryWaiting) {
      if (state.recoveryAlreadyGranted) {
        // This origin already holds permission for the device and the poller is
        // binding it: no button at all, because there is nothing to press.
        return { step: "connect-device", label: "Connect to your Echo in recovery",
          message: "This page already has USB access to your Echo, so it is connecting now — there is nothing for you to press.",
          hint: "Still nothing after about 15 seconds? Press Stop, then press Connect to choose it in Chrome’s list.",
          secondary: "Recovery here is TWRP.", kind: "pending", suppressed: true };
      }
      if (state.recoveryOtherSerial) {
        return {
          step: "connect-device",
          label: "Stop waiting",
          message: `An Echo in recovery is connected, but it reports serial ${state.recoveryOtherSerial}, not ${state.identity?.serialMasked ?? "the one fastboot reported"}, so it is not used automatically.`,
          hint: "If it is the Echo you just unlocked, stop waiting, then press “My Echo is already in recovery”. The unlock is not sent again.",
          secondary: "If you have more than one Echo connected, unplug the others first.",
          kind: "action",
          run: () => requestStop(),
        };
      }
      return {
        step: "connect-device",
        label: "Connect to your Echo in recovery",
        message: "Your Echo is restarting. Press this once, then choose the USB device named “Echo” in Chrome’s list. The install continues by itself.",
        hint: "It can take about 15 seconds to appear while it restarts — the list updates by itself, so wait if it is not there yet.",
        secondary: "Chrome asks for permission once per USB device. Recovery here is TWRP.",
        kind: "action",
        focus: true,
        run: () => grantRecovery().catch((error) => terminal.error(`recovery USB permission failed: ${error.message}`)),
      };
    }
    return null;
  }
  if (recoveryEntrySwitchAvailable() && state.recoveryOtherSerial) {
    return { step: "connect-device", label: "My Echo is already in recovery",
      message: `The Echo in recovery reports serial ${state.recoveryOtherSerial}, not the one fastboot reported. If it is the Echo you just unlocked, press this and choose it in Chrome’s list.`,
      hint: "Its identity is read from recovery itself: TWRP, the board and the Kaeru header are checked, and the unlock is not sent again.",
      kind: "action", focus: true,
      run: () => switchToRecoveryEntry().catch((error) => terminal.error(`starting from recovery failed: ${error.message}`)) };
  }
  if (continueFromTwrpAvailable()) {
    return {
      step: "install",
      label: "Continue from TWRP",
      message: "The unlock payload was already submitted in this page session, so it will not be sent again. Continue from the recovery step to finish the install.",
      hint: "Press this if your Echo is sitting in recovery and you closed nothing.",
      kind: "action",
      run: () => runInstall({ dryRun: false }),
    };
  }
  if (!state.board) {
    // No device chosen yet: the next thing is a choice, not a button. Offering
    // "Download and verify" here would be a lie — the download is per-device.
    return { step: "device-build", label: "Choose your device", message: stageMessage("device-build"),
      hint: "Pick the device in step 1; the builds made for it appear straight away.",
      kind: "action", run: () => dom.deviceSelect?.focus?.() };
  }
  if (!state.release) {
    return { step: "device-build", label: "Choose a build", message: stageMessage("device-build"),
      hint: "The newest stable build for this device is selected by default.",
      kind: "action", run: () => dom.releaseSelect?.focus?.() };
  }
  if (!state.bundleReady && !state.fetchingBundle) {
    return { step: "download-verify", label: "Download and verify", message: stageMessage("download-verify"),
      hint: "Checks every file against the published checksums before anything is written.",
      kind: "action", run: () => fetchBundleAutomatically().catch((error) => terminal.error(error.message)) };
  }
  if (!state.identity) {
    // With no fastboot identity there is only one button that can possibly work:
    // a device sitting in TWRP cannot answer "Query device", which is exactly
    // the dead end a reloaded page hits. The recovery entry becomes the primary
    // action here; step 3 keeps the read-only fastboot query beside it, so the
    // normal path is still one click away.
    return { step: "connect-device", label: "My Echo is already in recovery",
      message: "Your Echo is already in recovery, so it cannot answer a fastboot query. Press this to read its identity from recovery itself.",
      hint: "Press this once, then choose the USB device named “Echo” in Chrome’s list. Nothing is unlocked again.",
      secondary: "TWRP and the Kaeru header are checked before anything is written.",
      kind: "action", focus: true,
      run: () => startFromRecovery().catch((error) => terminal.error(`starting from recovery failed: ${error.message}`)) };
  }
  if (installReadinessReason() === null) {
    return { step: "install", label: "Install", message: stageMessage("install"), kind: "action",
      run: () => runInstall({ dryRun: false }) };
  }
  return null;
}

/**
 * Republishes the sticky bar from whatever the current primary action is.
 */
function refreshStatusBar() {
  const action = primaryAction();
  if (!action) {
    const step = state.recoveryWaiting ? "connect-device"
      : state.running ? "install"
        : state.identity ? "install" : state.bundleReady ? "connect-device"
          : state.release ? "download-verify" : "device-build";
    setStatusBar({ step, message: stageMessage(step), kind: state.running ? "pending" : "pending" });
    return;
  }
  setStatusBar({ step: action.step, message: action.message, kind: action.kind ?? "pending",
    action: action.suppressed ? null : { label: action.label },
    hint: action.hint ?? "", secondary: action.secondary ?? "",
    // The recovery gesture needs a focused button: requestDevice requires a
    // fresh user activation, so the Run click's activation is long expired by
    // the time the device is in recovery.
    focusAction: action.focus === true });
}

export async function loadAmonetArchive({ file = null, url = null, acquire = null } = {}) {
  if (state.running) throw new StageError("unlock", "cannot change the Amonet archive during an active run");
  assertAmonetRequired();
  const identity = state.identity;
  const profile = identity?.profile;
  const archive = profile?.archive;
  const selection = payloadForProfile(profile, identity?.lkBuild, { allowUnpinned: state.allowUnpinnedLk });
  if (!archive || !selection?.sha256 || !Number.isSafeInteger(selection.size)) {
    throw new StageError("unlock", "query a supported device and exact LK build before selecting Amonet");
  }
  if (selection.matched === "fallback") {
    terminal.warn(`LK build ${identity.lkBuild} is not pinned: verifying the archive default ${selection.payload}, `
      + "which is untested on this build.");
  }
  if ((file && url) || (!file && !url)) throw new StageError("unlock", "select one pinned ZIP or one configured mirror URL");
  if (file && (file.name !== archive.name || file.size !== archive.size)) {
    throw new StageError("unlock", `wrong Amonet archive: expected ${archive.name} (${archive.size} bytes)`);
  }
  state.payloadBytes = null;
  state.payloadName = "";
  setStatus(dom.statusPayload, "verifying Amonet ZIP", "pending");
  const verify = acquire ?? (await import("./amonet.js")).acquireAmonetPayload;
  const result = await verify({ archiveBlob: file, url, archiveSha256: archive.sha256,
    archiveSize: archive.size, memberPath: `amonet/bin/${selection.payload}`, payloadSha256: selection.sha256,
    payloadSize: selection.size });
  if (state.identity !== identity || !(result.bytes instanceof Uint8Array) || result.bytes.length !== selection.size) {
    throw new StageError("unlock", "Amonet payload size or device identity changed during verification");
  }
  assertAmonetRequired();
  state.payloadBytes = result.bytes;
  state.payloadName = selection.payload;
  terminal.ok(`verified ${archive.name} and extracted pinned ${selection.payload} (${selection.size} bytes)`);
  setStatus(dom.statusPayload, `${selection.payload} — verified from pinned ZIP`, "ok");
  return result;
}

export async function fetchPinnedAmonetArchive() {
  assertAmonetRequired();
  const archive = state.identity?.profile?.archive;
  if (!archive) throw new StageError("unlock", "query the device before fetching its Amonet archive");
  if (!config.amonetMirrorBase) throw new StageError("unlock", "no approved CORS Amonet mirror is configured; select the pinned ZIP instead");
  return loadAmonetArchive({ url: amonetArchiveUrl(config.amonetMirrorBase, archive.name) });
}

export async function loadPayload(file) {
  if (state.running) throw new StageError("unlock", "cannot change the unlock payload during an active run");
  if (file) assertAmonetRequired();
  const identity = state.identity;
  state.payloadBytes = null;
  state.payloadName = "";
  if (!file) return;
  const selection = payloadForProfile(identity?.profile, identity?.lkBuild, { allowUnpinned: state.allowUnpinnedLk });
  if (!selection || file.name !== selection.payload || file.size !== selection.size) {
    setStatus(dom.statusPayload, "raw payload not pinned for this device", "bad");
    throw new StageError("unlock", "raw payload name or size does not match the pinned LK build");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { sha256Bytes } = await import("./sha256.js");
  const digest = await sha256Bytes(bytes);
  if (digest !== selection.sha256) {
    setStatus(dom.statusPayload, "raw payload digest mismatch", "bad");
    throw new StageError("unlock", "raw payload digest mismatch against pinned image");
  }
  if (state.identity !== identity) throw new StageError("unlock", "device identity changed during payload verification");
  assertAmonetRequired();
  state.payloadBytes = bytes;
  state.payloadName = file.name;
  terminal.ok(`verified pinned raw fastbrick image ${file.name} (${bytes.length} bytes)`);
  setStatus(dom.statusPayload, `${file.name} — verified sha256 ${digest.slice(0, 12)}…`, "ok");
}

// --- run -------------------------------------------------------------------

// Image-safety policy belongs to the publisher. The browser verifies the exact
// published bytes and target rather than requiring a second, unset safety flag.
// Protocol, hardware-acceptance and same-device recovery checks remain separate.
function installReadinessReason() {
  if (!state.identity) return "query the device in fastboot first";
  const assessment = assessIdentity(state.identity, undefined,
    { selectedBoard: state.target?.board ?? state.bundleBoard ?? null });
  if (assessment.findings.length) return assessment.findings[0];
  const pinRefusal = kaeruVersionRefusal(state.identity.profile, state.identity.kaeruVersion);
  if (pinRefusal) return pinRefusal;
  if (!state.release || !state.bundleReady) return "download and verify the complete published build first";
  const board = state.identity.profile.board;
  if ((state.target?.board ?? state.bundleBoard) !== board || state.bundleBoard !== board) {
    return "release board mismatch: choose the published build for this device";
  }
  // Selection already drops unaccepted boards, so this can only fire if state
  // was assembled outside the normal flow; it still refuses to install.
  const targetProfile = state.target ? profileForBoard(state.target.board) : null;
  if (targetProfile && !targetHardwareAccepted(targetProfile)) return hardwareAcceptanceError(targetProfile);
  if (!state.bundleHardwareAccepted) return "this build is not marked hardware-accepted";
  if (isPostFastbootInstaller(state.identity.profile)) {
    if (!state.fastbootBootImage) return "the verified build has no boot image for the fastboot boot-slot install";
    return null;
  }
  if (state.installProtocol !== DIRECT_PROTOCOL) return "this release does not publish direct-userdata protocol v2 metadata";
  return null;
}

/** The controls that open a USB connection; see refreshControls. */
function refreshUsbButtons() {
  const running = state.running;
  const busy = running || state.fetchingBundle;
  const operationBusy = deviceOperationBusy();
  dom.buttons.connect.disabled = running || operationBusy;
  dom.buttons.connectAny.disabled = running || operationBusy;
  dom.buttons.grantRecovery.disabled = (busy && !state.recoveryWaiting) || operationBusy;
  // The recovery entry answers "no fastboot identity exists". It can never race
  // a fastboot query or an in-progress run.
  // After the unlock was sent (or a different-serial Echo was seen in TWRP) it
  // may also replace the fastboot identity; see recoveryEntrySwitchAvailable.
  dom.buttons.recoveryEntry.disabled = (state.identity === null ? running : busy) || operationBusy
    || (state.identity !== null && !recoveryEntrySwitchAvailable());
}

/**
 * Re-evaluates every control's enabled/hidden state from `state`.
 *
 * Exported because the availability of "Continue from TWRP" is a function of
 * page state that changes outside any click handler — most importantly after a
 * run's `finally` invalidates the recovery session, which is precisely when the
 * operator needs to be offered the resume. Keeping this callable lets that
 * transition be observed rather than assumed.
 */
export function refreshControls() {
  const running = state.running;
  const busy = running || state.fetchingBundle;
  const blocked = installReadinessReason();
  dom.buttons.run.disabled = busy || blocked !== null;
  const readiness = document.getElementById("install-readiness");
  const postFastboot = isPostFastbootInstaller(profileForBoard(state.target?.board ?? state.bundleBoard));
  if (readiness) readiness.textContent = running ? "Install in progress." : state.fetchingBundle
    ? "Downloading and verifying the selected build." : blocked ? `Install blocked: ${blocked}.`
      : postFastboot ? "Published build verified for this device. Boot slots are flashed over fastboot; no recovery or userdata write."
        : "Published build verified for this device. Recovery is checked before any install write.";
  renderPrerequisites();
  if (state.identity) renderDevicePanel(state.identity, assessIdentity(state.identity, undefined,
    { selectedBoard: state.target?.board ?? state.bundleBoard ?? null }));
  if (dom.buttons.download) dom.buttons.download.disabled = busy || !state.release || !state.board;
  dom.buttons.dryRun.disabled = running;
  dom.buttons.verifyBundle.disabled = running;
  dom.bundleInput.disabled = running;
  dom.bundleFolderInput.disabled = running;
  refreshAmonetControls();
  dom.releaseSelect.disabled = running;
  if (dom.deviceSelect) dom.deviceSelect.disabled = running;
  // The alternative device query stays closed during a run; the only recovery
  // action that opens is the dedicated permission grant, and only while the run
  // is actually waiting for TWRP.
  // While any device operation is in flight, every control that would open a USB
  // connection is disabled: the page owns one interface at a time, and a live
  // button here is the affordance that produced the interleaved-handshake failure.
  refreshUsbButtons();
  // R4: with no identity there are exactly TWO possible states of the Echo —
  // fastboot or recovery — and the operator could not tell which button to press.
  // Two labelled choices say it plainly, and they retire once a device is
  // identified because by then the question is answered. The USB permission
  // grant is the exception: it only exists DURING the wait for TWRP, so it stays
  // hidden the rest of the time rather than sitting there looking like a fourth
  // choice.
  if (dom.deviceModeChoice) dom.deviceModeChoice.hidden = state.identity !== null;
  for (const id of ["choice-fastboot", "choice-recovery"]) {
    const node = document.getElementById(id);
    if (node) node.hidden = state.identity !== null;
  }
  if (dom.deviceModeChoiceDone) dom.deviceModeChoiceDone.hidden = state.identity === null;
  if (dom.buttons.grantRecovery) dom.buttons.grantRecovery.hidden = !state.recoveryWaiting;
  dom.buttons.refresh.disabled = running;
  dom.buttons.abort.disabled = !running;
  refreshContinueFromTwrp();
  refreshStatusBar();
}

/**
 * True when "My Echo is already in recovery" may replace the fastboot identity:
 * nothing is running, the identity came from fastboot, and this page has either
 * sent the unlock to it or seen an Echo in TWRP that reports another serial. In
 * both cases the device can no longer answer fastboot, so a reload used to be
 * the only way to reach the recovery entry. The entry re-checks TWRP, the board
 * and the Kaeru header, and never sends the unlock, so it is no less strict than
 * that reload.
 */
function recoveryEntrySwitchAvailable() {
  return Boolean(state.identity && state.identity.source !== "recovery"
    && !state.running && !state.fetchingBundle && !deviceOperationBusy()
    && (state.unlockSubmitted === state.identity.serialRaw || state.recoveryOtherSerial));
}

/**
 * Drops the fastboot identity and starts the recovery entry, as a reload would
 * but keeping the verified bundle. Everything before `startFromRecovery` is
 * synchronous so the click's user activation still reaches Chrome's chooser.
 */
export function switchToRecoveryEntry(options = {}) {
  if (state.identity && !recoveryEntrySwitchAvailable()) {
    const reason = state.running || state.fetchingBundle || deviceOperationBusy()
      ? "wait until the current operation has finished, then press it again"
      : "the identified device is still answering fastboot; use it from step 3";
    return Promise.reject(new StageError("recovery", reason));
  }
  if (state.identity) {
    terminal.info(`switching from the fastboot identity ${state.identity.serialMasked} to the Echo in recovery; the unlock is not sent again`);
    invalidateRecovery({ close: true });
    state.fastboot = null;
    state.identity = null;
    state.payloadBytes = null;
    state.payloadName = "";
    state.recoveryOtherSerial = null;
  }
  return startFromRecovery(options);
}

/**
 * "Continue from TWRP" is offered only when this page session has already sent
 * flash:brick for the selected serial and no accepted recovery session survives.
 * That is exactly the state a recovery timeout leaves behind: the unlock outcome
 * is unknown, so the page must not invite a plain second Run (which looks like a
 * fresh install and could submit brick again) and must not force a reload, which
 * would discard every verified artifact. The button drives the same `runInstall`,
 * which now short-circuits the unlock stage.
 */
function continueFromTwrpAvailable() {
  return Boolean(state.identity?.serialRaw && !state.running && !state.fetchingBundle
    && state.unlockSubmitted === state.identity.serialRaw
    && !(state.adb && state.recoverySerial === state.identity.serialRaw && state.kaeruHeader)
    && installReadinessReason() === null);
}

function refreshContinueFromTwrp() {
  const node = dom.continueFromTwrp;
  if (!node) return;
  node.hidden = !continueFromTwrpAvailable();
  if (!node.hidden) {
    node.textContent = "Continue from TWRP — the unlock payload was already submitted and will not be sent again";
  }
}

function setRunning(running) {
  state.running = running;
  refreshControls();
}

function assertNotAborted(stage) {
  if (state.abort) throw new StageError(stage, "aborted by the operator");
}

export async function runInstall({ dryRun = false, recovery = {} } = {}) {
  if (state.running || state.fetchingBundle) return;
  let afterInstall = null;
  state.abort = false;
  state.stageProgress = {};
  state.receipts = [];
  state.installPhaseStarted = false;
  state.recoveryLibreEcho = null;
  endPostInstall();
  setRunning(true);
  terminal.phase(1, STAGES.length, dryRun ? "rehearsal: no writes" : "browser one-shot install");
  terminal.info(`release ${state.release?.tag ?? "(none)"} · repository ${config.repository}`);
  if (config.mirrorBase) terminal.info(`asset mirror: ${config.mirrorBase}`);
  else terminal.info("bundle source: same-origin Pages release directory or loopback development helper; manual files remain available");

  try {
    const release = state.release;
    if (!release) throw new StageError("release", "no release selected");

    if (!state.sums) {
      if (dryRun) {
        terminal.warn("select and verify the local bundle, including both checksum files, before release compatibility can be assessed");
        terminal.ok("host-only rehearsal complete; zero USB write commands were sent");
        return;
      }
      throw new StageError("release", "select and verify the complete local bundle before unlock");
    }
    terminal.ok(`using the ${state.sums.size}-entry API-digest-anchored bundle inventory`);
    state.stageProgress.release = "done";
    assertNotAborted("release");
    if (dryRun && !state.identity) {
      terminal.info("no device is connected; identity and release compatibility cannot be checked in this rehearsal");
      terminal.ok("host-only rehearsal complete; zero USB write commands were sent");
      return;
    }

    if (!state.identity) {
      currentStage("device");
      await queryDevice();
    }
    state.stageProgress.device = "done";
    assertNotAborted("device");

    const assessment = assessIdentity(state.identity, terminal,
      { selectedBoard: state.target?.board ?? state.bundleBoard ?? null });
    state.stageProgress.identity = "done";
    const profile = state.identity.profile;
    // The board comes from the resolved target (or the verified build metadata).
    // A legacy release without a targets.json descriptor is Radar-only.
    const knownBoard = state.target?.board ?? state.bundleBoard ?? null;
    const legacyRadarOnly = !state.targetsJson && !knownBoard;
    const boardMismatch = !profile
      || (knownBoard
        ? profile.board !== knownBoard
        : (legacyRadarOnly && (release.tag.startsWith("radar-puffin-") || isReleaseTag(release.tag)) && profile.board !== "radar_puffin"));
    const blockReason = boardMismatch
      ? `release board mismatch: ${release.tag} is not a qualified ${profile?.board ?? "unknown"} image`
      : profile.id === "biscuit" && knownBoard !== "biscuit"
        ? "release board mismatch: Biscuit requires a Biscuit-targeted published build"
        : assessment.findings[0] ?? null;
    if (dryRun) {
      if (blockReason) terminal.warn(blockReason);
      terminal.ok("host-only rehearsal complete; zero USB write commands were sent");
      return;
    }
    if (blockReason) throw new StageError("identity", blockReason);
    if (!state.bundleReady) throw new StageError("release", "the complete release bundle and recovery ZIP must be verified before unlock");
    if (state.bundleBoard !== profile.board) throw new StageError("release", "release board mismatch in verified build metadata");
    if (state.bundleHardwareAccepted !== true) throw new StageError("release", "build metadata has no hardware-accepted board; refusing device writes");
    if (isPostFastbootInstaller(profile)) {
      // The Lidar route is a post-fastboot install: the chain and its BOOT0
      // backup are already done by the CLI, so this page flashes only the boot
      // slots and never reaches unlock, recovery or userdata.
      if (!state.fastbootBootImage) throw new StageError("release", "the verified build has no boot image for the fastboot boot-slot install");
      currentStage("finalize");
      const plan = buildBootSlotPlan({
        profile,
        target: state.target ?? { board: state.bundleBoard },
        identity: state.identity,
        bootImage: state.fastbootBootImage,
      });
      terminal.info(`fastboot boot-slot install: ${plan.writes.map((write) => write.partition).join(", ")}; no boot-chain write`);
      const flashed = await flashBootSlots({
        client: state.fastboot.client,
        plan,
        profile,
        bootImage: state.fastbootBootImage,
        terminal,
      });
      state.stageProgress.finalize = "done";
      state.stageProgress.verify = "done";
      terminal.ok(`flashed ${flashed.written.join(", ")}; boot the Echo to use the new slots`);
      return;
    }
    // Refuse an old or protocol-less bundle BEFORE unlock or any device mutation.
    // There is deliberately no legacy /cache bulk-staging fallback.
    if (state.installProtocol !== DIRECT_PROTOCOL) {
      throw new StageError("release", "this release does not publish direct-userdata protocol v2 metadata; refusing the legacy /cache bulk-staging flow before unlock");
    }

    const resumedRecovery = state.adb && state.recoverySerial === state.identity.serialRaw && state.kaeruHeader;
    // The unlock latch is per page session and keyed to the serial. Once flash:brick
    // has been sent the outcome is unknown (usually the device stops answering), so
    // the ONLY correct follow-up is the recovery wait — never a second submission.
    // This survives the `finally` below, unlike the bound ADB session, and it is what
    // makes "Continue from TWRP" safe after a recovery timeout.
    const unlockAlreadySent = state.unlockSubmitted === state.identity.serialRaw;
    if (resumedRecovery) {
      terminal.ok("continuing from verified recovery without re-submitting the unlock payload");
      state.stageProgress.unlock = "done";
    } else if (unlockAlreadySent) {
      terminal.ok("the unlock payload was already submitted in this page session; continuing from TWRP without re-submitting it");
      state.stageProgress.unlock = "unknown";
      currentStage("recovery");
      await awaitRecovery(recovery);
    } else {
      if (!assessment.unlocked) {
        currentStage("unlock");
        const outcome = await submitUnlockPayload({
          client: state.fastboot.client,
          profile: state.identity.profile,
          lkBuild: state.identity.lkBuild,
          payloadBytes: state.payloadBytes,
          payloadName: state.payloadName,
          allowUnpinned: state.allowUnpinnedLk === true,
          serialRaw: state.identity.serialRaw,
          terminal,
          // Set the latch immediately before flash:brick leaves the host. It is
          // deliberately not cleared by this run's `finally` (invalidateRecovery
          // drops the bound ADB session, not this), which is what makes a second
          // Run click after a recovery timeout safe.
          onSubmit: (serial) => { state.unlockSubmitted = serial; },
        });
        state.stageProgress.unlock = "done";
        if (outcome.outcome === "unknown") {
          terminal.warn("unlock outcome unknown; checking only for same-serial TWRP, never re-submitting brick");
        }
      } else {
        terminal.ok("device is already unlocked; skipping the unlock stage");
        state.stageProgress.unlock = "skipped";
      }
      assertNotAborted("unlock");
      currentStage("recovery");
      // Waits for TWRP, polling already-granted devices without a prompt and
      // keeping the dedicated permission action available while it waits.
      await awaitRecovery(recovery);
    }
    const kaeruBefore = await readKaeruHeader(state.adb);
    if (resumedRecovery && kaeruBefore !== state.kaeruHeader) {
      throw new StageError("recovery", "Kaeru header changed since recovery was verified; do not install");
    }
    state.kaeruHeader = kaeruBefore;
    state.stageProgress.recovery = "done";
    assertNotAborted("recovery");

    if (state.files.size === 0) {
      throw new StageError("stage", "no verified bundle files: select the release bundle before running");
    }
    if (!(state.directHelper instanceof Uint8Array) || !state.directManifestText || !Array.isArray(state.directRoles)) {
      throw new StageError("stage", "the verified protocol-2 plan is incomplete; re-verify the bundle before running");
    }
    const targetBoard = state.target?.board ?? state.bundleBoard;
    const phaseShared = {
      adb: state.adb,
      serialRaw: state.identity.serialRaw,
      tag: release.tag,
      bundleManifestSha256: state.directManifestSha,
      target: targetBoard,
      release: state.directRelease,
      terminal,
      isCancelled: () => state.abort,
    };

    // Issue #28: before any phase, read the Echo's own install record (read-only)
    // and let it decide where this install stands. See the state machine in
    // direct-install.js (`classifyDirectTransaction`). The device's record, not
    // this browser's attempt guard, is the source of truth; the guard is only
    // ever satisfied by a device state that proves the earlier outcome.
    const transaction = await inspectDirectTransaction({ adb: state.adb, bundleManifestSha256: phaseShared.bundleManifestSha256,
      target: phaseShared.target, release: phaseShared.release, terminal });
    assertNotAborted("recovery");
    if (transaction.status === "refuse") throw new StageError("install", transaction.message);
    if (transaction.status === "unknown") terminal.warn(transaction.message);
    else terminal.info(transaction.message);
    const allowRepeat = new Set(transaction.allowRepeat);
    const transactionPhase = transaction.transaction?.phase ?? null;
    const phaseRun = (phase, options = {}) => {
      state.installPhaseStarted = true;
      return runDirectPhase({ ...phaseShared, phase, deviceAllowsRepeat: allowRepeat.has(phase), transactionPhase, ...options });
    };

    if (transaction.status === "complete") {
      // Finished earlier (in this browser or another): nothing is pushed and no
      // phase runs. Reboot into LibreEcho and hand over to setup, as after a run.
      terminal.ok("LibreEcho is already installed on this Echo (install state finalized, receipt result=installed); "
        + "skipping every install phase");
      state.receipts.push(transaction.receipt);
      for (const stage of ["stage", "prepare", "initialize", "transfer", "finalize"]) state.stageProgress[stage] = "done";
    } else {
      const resumeAtTransfer = transaction.resumeAt === "transfer";

      currentStage("stage");
      // Only the bounded helper and the anchor manifest reach /cache: no payload is
      // ever staged there, and the legacy `/cache/libreecho-bundle` path is unused.
      await pushDirectControl({ adb: state.adb, helperBytes: state.directHelper, manifestText: state.directManifestText, terminal, isCancelled: () => state.abort });
      state.stageProgress.stage = "done";
      assertNotAborted("stage");

      if (resumeAtTransfer) {
        // prepare and initialize are proven complete by the device; their receipts
        // must now be bound to the device digest the install state recorded.
        phaseShared.deviceDigest = transaction.transaction.device_digest;
        terminal.ok("prepare and initialize already completed on this Echo (userdata is formatted); not repeating them");
        state.stageProgress.prepare = "done";
        state.stageProgress.initialize = "done";
      } else {
        currentStage("prepare");
        const prepared = await phaseRun("prepare");
        state.receipts.push(prepared);
        phaseShared.deviceDigest = prepared.device_digest;
        if (!["prepare-ok", "prepare-noop"].includes(prepared.result)) {
          throw new StageError("prepare", `the prepare phase returned result=${prepared.result ?? "unknown"}`);
        }
        if (await readKaeruHeader(state.adb) !== kaeruBefore) {
          throw new StageError("install", "expdb Kaeru header changed during the prepare phase; do not reboot");
        }
        assertNotAborted("prepare");
        if (prepared.reboot_required === "1") {
          terminal.info("userdata was reshaped; rebooting recovery before it can be initialized");
          await rebootAndWait({ adb: state.adb, target: "recovery", terminal });
          // The reboot disconnected the pre-reboot session: drop it so the next wait
          // opens a fresh serial-bound session instead of reusing the stale handle.
          // If the Echo boots LibreEcho instead of TWRP, the wait says so and how to
          // enter recovery by hand; Install then resumes here from the device state.
          invalidateRecovery({ close: false });
          const next = await awaitRecovery(recovery);
          state.adb = next.client;
          phaseShared.adb = state.adb;
          if (await readKaeruHeader(state.adb) !== kaeruBefore) {
            throw new StageError("install", "expdb Kaeru header changed after recovery reboot; do not install");
          }
        }
        state.stageProgress.prepare = "done";
        assertNotAborted("prepare");

        currentStage("initialize");
        const initialized = await phaseRun("initialize");
        state.receipts.push(initialized);
        if (initialized.result !== "initialized") {
          throw new StageError("initialize", `the initialize phase returned result=${initialized.result ?? "unknown"}`);
        }
        if (await readKaeruHeader(state.adb) !== kaeruBefore) {
          throw new StageError("install", "expdb Kaeru header changed during initialize; do not install");
        }
        state.stageProgress.initialize = "done";
        assertNotAborted("initialize");
      }

      currentStage("transfer");
      const transferred = await phaseRun("transfer");
      state.receipts.push(transferred);
      if (transferred.result !== "transferred") {
        throw new StageError("transfer", `the transfer phase returned result=${transferred.result ?? "unknown"}`);
      }
      assertNotAborted("transfer");
      const pushed = await pushDirectPayloads({ adb: state.adb, roles: state.directRoles, files: state.files, sums: state.sums, terminal, isCancelled: () => state.abort });
      terminal.ok(`pushed ${pushed.fileCount} verified payload(s) into ${DIRECT_INCOMING_DIR}`);
      state.stageProgress.transfer = "done";
      assertNotAborted("transfer");

      currentStage("finalize");
      // The landed-completely gate: finalize --dry-run verifies every upload by
      // digest and writes nothing. Only then is the real finalize (no format) run.
      const rehearsal = await phaseRun("finalize", { dryRun: true });
      if (rehearsal.result !== "dry-run-ok") {
        throw new StageError("finalize", `the landed-completely check returned result=${rehearsal.result ?? "unknown"}`);
      }
      const finalized = await phaseRun("finalize");
      state.receipts.push(finalized);
      if (finalized.result !== "installed") {
        throw new StageError("finalize", `the finalize phase returned result=${finalized.result ?? "unknown"}`);
      }
      if (await readKaeruHeader(state.adb) !== kaeruBefore) {
        throw new StageError("install", "expdb Kaeru header changed during finalize; do not reboot");
      }
      state.stageProgress.finalize = "done";
    }

    currentStage("verify");
    terminal.phase(STAGES.length, STAGES.length, "verify and reboot");
    assertNotAborted("verify");
    await rebootAndWait({ adb: state.adb, target: "", terminal });
    terminal.info("reboot requested; waiting for LibreEcho to start on the same Echo");
    state.stageProgress.verify = "done";
    // The run is over; the bar now follows the post-install check (published by
    // the repaint in `finally`).
    afterInstall = { serial: state.identity?.serialRaw ?? "" };
  } catch (error) {
    const stage = error instanceof StageError ? error.stage : "unknown";
    // Issue #28: the identified Echo answered as LibreEcho during the recovery
    // wait before this run sent any install phase. It is already installed, so
    // once the run has ended, hand over to the read-only post-install check.
    if (!dryRun && !state.installPhaseStarted && state.recoveryLibreEcho?.sameSerial && state.identity?.serialRaw) {
      afterInstall = { serial: state.identity.serialRaw, found: true };
    }
    terminal.error(`${stage} stage failed: ${error.message}`);
    if (error.detail) terminal.line(String(error.detail));
    terminal.info("nothing further was attempted. Preserve the current device state; do not re-run a submitted unlock or installer ZIP without classifying its result first.");
    if (afterInstall?.found) {
      terminal.info("your Echo is running LibreEcho, so it is already installed; checking it (read-only) and showing how to open its setup page");
    }
    // The failure must be visible without scrolling back to the log.
    const failedStep = stepCardForStage(stage) ?? "install";
    setStatusBar({ step: failedStep, message: `${stage} stage failed: ${error.message}`,
      kind: "bad", action: null,
      secondary: "Nothing further was attempted. Preserve the current device state.",
      hint: state.unlockSubmitted === state.identity?.serialRaw
        ? "The unlock payload was already submitted in this page session; it will not be sent again."
        : "" });
  } finally {
    setRunning(false);
    // The run owns no recovery session once it ends; drop the bound handle and
    // invalidate any grant whose chooser may still be open.
    invalidateRecovery({ close: true });
    renderStepList(null);
    // Repaint AFTER invalidate: setRunning(false) above repainted while the old
    // state.adb was still bound, so on the "recovery accepted, then the install
    // failed" path the "Continue from TWRP" control stayed hidden until some
    // unrelated later repaint. The resume affordance depends on the
    // post-invalidate state.
    refreshControls();
  }
  if (afterInstall && !dryRun) {
    await (postInstallHook ?? waitForLibreEcho)(afterInstall)
      .catch((error) => terminal.warn(`checking LibreEcho failed: ${error.message}`));
  }
}

// --- after the install: did LibreEcho actually start? ----------------------
//
// The run ends by rebooting out of TWRP. LibreEcho's own adbd then enumerates
// as a NEW USB device (18d1:d001), which this origin has no permission for
// unless the operator grants it. So: watch the granted devices in the
// background, offer "Check my Echo" (a user gesture with the running-image
// filter) meanwhile, confirm the same serial, startup-ready and the web
// service, then hand over to setup. A browser cannot create the host port
// forward the setup page needs, so that step is a terminal command; the USB
// session is closed first so the host's adb can claim the interface.

const POST_INSTALL_ATTACH_MS = 240000;
// Test seam: replaces the real wait, so host suites never sit on a timer.
let postInstallHook = null;
export function __setPostInstallHookForTest(hook) { postInstallHook = hook; }

/** Forgets any post-install state; a new run or device query starts afresh. */
function endPostInstall() {
  state.postInstallGeneration += 1;
  state.postInstall = null;
  state.postInstallIp = null;
  state.postInstallFound = false;
}

async function findGrantedRunningEcho({ serial, deadline, generation }) {
  if (!globalThis.navigator?.usb) return null;
  const support = await protocolSupport();
  if (!support.adbTransport.ok) return null;
  while (Date.now() < deadline) {
    if (generation !== state.postInstallGeneration) return null;
    const devices = await support.adbTransport.value.getDevices({ filters: RUNNING_ADB_FILTERS }).catch(() => []);
    const match = devices.find((device) => !serial || !device.serialNumber || device.serialNumber === serial);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return null;
}

/**
 * Waits for the installed Echo to come up and records what it reported. Also
 * the body of "Check my Echo" (`request: true`), which may open Chrome's
 * chooser and supersedes a background wait.
 */
export async function waitForLibreEcho({ serial = state.postInstallSerial || state.identity?.serialRaw || "",
  request = false, chooser = (filters) => navigator.usb.requestDevice({ filters }), open = openAdb,
  pollOptions = {}, found = null } = {}) {
  state.postInstallGeneration += 1;
  const generation = state.postInstallGeneration;
  const superseded = () => generation !== state.postInstallGeneration;
  // `found` marks an Echo that was already running LibreEcho (issue #28) rather
  // than one this page just installed; "Check my Echo" keeps whichever it was.
  if (found !== null) state.postInstallFound = found === true;
  state.postInstallSerial = serial;
  state.postInstall = "booting";
  refreshStatusBar();
  let device = null;
  try {
    // The chooser first, while the click's user activation is still fresh.
    device = request ? await chooser(RUNNING_ADB_FILTERS)
      : await findGrantedRunningEcho({ serial, deadline: Date.now() + POST_INSTALL_ATTACH_MS, generation });
  } catch (error) {
    if (superseded()) return state.postInstall;
    if (isChooserCancel(error)) terminal.info("no device was chosen");
    else terminal.warn(`could not reach the running Echo: ${error.message}`);
    state.postInstall = "no-permission";
    refreshControls();
    return state.postInstall;
  }
  if (superseded()) return state.postInstall;
  if (!device) {
    state.postInstall = "no-permission";
    terminal.warn("LibreEcho's own USB connection did not appear with a permission this page already has");
    refreshControls();
    return state.postInstall;
  }
  const releaseOperation = beginDeviceOperation("post-install", { shareWith: ["post-install"] });
  if (!releaseOperation) { state.postInstall = "no-permission"; refreshControls(); return state.postInstall; }
  let session = null;
  try {
    session = await open({ device, onLog: (line) => terminal.line(line) });
    terminal.ok("connected to your Echo on LibreEcho's own ADB");
    state.postInstall = "checking";
    refreshStatusBar();
    const { probe, verdict } = await pollRunningEcho({ client: session.client, expectedSerial: serial,
      isCancelled: superseded, ...pollOptions });
    if (superseded()) return state.postInstall;
    state.postInstall = verdict.state;
    state.postInstallIp = verdict.ip ?? probe.ip ?? null;
    if (verdict.state === "needs-setup") {
      terminal.ok("LibreEcho started on the same Echo (serial checked, startup-ready, web service up)");
      terminal.info("finish setup from a terminal on this computer:");
      for (const command of SETUP_COMMANDS) terminal.command(command);
      terminal.info(`then open ${SETUP_URL}`);
    } else if (verdict.state === "done") {
      terminal.ok(`LibreEcho started, is already set up, and is on the network at ${state.postInstallIp}`);
    } else if (verdict.state === "offline") {
      terminal.warn("LibreEcho started and is set up, but it is not on Wi-Fi");
    } else {
      terminal.warn(`LibreEcho did not report ready in time (last state: ${verdict.last})`);
    }
  } catch (error) {
    if (superseded()) return state.postInstall;
    terminal.warn(`checking LibreEcho failed: ${error.message}`);
    state.postInstall = "timeout";
  } finally {
    // Always let go: the host's adb needs this interface for the setup forward.
    if (session) {
      try { await session.client?.close?.(); } catch {
        try { await session.transport?.close?.(); } catch { /* gone */ }
      }
    }
    releaseOperation();
  }
  refreshControls();
  return state.postInstall;
}

/** The bar's post-install action, or null when no install has just finished. */
function postInstallAction() {
  const s = state.postInstall;
  if (!s) return null;
  const check = () => waitForLibreEcho({ request: true }).catch((error) => terminal.error(error.message));
  const openSetupGuide = () => window.open(SETUP_GUIDE_URL, "_blank", "noopener");
  const setupSteps = `run \`${SETUP_COMMANDS.join("\` then \`")}\`, then open ${SETUP_URL}`;
  switch (s) {
    case "booting":
      return { step: "install", label: "Check my Echo", kind: "pending",
        message: state.postInstallFound
          ? "LibreEcho is already installed on your Echo; keep it plugged in while this page checks that it is running."
          : "Installed. Your Echo is restarting into LibreEcho; keep it plugged in while this page checks that it started.",
        hint: "This usually takes one to two minutes. If nothing happens, press Check my Echo and choose your Echo's ADB device in Chrome's list (the only one the list offers).",
        secondary: "Checking only reads; nothing is reinstalled.", run: check };
    case "checking":
      return { step: "install", label: "Check my Echo", kind: "pending", suppressed: true,
        message: "Connected to LibreEcho on your Echo; waiting for it to finish starting.",
        hint: "This usually takes one to two minutes.", run: check };
    case "needs-setup":
      return { step: "install", label: "Open the setup instructions", kind: "ok", focus: true,
        message: `LibreEcho is running on your Echo. Finish setup from a terminal on this computer: ${setupSteps}.`,
        hint: "A browser cannot create that USB port forward itself, so this one step needs a terminal. This page has already let go of the USB connection.",
        secondary: "Keep the Echo plugged in. Nothing needs reinstalling.", run: openSetupGuide };
    case "done": {
      const url = `http://${state.postInstallIp}:8080/`;
      return { step: "install", label: "Open your Echo's page", kind: "ok", focus: true,
        message: `Done. Your Echo is running LibreEcho, is already set up, and is on your network at ${state.postInstallIp}.`,
        hint: "Press the button to open its page.", secondary: "",
        run: () => window.open(url, "_blank", "noopener") };
    }
    case "offline":
      return { step: "install", label: "Open the setup instructions", kind: "warn", focus: true,
        message: `LibreEcho is running and set up, but your Echo is not on Wi-Fi. Reach it over USB: ${setupSteps}.`,
        hint: "This page has already let go of the USB connection.", secondary: "", run: openSetupGuide };
    default:
      return { step: "install", label: "Check my Echo", kind: "warn", focus: true,
        message: s === "no-permission"
          ? "Installed, but this page cannot see your Echo since it restarted. Press Check my Echo and choose your Echo's ADB device in Chrome's list (the only one the list offers)."
          : "Installed, but your Echo has not reported that it finished starting. Leave it plugged in and press Check my Echo.",
        hint: `Checking only reads; nothing is reinstalled. You can also finish from a terminal: ${setupSteps}.`,
        secondary: "", run: check };
  }
}

// --- wiring ----------------------------------------------------------------

dom.buttons.refresh?.addEventListener("click", () => loadReleases().catch((error) => terminal.error(error.message)));
dom.deviceSelect?.addEventListener("change", () => {
  state.board = dom.deviceSelect.value || null;
  discardAutomaticBundle();
  clearBundleReadiness();
  hideDownloadError();
  ensureDownloadPanel(false);
  renderReleaseOptions();
  describeSelectedRelease();
  setStatus(dom.statusRelease, state.release ? "ready" : "none", state.release ? "ok" : "bad");
  setStatus(dom.statusBundle, "nothing downloaded", "pending");
  if (state.board && state.release) terminal.info(`${boardLabel(state.board)}: latest build ${state.release.tag} (nothing downloaded yet)`);
  setRunning(false);
});
dom.releaseSelect?.addEventListener("change", () => {
  discardAutomaticBundle();
  clearBundleReadiness();
  hideDownloadError();
  ensureDownloadPanel(false);
  state.release = state.releases.find((release) => release.tag === dom.releaseSelect.value) ?? state.release;
  setStatus(dom.statusBundle, "nothing downloaded", "pending");
  describeSelectedRelease();
  setRunning(false);
});
dom.buttons.download?.addEventListener("click", () => {
  if (!state.board) { showDownloadError("Choose your device first."); return; }
  if (!state.release) { showDownloadError("No build is selected."); return; }
  fetchBundleAutomatically().catch((error) => terminal.error(error.message));
});
dom.buttons.retry?.addEventListener("click", () => {
  hideDownloadError();
  fetchBundleAutomatically().catch((error) => terminal.error(error.message));
});
dom.buttons.verifyBundle?.addEventListener("click", () => dom.bundleInput.click());
dom.bundleInput?.addEventListener("change", (event) => {
  verifyBundle(event.target.files).catch((error) => terminal.error(`bundle verification failed: ${error.message}`));
});
dom.bundleFolderInput?.addEventListener("change", (event) => {
  verifyBundle(event.target.files).catch((error) => terminal.error(`bundle verification failed: ${error.message}`));
});
dom.buttons.selectArchive?.addEventListener("click", () => dom.archiveInput.click());
dom.archiveInput?.addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  if (file) loadAmonetArchive({ file }).catch((error) => terminal.error(`Amonet archive rejected: ${error.message}`));
});
dom.buttons.fetchArchive?.addEventListener("click", () => {
  fetchPinnedAmonetArchive().catch((error) => terminal.error(`Amonet archive fetch failed: ${error.message}`));
});
dom.allowUnpinnedInput?.addEventListener("change", (event) => {
  state.allowUnpinnedLk = event.target.checked === true;
  // A payload verified under one selection is not evidence for another.
  state.payloadBytes = null;
  state.payloadName = "";
  if (state.allowUnpinnedLk) {
    terminal.warn("untested LK build allowed: the archive default fastbrick payload may be sent to a build nobody has pinned");
  } else {
    setStatus(dom.statusPayload, "none selected", "pending");
  }
  refreshControls();
});
dom.payloadInput?.addEventListener("change", (event) => {
  loadPayload(event.target.files?.[0]).catch((error) => terminal.error(`payload read failed: ${error.message}`));
});
dom.buttons.connect?.addEventListener("click", () => {
  queryDevice().catch((error) => terminal.error(`device query failed: ${error.message}`));
});
dom.buttons.connectAny?.addEventListener("click", () => {
  queryDevice({ any: true }).catch((error) =>
    terminal.error(`device query failed (unfiltered): ${error.message}`),
  );
});
dom.buttons.recovery?.addEventListener("click", () => {
  findRecovery().catch((error) => terminal.error(`recovery connection failed: ${error.message}`));
});
dom.buttons.grantRecovery?.addEventListener("click", () => {
  grantRecovery().catch((error) => terminal.error(`recovery USB permission failed: ${error.message}`));
});
dom.buttons.recoveryEntry?.addEventListener("click", () => {
  switchToRecoveryEntry().catch((error) => terminal.error(`starting from recovery failed: ${error.message}`));
});
dom.buttons.dryRun?.addEventListener("click", () => runInstall({ dryRun: true }));
dom.buttons.run?.addEventListener("click", () => runInstall({ dryRun: false }));
dom.continueFromTwrp?.addEventListener("click", () => runInstall({ dryRun: false }));
dom.statusBarAction?.addEventListener("click", () => {
  // The bar offers exactly one action at a time; the handler is republished by
  // setStatusBar, so it always matches the label the operator can see.
  const action = primaryAction();
  if (!action) return;
  action.run();
});
dom.logToggle?.addEventListener("click", () => {
  // The log is secondary but never lost: this only hides it.
  const collapsed = dom.terminal?.hidden === true;
  if (dom.terminal) dom.terminal.hidden = !collapsed;
  if (dom.logCard) dom.logCard.dataset.collapsed = collapsed ? "false" : "true";
  if (dom.logToggle) {
    dom.logToggle.textContent = collapsed ? "Hide log" : "Show log";
    dom.logToggle.setAttribute("aria-expanded", collapsed ? "true" : "false");
  }
});
dom.buttons.abort?.addEventListener("click", () => {
  requestStop();
  terminal.warn("stop requested: a device wait is cancelled now; the current USB operation finishes, then the run stops before the next stage");
});
document.getElementById("download-log")?.addEventListener("click", () => {
  const blob = new Blob([terminal.plainText()], { type: "text/plain" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `libreecho-browser-install-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
  link.click();
  URL.revokeObjectURL(link.href);
});

// "Report a problem": the user's description plus the log, prefilled into a
// GitHub bug report that they review and submit themselves.
function reportContext() {
  const identity = state.identity;
  const device = identity ? (identity.profile?.marketing ?? identity.product ?? "") : "";
  const stepDef = WIZARD_STEPS.find((entry) => entry.id === lastStatusBar.step);
  const stepText = stepDef ? `${stepDef.title}${lastStatusBar.kind === "error" ? " (failed)" : ""}` : "";
  return {
    device: device || (state.board ? `${boardLabel(state.board)} (chosen, not identified)` : ""),
    release: state.release?.tag ?? "",
    step: [stepText, lastStatusBar.message].filter(Boolean).join(" — "),
  };
}

const reportDom = {
  dialog: document.getElementById("report-dialog"),
  form: document.getElementById("report-form"),
  summary: document.getElementById("report-summary"),
  what: document.getElementById("report-what"),
  expected: document.getElementById("report-expected"),
  includeLog: document.getElementById("report-include-log"),
  status: document.getElementById("report-status"),
};

export function openReportDialog() {
  if (reportDom.status) reportDom.status.textContent = "";
  if (typeof reportDom.dialog?.showModal === "function") {
    reportDom.dialog.showModal();
    reportDom.summary?.focus?.();
  } else {
    // No <dialog> support: fall back to the blank bug form.
    window.open?.(buildIssueReport({ includeLog: false, context: reportContext() }).url, "_blank", "noopener");
  }
}

export async function submitReport() {
  const report = buildIssueReport({
    summary: reportDom.summary?.value,
    whatHappened: reportDom.what?.value,
    expected: reportDom.expected?.value,
    includeLog: reportDom.includeLog?.checked !== false,
    log: terminal.plainText(),
    context: reportContext(),
    userAgent: globalThis.navigator?.userAgent ?? "",
  });
  // The link is deliberately capped well under GitHub's limit, so whenever
  // anything was cut the clipboard holds what the link cannot carry: the log,
  // and the reporter's own text when that had to be shortened too.
  const needsClipboard = report.truncated || report.textTruncated
    || (report.totalLines > 0 && report.shownLines === 0);
  let copied = false;
  if (needsClipboard) {
    const typed = redact(`${reportDom.what?.value ?? ""}\n\n${reportDom.expected?.value ?? ""}`.trim());
    const payload = report.textTruncated ? `${typed}\n\n--- installer log ---\n${report.fullLog}` : report.fullLog;
    try {
      await globalThis.navigator?.clipboard?.writeText(payload);
      copied = true;
    } catch { /* clipboard refused; the Save log button still works */ }
  }
  const opened = window.open?.(report.url, "_blank", "noopener");
  terminal.info(`opened a GitHub bug report (${(report.url.length / 1024).toFixed(1)} kB link) with `
    + `${report.shownLines} of ${report.totalLines} log lines`
    + (copied ? "; the full log is on your clipboard" : needsClipboard ? "; use Save log to attach the full log" : ""));
  if (opened === null && reportDom.status) {
    reportDom.status.textContent = "Your browser blocked the new tab. Allow pop-ups for this page and try again.";
    return report;
  }
  reportDom.dialog?.close?.();
  return report;
}

document.getElementById("btn-report")?.addEventListener("click", openReportDialog);
document.getElementById("footer-report")?.addEventListener("click", (event) => {
  event.preventDefault?.();
  openReportDialog();
});
document.getElementById("report-cancel")?.addEventListener("click", () => reportDom.dialog?.close?.());
reportDom.form?.addEventListener("submit", (event) => {
  event.preventDefault?.();
  submitReport();
});

terminal.info("LibreEcho browser installer — preview");
terminal.info(`repository: ${config.repository}${config.mirrorBase ? ` · mirror: ${config.mirrorBase}` : ""}`);
terminal.info("choose your device, then download the build made for it; nothing is downloaded automatically");
renderBoardOptions();
setRunning(false);
renderStepList(null);
reportCapabilities()
  .then(({ support }) => {
    if (support.ok) loadReleases();
  })
  .catch((error) => terminal.error(`capability check failed: ${error.message}`));

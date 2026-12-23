/* ============================================================================
 * Auto-NCD — Background Service Worker (MV3)
 * Multi-tab coordinator using Chrome Tabs API + Storage API + Runtime Messaging.
 *
 * Key responsibilities:
 * - Local administrator password protection (salted PBKDF2-SHA-256, lockout,
 *   ephemeral in-memory session tokens — never exposed to content scripts).
 * - Day-based Automation Access Timer persisted via timestamps in chrome.storage.local.
 * - Multi-tab NCD Members + CHO Screening workflow coordination & progress persistence.
 * - Never persists clinical readings or patient medical history to storage.
 * ============================================================================ */

if (typeof importScripts === "function") {
  try {
    importScripts("api-config.js");
  } catch (_) {}
}

const API_CFG = (typeof globalThis !== "undefined" && globalThis.NAND_API_CONFIG) || {};
const EXTENSION_OFFICIAL_NAME = API_CFG.EXTENSION_NAME || "Auto-NCD";
const PORTAL_HOST = "ekavach.nhm.up.gov.in";
const MEMBERS_URL = "https://ekavach.nhm.up.gov.in/imtecho-ui/techo/ncd/members";
const MEMBERS_PATH_REGEX = /\/techo\/ncd\/members\b/i;
const SCREENING_PATH_REGEX = /\/techo\/ncdmember\/([^/?#]+)/i;

const DAY_MS = 24 * 60 * 60 * 1000;
const PRESET_TIMER_DAYS = [1, 2, 3, 5, 7, 10, 15, 30, 60, 90];
const MAX_CUSTOM_DAYS = 3650;
const PBKDF2_ITERATIONS = 150000;
const MAX_FAILED_PASSWORD_ATTEMPTS = 5;
const PASSWORD_LOCKOUT_MS = 5 * 60 * 1000; // 5-minute temporary lockout after 5 failed attempts
const DEV_SESSION_TTL_MS = 20 * 60 * 1000; // Ephemeral in-memory session TTL

// The public update endpoint is retained; activation and admin APIs are not used.
const API_BASE_URL =
  API_CFG.API_BASE_URL ||
  "https://script.google.com/macros/s/AKfycbzmPeFMTKNSHsx32pJoVLLNuFX0kpdnB8h_8VkmYylAt1CWnoXbfyTigjIkMe1jVX7P1Q/exec";
const API_REQUEST_TIMEOUT_MS = Number(API_CFG.API_REQUEST_TIMEOUT_MS) || 15000;
const UPDATE_CHECK_INTERVAL_MS = Number(API_CFG.UPDATE_CHECK_INTERVAL_MS) || 6 * 60 * 60 * 1000;
const PUBLIC_UPDATE_ACTIONS = new Set(["info", "version", "update", "release"]);
const DEFAULT_OFFLINE_GRACE_DAYS = 0;
const LOCAL_ADMIN_SETUP_VERSION = 1;
const EXPIRY_TITLE = "Automation Timer";
const EXPIRY_MESSAGE = "The local automation timer has expired or has not been activated.";

const DEFAULT_LICENSE = {
  activationCode: "",
  deviceId: "",
  activated: false,
  valid: false,
  revoked: false,
  expired: false,
  deviceMismatch: false,
  status: "NOT_ACTIVATED",
  durationDays: 0,
  remainingDays: 0,
  offlineGraceDays: 0,
  activatedAt: null,
  expiresAt: null,
  serverTimeMs: null,
  lastServerVerifiedAt: null,
  maxObservedClockMs: 0,
  requiresOnlineRevalidation: false,
  lastOfflineAttemptAt: null,
  lastErrorCode: "",
  lastErrorMessage: "",
  serverAppName: EXTENSION_OFFICIAL_NAME,
  serverStatus: "UNKNOWN",
  updatedAt: null
};

const DEFAULT_UPDATE_STATUS = {
  currentVersion: "",
  latestVersion: "",
  minimumVersion: "",
  updateAvailable: false,
  releaseAvailable: false,
  releaseNotes: "",
  serverStatus: "UNKNOWN",
  lastCheckedAt: null,
  lastErrorCode: "",
  lastErrorMessage: ""
};

const DEFAULT_TIMER = {
  enabled: true,
  activated: false,
  durationDays: 0,
  activatedAt: null,
  expiresAt: null,
  activatedDateIso: null,
  expiresDateIso: null,
  updatedAt: null
};

const DEFAULT_DEV_AUTH = {
  algorithm: "PBKDF2-SHA256",
  iterations: PBKDF2_ITERATIONS,
  saltHex: "",
  hashHex: "",
  failedAttempts: 0,
  lockoutUntil: 0,
  createdAt: "2026-12-05T00:00:00.000Z",
  updatedAt: "2026-12-05T00:00:00.000Z"
};

// Ephemeral in-memory Developer sessions (cleared when service worker restarts or locked)
const activeDevSessions = new Map();

// Monotonic per-SW-instance revision tokens for revision-gated loop payload caching
const SW_INSTANCE_ID = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
let excelRevisionCounter = 1;
let excelDataRevision = `${SW_INSTANCE_ID}:1`;
let recordsRevisionCounter = 1;
let patientRecordsRevision = `${SW_INSTANCE_ID}:1`;

function bumpExcelDataRevision() {
  excelRevisionCounter += 1;
  excelDataRevision = `${SW_INSTANCE_ID}:${excelRevisionCounter}`;
  return excelDataRevision;
}

function bumpPatientRecordsRevision() {
  recordsRevisionCounter += 1;
  patientRecordsRevision = `${SW_INSTANCE_ID}:${recordsRevisionCounter}`;
  return patientRecordsRevision;
}

const DEFAULT_SETTINGS = {
  automationEnabled: true,
  autoSaveContinue: true,
  autoConfirmPortalDialogs: true,
  developerDebugMode: false,
  patientDetection: {
    autoExamineDetection: true,
    autoSkipDisabledExamine: true,
    examineRecheckMs: 500
  },
  infiniteScroll: {
    enabled: true,
    loadMoreButtonEnabled: true,
    maxScrollAttempts: 3,
    maxScrollLoadsPerPatient: 40
  },
  excelMapping: {
    sequentialMappingEnabled: true,
    preserveExistingPortalValues: true
  },
  approvedConfirmationPatterns: [
    "are you sure you want to save",
    "are you sure you want to submit",
    "are you sure you want to continue",
    "are you sure you want to proceed",
    "are you sure want to submit",
    "are you sure want to save",
    "are you sure want to continue",
    "do you want to save",
    "do you want to submit",
    "do you want to continue",
    "do you want to proceed",
    "confirm to save",
    "confirm to submit",
    "confirm to continue",
    "confirm submission",
    "submit screening",
    "save and continue",
    "save & continue",
    "once submitted",
    "cannot be edited after",
    "verify entered details",
    "are you sure you want to confirm"
  ],
  healthInfrastructure: "",
  dyspnoeaSeverity: "Dyspnoea only with strenuous exercise",
  oralMouthIssue: "No",
  copdCough: "No",
  medicalHistory: {
    hypertension: "No",
    diabetes: "No",
    heartDiseases: "No",
    stroke: "No",
    kidneyFailure: "No",
    nonHealingWound: "No",
    copd: "No",
    asthma: "No",
    oralCancer: "No"
  },
  cervicalQuestions: {
    excessiveBleedingPeriods: "No",
    bleedingBetweenPeriods: "No",
    bleedingAfterMenopause: "No",
    bleedingAfterIntercourse: "No",
    foulSmellingDischarge: "No",
    trainedVisualExam: "No",
    excessiveDischarge: "No"
  },
  timings: {
    stepDelayMs: 25,
    elementTimeoutMs: 15000,
    saveTimeoutMs: 20000
  },
  selectors: {
    membersTableRow: "table tbody tr, .table tbody tr, [role='row']",
    examineButtonText: "Examine",
    performScreeningText: "Perform Screening",
    saveContinueText: "Save & Continue",
    confirmActionTitle: "CONFIRM ACTION",
    infoPatientTitle: "Information for Patient"
  }
};

const AUTOMATION_SETTING_KEYS = [
  "healthInfrastructure",
  "healthInfrastructureUserConfigured",
  "dyspnoeaSeverity",
  "oralMouthIssue",
  "copdCough",
  "medicalHistory",
  "cervicalQuestions"
];

const DEVELOPER_SETTING_KEYS = [
  "automationEnabled",
  "developerDebugMode",
  "patientDetection",
  "infiniteScroll",
  "excelMapping",
  "autoSaveContinue",
  "autoConfirmPortalDialogs",
  "approvedConfirmationPatterns",
  "timings",
  "selectors"
];

const DEFAULT_ACTIVATION_ONBOARDING = {
  firstActivationCompleted: false,
  pendingOpenAutomationSettings: false,
  activatedAt: null,
  consumedAt: null,
  bannerMessage: "Activation Successful. Please configure your Automation Settings."
};

function normalizeActivationOnboarding(raw) {
  return {
    ...DEFAULT_ACTIVATION_ONBOARDING,
    ...(raw && typeof raw === "object" ? raw : {}),
    firstActivationCompleted: Boolean(raw?.firstActivationCompleted),
    pendingOpenAutomationSettings: Boolean(raw?.pendingOpenAutomationSettings),
    bannerMessage:
      String(raw?.bannerMessage || DEFAULT_ACTIVATION_ONBOARDING.bannerMessage).trim() ||
      DEFAULT_ACTIVATION_ONBOARDING.bannerMessage
  };
}

const DEFAULT_STATE = {
  status: "idle", // idle | running | paused | awaiting_operator | completed | error
  targetCount: 0,
  completedCount: 0,
  skippedCount: 0,
  disabledSkippedCount: 0,
  fillCbacSkippedCount: 0,
  needsAttentionCount: 0,
  disabledSectionsPatientCount: 0,
  failedCount: 0,
  eligibleFoundCount: 0,
  currentPatientId: null,
  currentEkavachId: null,
  currentPatientName: "",
  currentSeqIndex: 0,
  currentPatientLabel: "",
  activeSequentialSlot: null,
  portalCursorIndex: 0,
  currentPortalRowNumber: 0,
  portalTotalRows: 0,
  currentlyLoadedCount: 0,
  totalDetectedCount: 0,
  portalActiveExamineCount: 0,
  portalDisabledExamineCount: 0,
  remainingEligibleCount: 0,
  previewPortalPatients: [],
  previewScannedAt: null,
  currentStage: "Idle",
  currentField: "",
  currentExcelRow: null,
  currentAction: "Ready — upload Excel, preview mapping, and click START AUTOMATION.",
  lastSuccessfulSave: null, // { section, patientId, patientLabel, timestamp }
  lastConfirmation: null, // { confirmationId, patientNumber, section, message, excelVerificationStatus, status, portalResponse, autoApproved, timestamp }
  lastError: null,
  lastErrorDiagnostics: null,
  matchedCount: 0,
  unmatchedCount: 0,
  invalidDataCount: 0,
  discrepancyCount: 0,
  excelFileName: "",
  excelTotalRecords: 0,
  excelValidRecords: 0,
  excelInvalidRecords: 0,
  membersTabId: null,
  screeningTabId: null,
  screeningTabPatientId: null,
  activeTabId: null,
  currentTabLabel: "Not Connected",
  portalConnected: false,
  portalUrl: "",
  connectionMessage: "",
  lastStartMode: "start",
  lastPauseDetails: null,
  awaitingNewScreeningTab: false,
  awaitingNewScreeningTabSince: null,
  pendingOperatorTask: null,
  pausedSnapshot: null,
  activeResumeCheckpoint: null,
  completedSectionsByPatient: {},
  sectionTrackersByPatient: {},
  lastUpdated: Date.now()
};

const MAX_LOGS = 250;
const MAX_ERRORS = 100;
const MAX_CONFIRMATION_LOGS = 200;
const NEW_TAB_WATCHDOG_MS = 25000;

let newTabWatchdogTimer = null;
const intentionallyClosingTabIds = new Set();

function clearNewTabWatchdog() {
  if (newTabWatchdogTimer) {
    clearTimeout(newTabWatchdogTimer);
    newTabWatchdogTimer = null;
  }
}

async function handleNewTabWatchdogTimeout(expectedPatientId = null) {
  try {
    const state = await getLightState();
    if (!state.awaitingNewScreeningTab || state.status !== "running") return false;

    // Double-check all open portal tabs in case onCreated/onUpdated fired before URL populated
    const portalTabs = await queryAllPortalTabs();
    const foundScreeningTab = portalTabs.find((t) => {
      const u = getTabUrl(t);
      return Boolean(u && isScreeningUrl(u));
    });
    if (foundScreeningTab) {
      await saveState({ _newTabWatchdogExtended: false });
      await attachToScreeningTab(foundScreeningTab.id, getTabUrl(foundScreeningTab), true);
      return true;
    }

    // If any portal tab is still actively loading (slow server response), grant one automatic +15s grace extension
    const hasLoadingPortalTab = portalTabs.some((t) => t && t.status === "loading");
    if (hasLoadingPortalTab && !state._newTabWatchdogExtended) {
      await saveState({
        _newTabWatchdogExtended: true,
        awaitingNewScreeningTabSince: Date.now(),
        currentAction: "Portal tab still loading — waiting automatically..."
      });
      clearNewTabWatchdog();
      newTabWatchdogTimer = setTimeout(() => {
        newTabWatchdogTimer = null;
        handleNewTabWatchdogTimeout(expectedPatientId).catch(() => {});
      }, 15000);
      return false;
    }

    const msg =
      "New CHO Screening tab was not detected after clicking Perform Screening. Check if the portal blocked popups or failed to open the patient tab, then resume.";
    await appendError({
      code: "NEW_TAB_NOT_DETECTED",
      stage: "Tab Manager",
      patientId: expectedPatientId || state.currentPatientId,
      message: msg,
      detail: `chrome.tabs.onCreated / onUpdated did not receive an ncdmember URL within ${Math.round(NEW_TAB_WATCHDOG_MS / 1000)}s.`
    });
    await saveState({
      status: "error",
      awaitingNewScreeningTab: false,
      awaitingNewScreeningTabSince: null,
      _newTabWatchdogExtended: false,
      currentStage: "Tab Manager",
      currentAction: "Paused — New screening tab not detected",
      lastError: `[NEW_TAB_NOT_DETECTED] ${msg}`,
      pausedSnapshot: buildPausedSnapshot(state, null, {
        pausedStatus: "error",
        patientId: expectedPatientId || state.currentPatientId || "",
        sectionLabel: "Tab Manager",
        errorCode: "NEW_TAB_NOT_DETECTED",
        errorMessage: msg,
        pendingAction: "Open CHO Screening tab and resume"
      })
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function checkStaleNewTabWatchdog(state) {
  if (!state || !state.awaitingNewScreeningTab || state.status !== "running") return false;
  const since = Number(state.awaitingNewScreeningTabSince) || 0;
  if (since > 0 && Date.now() - since >= NEW_TAB_WATCHDOG_MS) {
    clearNewTabWatchdog();
    return await handleNewTabWatchdogTimeout(state.currentPatientId);
  }
  return false;
}

function startNewTabWatchdog(expectedPatientId) {
  clearNewTabWatchdog();
  newTabWatchdogTimer = setTimeout(() => {
    newTabWatchdogTimer = null;
    handleNewTabWatchdogTimeout(expectedPatientId).catch(() => {});
  }, NEW_TAB_WATCHDOG_MS);
}

function deepMergeSettings(base, override) {
  const { ranges: _removedLegacyRanges, ...cleanOverride } = override || {};
  const mergedPatterns = Array.isArray(cleanOverride.approvedConfirmationPatterns)
    ? cleanOverride.approvedConfirmationPatterns
        .map((p) => String(p || "").replace(/\s+/g, " ").trim())
        .filter((p) => p.length >= 4)
    : Array.isArray(base.approvedConfirmationPatterns)
    ? [...base.approvedConfirmationPatterns]
    : [...DEFAULT_SETTINGS.approvedConfirmationPatterns];
  return {
    ...base,
    ...cleanOverride,
    approvedConfirmationPatterns: mergedPatterns.length > 0 ? mergedPatterns : [...DEFAULT_SETTINGS.approvedConfirmationPatterns],
    patientDetection: { ...base.patientDetection, ...(cleanOverride.patientDetection || {}) },
    infiniteScroll: { ...base.infiniteScroll, ...(cleanOverride.infiniteScroll || {}) },
    excelMapping: { ...base.excelMapping, ...(cleanOverride.excelMapping || {}) },
    medicalHistory: { ...base.medicalHistory, ...(cleanOverride.medicalHistory || {}) },
    cervicalQuestions: { ...base.cervicalQuestions, ...(cleanOverride.cervicalQuestions || {}) },
    timings: { ...base.timings, ...(cleanOverride.timings || {}) },
    selectors: { ...base.selectors, ...(cleanOverride.selectors || {}) }
  };
}

/* --------------------------------------------------------------------------
 * Offline Developer Password Crypto (PBKDF2-SHA-256 + Salted Hash + Lockout)
 * -------------------------------------------------------------------------- */
function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const clean = String(hex || "").trim();
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function timingSafeEqualHex(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function generateRandomHex(byteLen = 16) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return bytesToHex(arr);
}

async function derivePasswordHashHex(password, saltHex, iterations = PBKDF2_ITERATIONS) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(password)),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: hexToBytes(saltHex),
      iterations: Number(iterations) || PBKDF2_ITERATIONS,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function getRawDevAuth() {
  const res = await chrome.storage.local.get(["nandDevAuth"]);
  const stored = res.nandDevAuth;
  if (!stored || !stored.hashHex || !stored.saltHex) {
    const seeded = {
      ...DEFAULT_DEV_AUTH,
      failedAttempts: Number(stored?.failedAttempts) || 0,
      lockoutUntil: Number(stored?.lockoutUntil) || 0
    };
    await chrome.storage.local.set({ nandDevAuth: seeded });
    return seeded;
  }
  return { ...DEFAULT_DEV_AUTH, ...stored };
}

function buildPublicAuthStatus(rawAuth, now = Date.now()) {
  const isPasswordConfigured = Boolean(rawAuth && rawAuth.hashHex && rawAuth.saltHex);
  const lockoutUntil = Number(rawAuth?.lockoutUntil) || 0;
  const lockoutRemainingMs = lockoutUntil > now ? lockoutUntil - now : 0;
  const lockedOut = lockoutRemainingMs > 0;
  return {
    isPasswordConfigured,
    isLockedOut: lockedOut,
    lockedOut,
    lockoutUntil: lockedOut ? lockoutUntil : 0,
    lockoutRemainingMs,
    lockoutRemainingSec: lockedOut ? Math.ceil(lockoutRemainingMs / 1000) : 0,
    failedAttempts: Number(rawAuth?.failedAttempts) || 0,
    maxFailedAttempts: MAX_FAILED_PASSWORD_ATTEMPTS
  };
}

function assertTrustedExtensionPage(sender) {
  // Never allow content scripts (web pages) to access developer auth or protected settings
  if (sender && sender.tab) {
    throw new Error("Unauthorized caller: protected controls are only accessible from trusted extension pages.");
  }
  if (sender && sender.id && chrome?.runtime?.id && sender.id !== chrome.runtime.id) {
    throw new Error("Unauthorized extension caller.");
  }
}

function pruneExpiredDevSessions(now = Date.now()) {
  for (const [token, session] of activeDevSessions.entries()) {
    if (!session || session.expiresAt <= now) {
      activeDevSessions.delete(token);
    }
  }
}

function issueDevSessionToken(scope = "developer") {
  pruneExpiredDevSessions();
  const token = generateRandomHex(32);
  const now = Date.now();
  const validScope = scope === "automation" ? "automation" : "developer";
  const session = {
    scope: validScope,
    issuedAt: now,
    expiresAt: now + DEV_SESSION_TTL_MS
  };
  activeDevSessions.set(token, session);
  return { devToken: token, ...session };
}

function assertDeveloperAuthorized(sender, msg, requiredScope = null) {
  assertTrustedExtensionPage(sender);
  pruneExpiredDevSessions();
  const token = String(msg?.devToken || "").trim();
  if (!token) {
    throw new Error("Local administrator password verification is required for this action.");
  }
  const session = activeDevSessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    activeDevSessions.delete(token);
    throw new Error("Protected session expired or locked. Please verify your local administrator password again.");
  }
  if (requiredScope && session.scope !== requiredScope) {
    throw new Error(`Please verify your local administrator password to access ${requiredScope === "automation" ? "Automation Settings" : "Developer Settings"}.`);
  }
  // Sliding expiration while actively working inside an authenticated session
  session.expiresAt = Date.now() + DEV_SESSION_TTL_MS;
  return session;
}

/* --------------------------------------------------------------------------
 * Day-Based Automation Access Timer (Timestamp-Backed Offline Persistence)
 * -------------------------------------------------------------------------- */
function parseStrictDays(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > MAX_CUSTOM_DAYS) {
    throw new Error(`Timer duration must be a whole number of DAYS between 1 and ${MAX_CUSTOM_DAYS}.`);
  }
  return num;
}

function formatDateTimeDisplay(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "--";
  try {
    return new Date(ts).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

function evaluateTimerStatus(rawTimer, now = Date.now()) {
  const timer = { ...DEFAULT_TIMER, ...(rawTimer || {}) };
  const enabled = timer.enabled !== false;
  const activated = Boolean(timer.activated && Number.isFinite(Number(timer.expiresAt)));
  const durationDays = Math.max(0, Number(timer.durationDays) || 0);
  const activatedAt = Number.isFinite(Number(timer.activatedAt)) ? Number(timer.activatedAt) : null;
  const expiresAt = Number.isFinite(Number(timer.expiresAt)) ? Number(timer.expiresAt) : null;

  if (!enabled) {
    return {
      enabled: false,
      activated,
      active: true,
      expired: false,
      notActivated: false,
      durationDays,
      activatedAt,
      expiresAt,
      activatedDateDisplay: activatedAt ? formatDateTimeDisplay(activatedAt) : "--",
      expiryDateDisplay: "Timer Protection Disabled",
      remainingMs: null,
      remainingDays: null,
      remainingHours: null,
      remainingDaysCeil: null,
      remainingDisplay: "Unlimited (Timer Disabled)",
      statusLabel: "Active",
      presetDays: PRESET_TIMER_DAYS
    };
  }

  if (!activated || !expiresAt) {
    return {
      enabled: true,
      activated: false,
      active: false,
      expired: true,
      notActivated: true,
      durationDays: 0,
      activatedAt: null,
      expiresAt: null,
      activatedDateDisplay: "Not Activated",
      expiryDateDisplay: "Not Activated",
      remainingMs: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "0 Days Remaining",
      statusLabel: "Expired",
      presetDays: PRESET_TIMER_DAYS
    };
  }

  const remainingMs = Math.max(0, expiresAt - now);
  if (remainingMs <= 0) {
    return {
      enabled: true,
      activated: true,
      active: false,
      expired: true,
      notActivated: false,
      durationDays,
      activatedAt,
      expiresAt,
      activatedDateDisplay: formatDateTimeDisplay(activatedAt),
      expiryDateDisplay: formatDateTimeDisplay(expiresAt),
      remainingMs: 0,
      remainingDays: 0,
      remainingHours: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "0 Days Remaining",
      statusLabel: "Expired",
      presetDays: PRESET_TIMER_DAYS
    };
  }

  const remainingDays = Math.floor(remainingMs / DAY_MS);
  const remainingHours = Math.floor((remainingMs % DAY_MS) / (60 * 60 * 1000));
  const remainingDaysCeil = Math.ceil(remainingMs / DAY_MS);
  const dayWord = remainingDays === 1 ? "Day" : "Days";
  const remainingDisplay =
    remainingDays > 0
      ? `${remainingDays} ${dayWord}, ${remainingHours}h Remaining`
      : `< 1 Day (${Math.max(1, remainingHours)}h Remaining)`;

  return {
    enabled: true,
    activated: true,
    active: true,
    expired: false,
    notActivated: false,
    durationDays,
    activatedAt,
    expiresAt,
    activatedDateDisplay: formatDateTimeDisplay(activatedAt),
    expiryDateDisplay: formatDateTimeDisplay(expiresAt),
    remainingMs,
    remainingDays,
    remainingHours,
    remainingDaysCeil,
    remainingDisplay,
    statusLabel: "Active",
    presetDays: PRESET_TIMER_DAYS
  };
}

async function getRawTimer() {
  const res = await chrome.storage.local.get(["nandTimer"]);
  return { ...DEFAULT_TIMER, ...(res.nandTimer || {}) };
}

function getInstalledExtensionVersion() {
  try {
    return String(chrome.runtime?.getManifest?.()?.version || "1.8.9").trim();
  } catch (_) {
    return "1.8.9";
  }
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

async function getOrCreateDeviceId() {
  const res = await chrome.storage.local.get(["nandDeviceId"]);
  const existing = String(res.nandDeviceId || "").trim();
  if (existing && existing.length >= 12) {
    return existing;
  }
  const randomHex = generateRandomHex(12).toUpperCase();
  const deviceId = `NAND-${randomHex.slice(0, 8)}-${randomHex.slice(8, 16)}-${randomHex.slice(16, 24)}`;
  await chrome.storage.local.set({ nandDeviceId: deviceId });
  return deviceId;
}

function parseServerTimestamp(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? val * 1000 : val;
  }
  const num = Number(val);
  if (Number.isFinite(num) && num > 1000000) {
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function mapLicenseApiError(rawCode, fallbackMsg = "") {
  const code = String(rawCode || "").trim().toUpperCase();
  switch (code) {
    case "CODE_OR_DEVICE_ID_MISSING":
      return {
        code: "CODE_OR_DEVICE_ID_MISSING",
        message: "Please enter a valid Activation Code."
      };
    case "INVALID_ACTIVATION_CODE":
      return {
        code: "INVALID_ACTIVATION_CODE",
        message: "Invalid Activation Code. Please verify your code with the Administrator."
      };
    case "DEVICE_MISMATCH":
    case "DEVICE_ALREADY_BOUND":
    case "ALREADY_BOUND":
    case "BOUND_TO_OTHER_DEVICE":
      return {
        code: "DEVICE_MISMATCH",
        message: "This Activation Code is already bound to another device."
      };
    case "LICENSE_REVOKED":
    case "REVOKED":
      return {
        code: "LICENSE_REVOKED",
        message: "This license has been revoked by the Administrator."
      };
    case "LICENSE_EXPIRED":
    case "EXPIRED":
      return {
        code: "LICENSE_EXPIRED",
        message: "License has expired. Please renew your Activation Code."
      };
    case "API_TIMEOUT":
      return {
        code: "API_TIMEOUT",
        message: "License server request timed out. Existing automation data was preserved safely."
      };
    case "OFFLINE_OR_NETWORK_ERROR":
      return {
        code: "OFFLINE_OR_NETWORK_ERROR",
        message: "Unable to reach the license server (offline or network unavailable). Existing automation data was preserved."
      };
    case "RELEASE_UNAVAILABLE":
    case "NO_RELEASE_FOUND":
    case "UPDATE_NOT_AVAILABLE":
      return {
        code,
        message: "Authorized update release ZIP is currently not available on Google Drive."
      };
    case "INVALID_ZIP_FILE":
      return {
        code: "INVALID_ZIP_FILE",
        message: "Downloaded update file failed ZIP integrity verification. Existing extension and data remain untouched."
      };
    case "ADMIN_AUTHENTICATION_FAILED":
      return {
        code: "ADMIN_AUTHENTICATION_FAILED",
        message: "Server action requires Admin Portal authentication."
      };
    default:
      return {
        code: code || "LICENSE_SERVER_ERROR",
        message: fallbackMsg || (code ? `Server returned error: ${code}` : "License server request failed.")
      };
  }
}

async function callAppsScriptApi(action, payload = {}, { method = "POST", timeoutMs = API_REQUEST_TIMEOUT_MS } = {}) {
  if (!PUBLIC_UPDATE_ACTIONS.has(String(action || "").toLowerCase())) {
    throw new Error("Activation and administrator API actions are disabled in this build.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(3000, Number(timeoutMs) || API_REQUEST_TIMEOUT_MS));
  const currentVersion = getInstalledExtensionVersion();

  try {
    let url = API_BASE_URL;
    const fetchOpts = {
      method: method === "GET" ? "GET" : "POST",
      redirect: "follow",
      cache: "no-store",
      signal: controller.signal
    };

    if (fetchOpts.method === "GET") {
      const qs = new URLSearchParams({ action: String(action || "info"), currentVersion });
      for (const [k, v] of Object.entries(payload || {})) {
        if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
      }
      url = `${API_BASE_URL}?${qs.toString()}`;
    } else {
      fetchOpts.headers = { "Content-Type": "application/json" };
      fetchOpts.body = JSON.stringify({
        action: String(action || ""),
        currentVersion,
        ...payload
      });
    }

    const response = await fetch(url, fetchOpts);
    const rawText = await response.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch (_) {
      const err = new Error("Unexpected non-JSON response from license server.");
      err.code = "INVALID_SERVER_RESPONSE";
      err.isNetworkOrFormat = true;
      throw err;
    }

    if (!response.ok || !parsed || typeof parsed !== "object") {
      const mapped = mapLicenseApiError(parsed?.error || `HTTP_${response.status}`, parsed?.message);
      const err = new Error(mapped.message);
      err.code = mapped.code;
      err.serverPayload = parsed;
      throw err;
    }

    return parsed;
  } catch (err) {
    if (err?.name === "AbortError") {
      const tErr = new Error(mapLicenseApiError("API_TIMEOUT").message);
      tErr.code = "API_TIMEOUT";
      tErr.isOfflineOrTimeout = true;
      throw tErr;
    }
    if (err?.code) throw err;
    const nErr = new Error(mapLicenseApiError("OFFLINE_OR_NETWORK_ERROR", err?.message).message);
    nErr.code = "OFFLINE_OR_NETWORK_ERROR";
    nErr.isOfflineOrTimeout = true;
    throw nErr;
  } finally {
    clearTimeout(timer);
  }
}

function buildUpdatedLicenseRecord(prevLicense, serverResp, activationCode, deviceId, now = Date.now()) {
  const base = { ...DEFAULT_LICENSE, ...(prevLicense || {}) };
  const errCodeRaw = String(serverResp?.error || serverResp?.status || "").trim().toUpperCase();
  const isRevoked = Boolean(
    serverResp?.revoked === true ||
      errCodeRaw === "REVOKED" ||
      errCodeRaw === "LICENSE_REVOKED" ||
      String(serverResp?.licenseStatus || "").toUpperCase() === "REVOKED"
  );
  const isDeviceMismatch = Boolean(
    serverResp?.deviceMismatch === true ||
      errCodeRaw === "DEVICE_MISMATCH" ||
      errCodeRaw === "DEVICE_ALREADY_BOUND" ||
      errCodeRaw === "ALREADY_BOUND" ||
      (serverResp?.boundDeviceId && String(serverResp.boundDeviceId).trim() !== deviceId)
  );
  const isExplicitExpired = Boolean(
    serverResp?.expired === true ||
      errCodeRaw === "EXPIRED" ||
      errCodeRaw === "LICENSE_EXPIRED" ||
      String(serverResp?.licenseStatus || "").toUpperCase() === "EXPIRED"
  );
  const isInvalidCode = errCodeRaw === "INVALID_ACTIVATION_CODE" || errCodeRaw === "CODE_OR_DEVICE_ID_MISSING";

  const serverTimeMs = parseServerTimestamp(serverResp?.serverTime || serverResp?.timestamp) || now;
  const durationDays = Math.max(0, Number(serverResp?.durationDays ?? serverResp?.days ?? base.durationDays) || 0);
  const graceRaw = serverResp?.offlineGraceDays ?? serverResp?.gracePeriodDays ?? serverResp?.graceDays ?? base.offlineGraceDays;
  const offlineGraceDays = Math.max(0, Number.isFinite(Number(graceRaw)) ? Number(graceRaw) : DEFAULT_OFFLINE_GRACE_DAYS);

  const serverExpiresAt = parseServerTimestamp(
    serverResp?.expiresAt ?? serverResp?.expiryDate ?? serverResp?.expiry ?? serverResp?.validUntil
  );
  const serverRemainingDays = Number(serverResp?.remainingDays);
  const computedExpiresAt =
    serverExpiresAt ||
    (Number.isFinite(serverRemainingDays) && serverRemainingDays > 0
      ? serverTimeMs + serverRemainingDays * DAY_MS
      : serverResp?.valid === true && durationDays > 0 && !base.expiresAt
      ? serverTimeMs + durationDays * DAY_MS
      : base.expiresAt);

  const serverSaysValid = Boolean(
    serverResp?.success !== false &&
      serverResp?.valid === true &&
      !isRevoked &&
      !isDeviceMismatch &&
      !isExplicitExpired &&
      !isInvalidCode
  );

  const activatedAt =
    parseServerTimestamp(serverResp?.activatedAt) ||
    base.activatedAt ||
    (serverSaysValid ? serverTimeMs : null);

  const nextMaxClock = Math.max(base.maxObservedClockMs || 0, now, serverTimeMs);
  const mappedErr = !serverSaysValid ? mapLicenseApiError(errCodeRaw, serverResp?.message) : { code: "", message: "" };

  return {
    ...base,
    activationCode: String(activationCode || base.activationCode || "").trim(),
    deviceId: String(deviceId || base.deviceId || "").trim(),
    activated: serverSaysValid || (base.activated && !isInvalidCode),
    valid: serverSaysValid,
    revoked: isRevoked,
    expired: isExplicitExpired || (Boolean(computedExpiresAt) && serverTimeMs >= computedExpiresAt),
    deviceMismatch: isDeviceMismatch,
    status: isRevoked
      ? "REVOKED"
      : isDeviceMismatch
      ? "DEVICE_MISMATCH"
      : isExplicitExpired || (Boolean(computedExpiresAt) && serverTimeMs >= computedExpiresAt)
      ? "EXPIRED"
      : isInvalidCode
      ? "INVALID"
      : serverSaysValid
      ? "ACTIVE"
      : "BLOCKED",
    durationDays,
    remainingDays: Number.isFinite(serverRemainingDays) ? Math.max(0, serverRemainingDays) : base.remainingDays || 0,
    offlineGraceDays,
    activatedAt,
    expiresAt: computedExpiresAt || null,
    serverTimeMs,
    lastServerVerifiedAt: serverTimeMs,
    maxObservedClockMs: nextMaxClock,
    requiresOnlineRevalidation: false,
    lastErrorCode: mappedErr.code,
    lastErrorMessage: mappedErr.message,
    serverAppName: String(serverResp?.app || base.serverAppName || EXTENSION_OFFICIAL_NAME),
    serverStatus: "ONLINE",
    updatedAt: new Date(now).toISOString()
  };
}

function evaluateLicenseStatus(rawLicense, deviceId, settings, updateStatus = null, now = Date.now()) {
  return {
    activationCodeMasked: "",
    hasActivationCode: false,
    deviceId: "",
    offlineGraceDays: 0,
    activatedAt: null,
    expiresAt: null,
    activatedDateDisplay: "--",
    expiryDateDisplay: "No activation required",
    lastServerVerifiedAt: null,
    lastVerifiedDisplay: "Not required",
    clockTampered: false,
    requiresOnlineRevalidation: false,
    belowMinVersion: false,
    minimumVersion: "",
    serverStatus: "NOT_USED",
    allowed: true,
    active: true,
    expired: false,
    revoked: false,
    notActivated: false,
    withinOfflineGrace: false,
    status: "FREE",
    statusLabel: "Free use",
    code: "",
    title: "",
    message: "",
    remainingMs: null,
    remainingDays: null,
    remainingHours: null,
    remainingDaysCeil: null,
    remainingDisplay: "No activation required"
  };

  // Legacy license evaluation is intentionally unreachable after activation removal.
  const lic = { ...DEFAULT_LICENSE, ...(rawLicense || {}) };
  const installedVersion = getInstalledExtensionVersion();
  const minVer = String(updateStatus?.minimumVersion || "").trim();
  const belowMinVersion = Boolean(minVer && compareSemver(installedVersion, minVer) < 0);

  const graceDays = Math.max(0, Number.isFinite(Number(lic.offlineGraceDays)) ? Number(lic.offlineGraceDays) : DEFAULT_OFFLINE_GRACE_DAYS);
  const maxObservedClock = Math.max(Number(lic.maxObservedClockMs) || 0, Number(lic.lastServerVerifiedAt) || 0);
  const clockTampered = Boolean(maxObservedClock > 0 && now + 60000 < maxObservedClock);
  const effectiveNow = Math.max(now, maxObservedClock);
  const expiresAt = Number.isFinite(Number(lic.expiresAt)) && Number(lic.expiresAt) > 0 ? Number(lic.expiresAt) : null;
  const lastVerifiedAt =
    Number.isFinite(Number(lic.lastServerVerifiedAt)) && Number(lic.lastServerVerifiedAt) > 0
      ? Number(lic.lastServerVerifiedAt)
      : null;

  const base = {
    activationCodeMasked: lic.activationCode
      ? lic.activationCode.length > 6
        ? `${lic.activationCode.slice(0, 3)}••••${lic.activationCode.slice(-3)}`
        : "••••"
      : "",
    hasActivationCode: Boolean(lic.activationCode),
    deviceId: String(deviceId || lic.deviceId || ""),
    offlineGraceDays: graceDays,
    activatedAt: lic.activatedAt || null,
    expiresAt,
    activatedDateDisplay: lic.activatedAt ? formatDateTimeDisplay(lic.activatedAt) : "--",
    expiryDateDisplay: expiresAt ? formatDateTimeDisplay(expiresAt) : "--",
    lastServerVerifiedAt: lastVerifiedAt,
    lastVerifiedDisplay: lastVerifiedAt ? formatDateTimeDisplay(lastVerifiedAt) : "Never",
    clockTampered,
    requiresOnlineRevalidation: Boolean(lic.requiresOnlineRevalidation),
    belowMinVersion,
    minimumVersion: minVer,
    serverStatus: lic.serverStatus || "UNKNOWN"
  };

  if (belowMinVersion) {
    return {
      ...base,
      allowed: false,
      active: false,
      expired: true,
      revoked: Boolean(lic.revoked),
      notActivated: !lic.activated,
      status: "UPDATE_REQUIRED",
      statusLabel: "Update Required",
      code: "MINIMUM_VERSION_REQUIRED",
      title: "Extension Update Required",
      message: `Minimum supported version is v${minVer} (installed v${installedVersion}). Please download and install the latest update.`,
      remainingMs: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "Update Required"
    };
  }

  if (!lic.activated || !lic.activationCode) {
    return {
      ...base,
      allowed: false,
      active: false,
      expired: true,
      revoked: false,
      notActivated: true,
      status: "NOT_ACTIVATED",
      statusLabel: "Not Activated",
      code: lic.lastErrorCode || "LICENSE_NOT_ACTIVATED",
      title: "License Activation Required",
      message: lic.lastErrorMessage || "Enter an Activation Code to activate Auto-NCD on this device.",
      remainingMs: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "Not Activated"
    };
  }

  if (lic.deviceMismatch || (lic.deviceId && deviceId && lic.deviceId !== deviceId)) {
    return {
      ...base,
      allowed: false,
      active: false,
      expired: true,
      revoked: false,
      notActivated: false,
      status: "DEVICE_MISMATCH",
      statusLabel: "Device Mismatch",
      code: "DEVICE_MISMATCH",
      title: "Device Binding Mismatch",
      message: lic.lastErrorMessage || "This Activation Code is bound to another device.",
      remainingMs: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "Blocked (Device Mismatch)"
    };
  }

  if (lic.revoked) {
    return {
      ...base,
      allowed: false,
      active: false,
      expired: true,
      revoked: true,
      notActivated: false,
      status: "REVOKED",
      statusLabel: "Revoked",
      code: "LICENSE_REVOKED",
      title: "License Revoked",
      message: lic.lastErrorMessage || "This license has been revoked by the Administrator.",
      remainingMs: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "Revoked"
    };
  }

  const remainingMs = expiresAt ? Math.max(0, expiresAt - effectiveNow) : lic.remainingDays > 0 ? lic.remainingDays * DAY_MS : 0;
  if (lic.expired || (expiresAt && remainingMs <= 0) || (!expiresAt && !lic.valid)) {
    return {
      ...base,
      allowed: false,
      active: false,
      expired: true,
      revoked: false,
      notActivated: false,
      status: "EXPIRED",
      statusLabel: "Expired",
      code: lic.lastErrorCode || "LICENSE_EXPIRED",
      title: "License Expired",
      message: lic.lastErrorMessage || "Your license has expired. Enter a renewed Activation Code.",
      remainingMs: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "0 Days Remaining"
    };
  }

  if (clockTampered) {
    return {
      ...base,
      allowed: false,
      active: false,
      expired: true,
      revoked: false,
      notActivated: false,
      status: "CLOCK_TAMPERED",
      statusLabel: "Verify Online",
      code: "CLOCK_TAMPER_DETECTED",
      title: "Online License Verification Required",
      message: "System clock change detected. Reconnect to the internet and verify your license with the server.",
      remainingMs: 0,
      remainingDaysCeil: 0,
      remainingDisplay: "Verification Required"
    };
  }

  if (lic.requiresOnlineRevalidation) {
    const graceDeadline = lastVerifiedAt ? Math.min(expiresAt || Infinity, lastVerifiedAt + graceDays * DAY_MS) : 0;
    const graceRemainingMs = Math.max(0, graceDeadline - effectiveNow);
    if (graceDays <= 0 || !lastVerifiedAt || graceRemainingMs <= 0) {
      return {
        ...base,
        allowed: false,
        active: false,
        expired: true,
        revoked: false,
        notActivated: false,
        status: "OFFLINE_BLOCKED",
        statusLabel: "Offline Blocked",
        code: "OFFLINE_VERIFICATION_REQUIRED",
        title: "Online Verification Required",
        message:
          graceDays <= 0
            ? "Internet connection required to verify license (offline grace period is 0 days)."
            : "Offline grace period has expired. Reconnect to the internet to revalidate your license.",
        remainingMs: 0,
        remainingDaysCeil: 0,
        remainingDisplay: "Offline Grace Expired"
      };
    }

    const gDays = Math.ceil(graceRemainingMs / DAY_MS);
    const remDays = Math.floor(remainingMs / DAY_MS);
    const remHours = Math.floor((remainingMs % DAY_MS) / (60 * 60 * 1000));
    return {
      ...base,
      allowed: true,
      active: true,
      expired: false,
      revoked: false,
      notActivated: false,
      withinOfflineGrace: true,
      graceRemainingDaysCeil: gDays,
      status: "OFFLINE_GRACE",
      statusLabel: `Offline Grace (${gDays}d)`,
      code: "",
      title: "",
      message: "",
      remainingMs,
      remainingDays: remDays,
      remainingHours: remHours,
      remainingDaysCeil: Math.ceil(remainingMs / DAY_MS),
      remainingDisplay: `${remDays}d ${remHours}h (Grace: ${gDays}d)`
    };
  }

  const remainingDays = Math.floor(remainingMs / DAY_MS);
  const remainingHours = Math.floor((remainingMs % DAY_MS) / (60 * 60 * 1000));
  const remainingDaysCeil = Math.ceil(remainingMs / DAY_MS);
  const dayWord = remainingDays === 1 ? "Day" : "Days";
  const remainingDisplay = !expiresAt
    ? "Active (Verified)"
    : remainingDays > 0
    ? `${remainingDays} ${dayWord}, ${remainingHours}h Remaining`
    : `< 1 Day (${Math.max(1, remainingHours)}h Remaining)`;

  return {
    ...base,
    allowed: true,
    active: true,
    expired: false,
    revoked: false,
    notActivated: false,
    withinOfflineGrace: false,
    status: "ACTIVE",
    statusLabel: "Active",
    code: "",
    title: "",
    message: "",
    remainingMs,
    remainingDays,
    remainingHours,
    remainingDaysCeil,
    remainingDisplay
  };
}

async function getRawLicenseAndUpdate() {
  const res = await chrome.storage.local.get(["nandUpdateStatus"]);
  const license = { ...DEFAULT_LICENSE };
  const updateStatus = {
    ...DEFAULT_UPDATE_STATUS,
    currentVersion: getInstalledExtensionVersion(),
    ...(res.nandUpdateStatus || {})
  };
  return { deviceId: "", license, updateStatus };
}

async function recordMonotonicClockIfSafe(rawLicense, now = Date.now()) {
  if (!rawLicense || !rawLicense.activated) return rawLicense;
  const prevMax = Number(rawLicense.maxObservedClockMs) || 0;
  if (now > prevMax + 60000) {
    const next = { ...rawLicense, maxObservedClockMs: now };
    await chrome.storage.local.set({ nandLicense: next });
    return next;
  }
  return rawLicense;
}

async function activateLicenseOnline(rawCode) {
  const activationCode = String(rawCode || "").trim();
  if (!activationCode) {
    throw Object.assign(new Error("Please enter an Activation Code."), { code: "CODE_OR_DEVICE_ID_MISSING" });
  }
  const deviceId = await getOrCreateDeviceId();
  const [{ license: prevLicense }, obWrap] = await Promise.all([
    getRawLicenseAndUpdate(),
    chrome.storage.local.get(["nandActivationOnboarding"])
  ]);
  const prevOnboarding = normalizeActivationOnboarding(obWrap.nandActivationOnboarding);
  const now = Date.now();

  const serverResp = await callAppsScriptApi("activate", {
    activationCode,
    code: activationCode,
    deviceId
  });

  const nextLicense = buildUpdatedLicenseRecord(prevLicense, serverResp, activationCode, deviceId, now);
  if (!nextLicense.valid || nextLicense.revoked || nextLicense.deviceMismatch || nextLicense.expired) {
    if (prevLicense.activated && prevLicense.activationCode === activationCode) {
      await chrome.storage.local.set({ nandLicense: nextLicense });
    }
    const err = new Error(nextLicense.lastErrorMessage || "Activation failed.");
    err.code = nextLicense.lastErrorCode || "ACTIVATION_FAILED";
    throw err;
  }

  // Open Automation Settings ONCE only on genuine first activation (or after activation reset / new device bind).
  // Browser restarts, extension reloads, version updates, or renewals must NEVER reopen it automatically.
  const isNewDeviceBind = Boolean(prevLicense.deviceId && prevLicense.deviceId !== deviceId);
  const isFirstActivation = Boolean(!prevOnboarding.firstActivationCompleted || !prevLicense.activated || isNewDeviceBind);
  const nextOnboarding = isFirstActivation
    ? {
        ...DEFAULT_ACTIVATION_ONBOARDING,
        firstActivationCompleted: false,
        pendingOpenAutomationSettings: true,
        activatedAt: new Date(now).toISOString(),
        consumedAt: null
      }
    : prevOnboarding;

  await chrome.storage.local.set({
    nandLicense: nextLicense,
    nandActivationOnboarding: nextOnboarding
  });
  await appendLog({
    level: "success",
    stage: "License Activation",
    message: `License activated online for Device ${deviceId}. Expiry: ${nextLicense.expiresAt ? formatDateTimeDisplay(nextLicense.expiresAt) : "Verified"}.`
  });

  const state = await getLightState();
  if (
    state.lastError &&
    /LICENSE|ACTIVATION|OFFLINE_VERIFICATION|AUTOMATION_ACCESS_EXPIRED/i.test(String(state.lastError))
  ) {
    await saveState({ lastError: null, currentAction: "License verified — ready" });
  }

  return {
    license: nextLicense,
    serverResp,
    firstActivation: isFirstActivation,
    activationOnboarding: nextOnboarding
  };
}

async function verifyLicenseOnline({ checkExpiryToo = true } = {}) {
  const { deviceId, license: prevLicense, updateStatus } = await getRawLicenseAndUpdate();
  if (!prevLicense.activationCode) {
    return {
      verified: false,
      offline: false,
      license: prevLicense,
      licenseStatus: evaluateLicenseStatus(prevLicense, deviceId, null, updateStatus)
    };
  }

  const now = Date.now();
  try {
    let verifyResp = await callAppsScriptApi("verify", {
      activationCode: prevLicense.activationCode,
      code: prevLicense.activationCode,
      deviceId
    });

    if (checkExpiryToo && verifyResp?.valid === true) {
      try {
        const expResp = await callAppsScriptApi("expiry", {
          activationCode: prevLicense.activationCode,
          code: prevLicense.activationCode,
          deviceId
        });
        if (expResp && typeof expResp === "object") {
          verifyResp = { ...verifyResp, ...expResp };
        }
      } catch (_) {}
    }

    const nextLicense = buildUpdatedLicenseRecord(prevLicense, verifyResp, prevLicense.activationCode, deviceId, now);
    await chrome.storage.local.set({ nandLicense: nextLicense });
    const licenseStatus = evaluateLicenseStatus(nextLicense, deviceId, null, updateStatus, now);

    if (!licenseStatus.allowed) {
      const state = await getLightState();
      if (state.status === "running" || state.status === "awaiting_operator") {
        await notifyTabsOfExpiryIfRunning(state, { expired: true }, licenseStatus);
      }
    }
    return { verified: licenseStatus.allowed, offline: false, license: nextLicense, licenseStatus };
  } catch (err) {
    if (err?.isOfflineOrTimeout || err?.isNetworkOrFormat || err?.code === "API_TIMEOUT" || err?.code === "OFFLINE_OR_NETWORK_ERROR") {
      // Never corrupt Excel/settings/progress on temporary API failure; update offline revalidation flag cleanly
      const offlineLic = {
        ...prevLicense,
        requiresOnlineRevalidation: true,
        lastOfflineAttemptAt: now,
        maxObservedClockMs: Math.max(prevLicense.maxObservedClockMs || 0, now),
        serverStatus: "OFFLINE",
        lastErrorCode: err.code || "OFFLINE_OR_NETWORK_ERROR",
        lastErrorMessage: err.message
      };
      await chrome.storage.local.set({ nandLicense: offlineLic });
      return {
        verified: false,
        offline: true,
        error: err,
        license: offlineLic,
        licenseStatus: evaluateLicenseStatus(offlineLic, deviceId, null, updateStatus, now)
      };
    }
    throw err;
  }
}

async function checkForExtensionUpdatesOnline() {
  const currentVersion = getInstalledExtensionVersion();
  const { updateStatus: prevUpdate } = await getRawLicenseAndUpdate();
  const now = Date.now();
  try {
    let infoResp = null;
    try {
      infoResp = await callAppsScriptApi("info", {}, { method: "GET", timeoutMs: 10000 });
    } catch (_) {}

    let versionResp = null;
    try {
      versionResp = await callAppsScriptApi("version", { currentVersion }, { method: "GET", timeoutMs: 10000 });
    } catch (_) {}

    const updateResp = await callAppsScriptApi("update", { currentVersion }, { method: "POST", timeoutMs: API_REQUEST_TIMEOUT_MS });
    const latestVersion = String(updateResp?.latestVersion || versionResp?.latestVersion || prevUpdate.latestVersion || currentVersion).trim();
    const minimumVersion = String(updateResp?.minimumVersion || prevUpdate.minimumVersion || "").trim();
    const semverNewer = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);
    const updateAvailable = Boolean(semverNewer || updateResp?.updateAvailable === true);

    const nextUpdate = {
      currentVersion,
      latestVersion,
      minimumVersion,
      updateAvailable,
      releaseAvailable: Boolean(updateResp?.releaseAvailable ?? updateAvailable),
      releaseNotes: String(updateResp?.releaseNotes || "").trim(),
      serverStatus: String(infoResp?.serverStatus || "ONLINE"),
      lastCheckedAt: now,
      lastErrorCode: "",
      lastErrorMessage: ""
    };
    await chrome.storage.local.set({ nandUpdateStatus: nextUpdate });
    return nextUpdate;
  } catch (err) {
    const nextErrUpdate = {
      ...prevUpdate,
      currentVersion,
      serverStatus: err?.isOfflineOrTimeout ? "OFFLINE" : "ERROR",
      lastCheckedAt: now,
      lastErrorCode: err?.code || "UPDATE_CHECK_FAILED",
      lastErrorMessage: err?.message || "Failed to check for updates."
    };
    await chrome.storage.local.set({ nandUpdateStatus: nextErrUpdate });
    throw err;
  }
}

function uint8ArrayToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8Array(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function verifyZipPackageBytes(zipBytes) {
  if (!(zipBytes instanceof Uint8Array) || zipBytes.length < 22) {
    throw Object.assign(new Error(mapLicenseApiError("INVALID_ZIP_FILE").message), { code: "INVALID_ZIP_FILE" });
  }
  // Check PK\x03\x04 local file header
  if (zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b || zipBytes[2] !== 0x03 || zipBytes[3] !== 0x04) {
    throw Object.assign(new Error(mapLicenseApiError("INVALID_ZIP_FILE").message), { code: "INVALID_ZIP_FILE" });
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // Locate End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBytes.length - 65557);
  for (let i = zipBytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw Object.assign(new Error("Downloaded ZIP is missing End of Central Directory record."), { code: "INVALID_ZIP_FILE" });
  }

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  let offset = view.getUint32(eocdOffset + 16, true);
  const textDecoder = new TextDecoder();
  let manifestEntry = null;

  for (let i = 0; i < cdEntries && offset + 46 <= eocdOffset; i++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const name = textDecoder.decode(zipBytes.subarray(offset + 46, offset + 46 + nameLen));
    if (name === "manifest.json") {
      manifestEntry = { method, compSize, localHeaderOffset };
      break;
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }

  if (!manifestEntry) {
    throw Object.assign(new Error("Downloaded ZIP does not contain root manifest.json."), { code: "INVALID_ZIP_FILE" });
  }

  const lfh = manifestEntry.localHeaderOffset;
  if (lfh + 30 > zipBytes.length || view.getUint32(lfh, true) !== 0x04034b50) {
    throw Object.assign(new Error("Corrupt ZIP local file header for manifest.json."), { code: "INVALID_ZIP_FILE" });
  }
  const lfhNameLen = view.getUint16(lfh + 26, true);
  const lfhExtraLen = view.getUint16(lfh + 28, true);
  const dataStart = lfh + 30 + lfhNameLen + lfhExtraLen;
  const compBytes = zipBytes.subarray(dataStart, dataStart + manifestEntry.compSize);

  let manifestText = "";
  if (manifestEntry.method === 0) {
    manifestText = textDecoder.decode(compBytes);
  } else if (manifestEntry.method === 8 && typeof DecompressionStream === "function") {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(compBytes);
    writer.close();
    const outBuf = await new Response(ds.readable).arrayBuffer();
    manifestText = textDecoder.decode(new Uint8Array(outBuf));
  } else {
    throw Object.assign(new Error("Unsupported ZIP compression method for manifest verification."), { code: "INVALID_ZIP_FILE" });
  }

  let parsedManifest = null;
  try {
    parsedManifest = JSON.parse(manifestText);
  } catch (_) {
    throw Object.assign(new Error("Downloaded ZIP contains invalid manifest.json."), { code: "INVALID_ZIP_FILE" });
  }
  if (parsedManifest?.manifest_version !== 3 || !parsedManifest?.version) {
    throw Object.assign(new Error("Downloaded extension ZIP is not a valid Manifest V3 package."), { code: "INVALID_ZIP_FILE" });
  }

  return {
    manifestVersion: parsedManifest.manifest_version,
    version: String(parsedManifest.version).trim(),
    name: String(parsedManifest.name || EXTENSION_OFFICIAL_NAME)
  };
}

async function downloadAndVerifyReleaseZip() {
  const { updateStatus } = await getRawLicenseAndUpdate();
  const releaseResp = await callAppsScriptApi("release", {
    currentVersion: getInstalledExtensionVersion()
  });

  if (releaseResp?.authorized === false || releaseResp?.success === false) {
    const mapped = mapLicenseApiError(releaseResp?.error || "UNAUTHORIZED_RELEASE", releaseResp?.message);
    throw Object.assign(new Error(mapped.message), { code: mapped.code });
  }

  let zipBytes = null;
  const inlineB64 = releaseResp?.zipBase64 || releaseResp?.fileBase64 || releaseResp?.contentBase64 || "";
  if (inlineB64) {
    zipBytes = base64ToUint8Array(inlineB64);
  } else {
    const fileId = String(releaseResp?.fileId || releaseResp?.driveFileId || "").trim();
    const rawUrl = String(
      releaseResp?.downloadUrl ||
        releaseResp?.url ||
        releaseResp?.driveUrl ||
        releaseResp?.fileUrl ||
        (fileId ? `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}` : "")
    ).trim();
    if (!rawUrl) {
      throw Object.assign(new Error(mapLicenseApiError("RELEASE_UNAVAILABLE").message), {
        code: "RELEASE_UNAVAILABLE"
      });
    }

    const dlResp = await fetch(rawUrl, { redirect: "follow", cache: "no-store" });
    if (!dlResp.ok) {
      throw Object.assign(new Error(`Failed to download update ZIP (HTTP ${dlResp.status}).`), {
        code: "UPDATE_DOWNLOAD_FAILED"
      });
    }
    zipBytes = new Uint8Array(await dlResp.arrayBuffer());
  }

  const verifiedManifest = await verifyZipPackageBytes(zipBytes);
  const expectedVer = String(releaseResp?.version || updateStatus?.latestVersion || verifiedManifest.version).trim();
  const safeVersion = verifiedManifest.version || expectedVer || getInstalledExtensionVersion();
  const fileName = `Auto-NCD v${safeVersion}.zip`;

  await appendLog({
    level: "success",
    stage: "Extension Update",
    message: `Verified authorized release ZIP ${fileName} (MV${verifiedManifest.manifestVersion}, ${zipBytes.length} bytes).`
  });

  return {
    fileName,
    version: safeVersion,
    manifestVersion: verifiedManifest.manifestVersion,
    bytes: zipBytes.length,
    zipBase64: uint8ArrayToBase64(zipBytes),
    releaseNotes: String(releaseResp?.releaseNotes || updateStatus?.releaseNotes || "")
  };
}

function getAutomationAccessBlockReason(settings, timerStatus, licenseStatus = null) {
  if (settings && settings.automationEnabled === false) {
    return "Automation is disabled in local administrator settings.";
  }
  if (licenseStatus && !licenseStatus.allowed) {
    return licenseStatus.message || `${licenseStatus.title || EXPIRY_TITLE}.`;
  }
  if (timerStatus && timerStatus.expired) {
    return `${EXPIRY_TITLE}. ${EXPIRY_MESSAGE}`;
  }
  return null;
}

function buildEffectiveTimerStatus(timerStatus) {
  return timerStatus || evaluateTimerStatus(DEFAULT_TIMER);
}

function buildAccessStatus(settings, timerStatus, licenseStatus = null, updateStatus = null) {
  const automationDisabled = Boolean(settings && settings.automationEnabled === false);
  const licBlocked = Boolean(licenseStatus && !licenseStatus.allowed);
  const timerExpired = Boolean(timerStatus && timerStatus.expired);
  const blockReason = getAutomationAccessBlockReason(settings, timerStatus, licenseStatus);
  const effectiveTimer = buildEffectiveTimerStatus(timerStatus);

  return {
    allowed: !blockReason,
    reason: automationDisabled
      ? "AUTOMATION_DISABLED"
      : licBlocked
      ? licenseStatus.code || "LICENSE_INVALID"
      : timerExpired
      ? "TIMER_EXPIRED"
      : "",
    title: automationDisabled
      ? "Automation Disabled by Developer"
      : licBlocked
      ? licenseStatus.title || EXPIRY_TITLE
      : EXPIRY_TITLE,
    message: automationDisabled
      ? blockReason
      : licBlocked
      ? licenseStatus.message || EXPIRY_MESSAGE
      : timerExpired
      ? EXPIRY_MESSAGE
      : "",
    blockReason,
    timerExpired: licBlocked || timerExpired,
    automationEnabled: !automationDisabled,
    timerStatus: effectiveTimer,
    licenseStatus,
    updateStatus,
    deviceId: "",
    expiryTitle: EXPIRY_TITLE,
    expiryMessage: EXPIRY_MESSAGE
  };
}

async function notifyTabsOfExpiryIfRunning(state, timerStatus, licenseStatus = null) {
  const licenseBlocked = Boolean(licenseStatus && !licenseStatus.allowed);
  const timerBlocked = Boolean(timerStatus?.expired);
  const isBlocked = licenseBlocked || timerBlocked;
  if (!isBlocked) return;
  if (state.status !== "running" && state.status !== "awaiting_operator") return;
  const blockTitle = licenseBlocked ? licenseStatus.title || EXPIRY_TITLE : EXPIRY_TITLE;
  const blockMsg = licenseBlocked ? licenseStatus.message || EXPIRY_MESSAGE : EXPIRY_MESSAGE;
  const tabIds = new Set([state.activeTabId, state.membersTabId, state.screeningTabId].filter(Boolean));
  let delivered = false;
  for (const tid of tabIds) {
    try {
      await sendToTab(tid, {
        type: "TIMER_EXPIRED_SOFT_PAUSE",
        title: blockTitle,
        message: blockMsg
      });
      delivered = true;
    } catch (_) {}
  }
  if (!delivered) {
    // No reachable tab mid-submission -> pause safely right away while preserving exact progress
    const snapshot = buildPausedSnapshot(state, null, {
      pausedStatus: "paused",
      sectionLabel: state.currentStage,
      errorCode: licenseBlocked ? licenseStatus.code || "AUTOMATION_ACCESS_EXPIRED" : "AUTOMATION_TIMER_EXPIRED",
      errorMessage: `${blockTitle}. ${blockMsg}`,
      pendingAction: blockMsg
    });
    await saveState({
      status: "paused",
      awaitingNewScreeningTab: false,
      pendingOperatorTask: null,
      pausedSnapshot: snapshot,
      currentAction: `${blockTitle} — ${blockMsg}`,
      lastError: `[${licenseBlocked ? licenseStatus.code || "AUTOMATION_ACCESS_EXPIRED" : "AUTOMATION_TIMER_EXPIRED"}] ${blockTitle}. ${blockMsg}`
    });
  }
}

function normalizeSkipIdentityKey(val) {
  return String(val || "").trim().toUpperCase();
}

function getSkippedIdentityKeys(item) {
  const keys = [];
  const pid = normalizeSkipIdentityKey(item?.patientId);
  const st = normalizeSkipIdentityKey(item?.stableKey);
  const ek = normalizeSkipIdentityKey(item?.ekavachId);
  const fp = normalizeSkipIdentityKey(item?.fingerprint);
  if (pid) keys.push(pid);
  if (st && !keys.includes(st)) keys.push(st);
  if (ek && !keys.includes(ek)) keys.push(ek);
  if (fp && !keys.includes(fp)) keys.push(fp);
  return keys;
}

function isFillCbacSkipEntry(item) {
  return (
    item?.category === "fill_cbac" ||
    /\bfill\s*cbac\b/i.test(String(item?.reason || ""))
  );
}

function isDisabledExamineSkipEntry(item) {
  if (!item || isFillCbacSkipEntry(item)) return false;
  const cat = String(item?.category || "").trim();
  if (cat === "disabled_examine") return true;
  if (cat !== "") return false;
  // Legacy untagged entry migration: only accept if reason explicitly indicates disabled/inactive Examine button
  const reason = String(item?.reason || "");
  if (/not present|not rendered|previously processed|previously failed|fill\s*cbac/i.test(reason)) return false;
  return /\b(disabled|inactive|not clickable)\b/i.test(reason);
}

function countUniqueSkippedByPredicate(skippedList, predicate) {
  const seenKeys = new Set();
  let count = 0;
  for (const entry of Array.isArray(skippedList) ? skippedList : []) {
    if (!entry || !predicate(entry)) continue;
    const keys = getSkippedIdentityKeys(entry);
    if (keys.length === 0) continue;
    if (keys.some((k) => seenKeys.has(k))) continue;
    for (const k of keys) seenKeys.add(k);
    count += 1;
  }
  return count;
}

function deduplicateDisabledSkippedList(primaryList, fallbackSkippedList = []) {
  const uniqueEntries = [];
  const keyToIdx = new Map();
  const ingest = (entry) => {
    if (!entry || !isDisabledExamineSkipEntry(entry)) return;
    const keys = getSkippedIdentityKeys(entry);
    if (keys.length === 0) return;
    let existingIdx = -1;
    for (const k of keys) {
      if (keyToIdx.has(k)) {
        existingIdx = keyToIdx.get(k);
        break;
      }
    }
    if (existingIdx >= 0) {
      const prev = uniqueEntries[existingIdx];
      const merged = {
        ...prev,
        stableKey: prev.stableKey || normalizeSkipIdentityKey(entry.stableKey),
        ekavachId: prev.ekavachId || String(entry.ekavachId || "").trim(),
        fingerprint: prev.fingerprint || normalizeSkipIdentityKey(entry.fingerprint),
        category: "disabled_examine"
      };
      uniqueEntries[existingIdx] = merged;
      for (const k of getSkippedIdentityKeys(merged)) {
        keyToIdx.set(k, existingIdx);
      }
      return;
    }
    const idx = uniqueEntries.length;
    const clean = {
      patientId: String(entry.patientId || entry.ekavachId || entry.stableKey || entry.fingerprint || "").trim(),
      stableKey: normalizeSkipIdentityKey(entry.stableKey),
      ekavachId: String(entry.ekavachId || "").trim(),
      fingerprint: normalizeSkipIdentityKey(entry.fingerprint),
      category: "disabled_examine",
      reason: entry.reason || "Examine button is disabled/inactive",
      skippedAt: entry.skippedAt || new Date().toISOString()
    };
    uniqueEntries.push(clean);
    for (const k of getSkippedIdentityKeys(clean)) {
      keyToIdx.set(k, idx);
    }
  };
  for (const item of Array.isArray(primaryList) ? primaryList : []) ingest(item);
  for (const item of Array.isArray(fallbackSkippedList) ? fallbackSkippedList : []) ingest(item);
  return uniqueEntries;
}

async function getStorageData() {
  const data = await chrome.storage.local.get([
    "nandSettings",
    "nandState",
    "nandTimer",
    "nandLogs",
    "nandErrors",
    "nandCompletedIds",
    "nandSkippedIds",
    "nandDisabledSkippedIds",
    "nandEligibleIds",
    "nandDetectedIds",
    "nandNeedsAttention",
    "nandFailed",
    "nandPatientRecords",
    "nandExcelData",
    "nandMatchedIds",
    "nandUnmatched",
    "nandInvalid",
    "nandDiscrepancies",
    "nandConfirmationLogs"
  ]);

  const settings = deepMergeSettings(DEFAULT_SETTINGS, data.nandSettings || {});
  const state = { ...DEFAULT_STATE, ...(data.nandState || {}) };
  const logs = Array.isArray(data.nandLogs) ? data.nandLogs : [];
  const errors = Array.isArray(data.nandErrors) ? data.nandErrors : [];
  const confirmationLogs = Array.isArray(data.nandConfirmationLogs) ? data.nandConfirmationLogs : [];
  const completedIds = Array.isArray(data.nandCompletedIds) ? data.nandCompletedIds : [];
  const skippedIds = Array.isArray(data.nandSkippedIds) ? data.nandSkippedIds : [];
  const disabledSkippedIds = deduplicateDisabledSkippedList(data.nandDisabledSkippedIds, skippedIds);
  const eligibleIds = Array.isArray(data.nandEligibleIds) ? data.nandEligibleIds : [];
  const detectedIds = Array.isArray(data.nandDetectedIds) ? data.nandDetectedIds : [];
  const needsAttentionIds = Array.isArray(data.nandNeedsAttention) ? data.nandNeedsAttention : [];
  const failedIds = Array.isArray(data.nandFailed) ? data.nandFailed : [];
  const patientRecords =
    data.nandPatientRecords && typeof data.nandPatientRecords === "object" && !Array.isArray(data.nandPatientRecords)
      ? data.nandPatientRecords
      : {};
  const excelData =
    data.nandExcelData && typeof data.nandExcelData === "object" && !Array.isArray(data.nandExcelData)
      ? data.nandExcelData
      : null;
  const matchedIds = Array.isArray(data.nandMatchedIds) ? data.nandMatchedIds : [];
  const unmatchedIds = Array.isArray(data.nandUnmatched) ? data.nandUnmatched : [];
  const invalidIds = Array.isArray(data.nandInvalid) ? data.nandInvalid : [];
  const discrepancies = Array.isArray(data.nandDiscrepancies) ? data.nandDiscrepancies : [];

  state.completedCount = completedIds.length;
  const disabledSkippedCount = disabledSkippedIds.length;
  const fillCbacSkippedCount = countUniqueSkippedByPredicate(skippedIds, isFillCbacSkipEntry);
  state.disabledSkippedCount = disabledSkippedCount;
  state.fillCbacSkippedCount = fillCbacSkippedCount;
  state.skippedCount = disabledSkippedCount;
  state.needsAttentionCount = needsAttentionIds.length;
  state.disabledSectionsPatientCount = needsAttentionIds.filter((n) => n?.category === "disabled_sections").length;
  state.failedCount = failedIds.length;
  state.eligibleFoundCount = eligibleIds.length;
  state.currentlyLoadedCount = Math.max(0, Number(state.currentlyLoadedCount ?? state.portalTotalRows) || 0);
  state.totalDetectedCount = Math.max(detectedIds.length, state.currentlyLoadedCount);
  state.matchedCount = matchedIds.length;
  state.unmatchedCount = unmatchedIds.length;
  state.invalidDataCount = invalidIds.length;
  state.discrepancyCount = discrepancies.length;
  state.excelFileName = excelData?.fileName || "";
  state.excelTotalRecords = Number(excelData?.totalRows) || 0;
  state.excelValidRecords = Number(excelData?.validCount) || 0;
  state.excelInvalidRecords = Number(excelData?.invalidCount) || 0;

  const extraLic = await chrome.storage.local.get(["nandUpdateStatus"]);
  const updateStatus = {
    ...DEFAULT_UPDATE_STATUS,
    currentVersion: getInstalledExtensionVersion(),
    ...(extraLic.nandUpdateStatus || {})
  };
  const licenseStatus = evaluateLicenseStatus(null, "", settings, updateStatus);
  const timerStatus = buildEffectiveTimerStatus(evaluateTimerStatus(data.nandTimer));

  return {
    settings,
    state,
    timerStatus,
    licenseStatus,
    updateStatus,
    activationOnboarding: DEFAULT_ACTIVATION_ONBOARDING,
    deviceId: "",
    logs,
    errors,
    confirmationLogs,
    completedIds,
    skippedIds,
    disabledSkippedIds,
    eligibleIds,
    detectedIds,
    needsAttentionIds,
    failedIds,
    patientRecords,
    excelData,
    matchedIds,
    unmatchedIds,
    invalidIds,
    discrepancies
  };
}

function getTabUrl(tab) {
  return String(tab?.url || tab?.pendingUrl || "").trim();
}

function isAuthorizedPortalUrl(url = "") {
  return /^https:\/\/ekavach\.nhm\.up\.gov\.in(\/|$)/i.test(String(url || "").trim());
}

function isScreeningUrl(url = "") {
  return Boolean(isAuthorizedPortalUrl(url) && SCREENING_PATH_REGEX.test(url));
}

function isMembersUrl(url = "") {
  return Boolean(isAuthorizedPortalUrl(url) && MEMBERS_PATH_REGEX.test(url));
}

function extractPatientId(url = "") {
  const match = String(url || "").match(SCREENING_PATH_REGEX);
  return match ? decodeURIComponent(match[1]) : null;
}

function buildTabLabel(tabId, url = "") {
  if (!tabId) return "Not Connected";
  if (isScreeningUrl(url)) return `Screening Tab #${tabId}`;
  if (isMembersUrl(url)) return `Members Tab #${tabId}`;
  return `Portal Tab #${tabId}`;
}

function getValidExcelRows(excelData) {
  if (!excelData || !Array.isArray(excelData.rows) || excelData.rows.length === 0) return [];
  return excelData.rows.filter((r) => r && r.valid !== false);
}

function getExcelBatchTarget(excelData) {
  const validRows = getValidExcelRows(excelData);
  if (validRows.length > 0) return validRows.length;
  const validCount = Number(excelData?.validCount);
  if (Number.isFinite(validCount) && validCount > 0) return validCount;
  return 0;
}

function getExcelSeqRow(excelData, seqIndex) {
  const idx = Number(seqIndex);
  if (!Number.isFinite(idx) || idx < 1) return null;
  const validRows = getValidExcelRows(excelData);
  if (validRows.length > 0) {
    return validRows[idx - 1] || null;
  }
  if (excelData?.bySeq && excelData.bySeq[String(idx)]) {
    return excelData.bySeq[String(idx)];
  }
  return excelData?.rows?.[idx - 1] || null;
}

function buildPausedSnapshot(state, sender = null, overrides = {}) {
  const safeState = state || DEFAULT_STATE;
  const tabId =
    overrides.tabId ??
    sender?.tab?.id ??
    safeState.activeTabId ??
    safeState.screeningTabId ??
    safeState.membersTabId ??
    null;
  const tabUrl = String(overrides.tabUrl ?? sender?.tab?.url ?? safeState.portalUrl ?? "");
  const isScreeningTab =
    overrides.isScreeningTab !== undefined ? Boolean(overrides.isScreeningTab) : isScreeningUrl(tabUrl);
  const patientId = String(
    overrides.patientId ?? (isScreeningTab ? extractPatientId(tabUrl) : null) ?? safeState.currentPatientId ?? ""
  ).trim();
  const storedCompleted =
    patientId &&
    safeState.completedSectionsByPatient &&
    Array.isArray(safeState.completedSectionsByPatient[patientId])
      ? safeState.completedSectionsByPatient[patientId]
      : [];
  const mergedCompleted = Array.from(
    new Set([
      ...storedCompleted,
      ...(Array.isArray(overrides.completedSections) ? overrides.completedSections : [])
    ].filter(Boolean))
  );

  const storedTracker =
    patientId &&
    safeState.sectionTrackersByPatient &&
    typeof safeState.sectionTrackersByPatient === "object"
      ? safeState.sectionTrackersByPatient[patientId] || null
      : null;
  const resolvedTracker = overrides.sectionTracker || storedTracker || null;
  const resolvedField = String(
    overrides.field ??
      overrides.pauseDetails?.field ??
      safeState.currentField ??
      ""
  ).trim();
  const resolvedSectionKey =
    overrides.sectionKey
      ? String(overrides.sectionKey).trim()
      : safeState.pausedSnapshot?.patientId === patientId && safeState.pausedSnapshot?.sectionKey
      ? String(safeState.pausedSnapshot.sectionKey).trim()
      : null;

  const resolvedSkippedDisabled = Array.from(
    new Set([
      ...(Array.isArray(resolvedTracker?.skippedDisabledCompleted) ? resolvedTracker.skippedDisabledCompleted : []),
      ...(Array.isArray(overrides.skippedDisabledSections) ? overrides.skippedDisabledSections : [])
    ].filter(Boolean))
  );
  const resolvedFailedOperation =
    overrides.failedOperation ||
    (overrides.errorCode
      ? {
          code: String(overrides.errorCode).trim(),
          sectionKey: resolvedSectionKey,
          sectionLabel: String(overrides.sectionLabel ?? safeState.currentStage ?? "").trim(),
          field: resolvedField,
          reason: String(overrides.errorMessage ?? overrides.pendingAction ?? "").trim()
        }
      : null);

  return {
    pausedStatus: overrides.pausedStatus || "paused",
    tabId,
    tabUrl,
    isScreeningTab,
    patientId,
    ekavachId: String(overrides.ekavachId ?? safeState.currentEkavachId ?? "").trim(),
    patientName: String(overrides.patientName ?? safeState.currentPatientName ?? "").trim(),
    seqIndex:
      Number(overrides.seqIndex ?? safeState.activeSequentialSlot?.seqIndex ?? safeState.currentSeqIndex) || 0,
    patientLabel: String(
      overrides.patientLabel ?? safeState.activeSequentialSlot?.patientLabel ?? safeState.currentPatientLabel ?? ""
    ).trim(),
    excelRowNumber:
      overrides.excelRowNumber ??
      safeState.activeSequentialSlot?.excelRowNumber ??
      safeState.currentExcelRow ??
      null,
    activeSequentialSlot: safeState.activeSequentialSlot ? { ...safeState.activeSequentialSlot } : null,
    portalCursorIndex: Number.isFinite(overrides.portalCursorIndex)
      ? overrides.portalCursorIndex
      : Number(safeState.portalCursorIndex) || 0,
    currentPortalRowNumber: Number.isFinite(overrides.currentPortalRowNumber)
      ? overrides.currentPortalRowNumber
      : Number(safeState.currentPortalRowNumber) || 0,
    sectionKey: resolvedSectionKey,
    sectionLabel: String(overrides.sectionLabel ?? safeState.currentStage ?? "").trim(),
    field: resolvedField,
    sectionTracker: resolvedTracker ? { ...resolvedTracker } : null,
    lastCompletedAction: safeState.lastSuccessfulSave ? { ...safeState.lastSuccessfulSave } : null,
    lastSuccessfulSave: safeState.lastSuccessfulSave ? { ...safeState.lastSuccessfulSave } : null,
    completedSections: mergedCompleted,
    skippedDisabledSections: resolvedSkippedDisabled,
    failedOperation: resolvedFailedOperation,
    prePauseDisabledTabs: Array.isArray(overrides.prePauseDisabledTabs) ? [...overrides.prePauseDisabledTabs] : [],
    pendingAction: String(
      overrides.pendingAction ?? overrides.errorMessage ?? safeState.currentAction ?? ""
    ).trim(),
    errorCode: overrides.errorCode ? String(overrides.errorCode).trim() : null,
    errorMessage: overrides.errorMessage ? String(overrides.errorMessage).trim() : null,
    pausedAt: new Date().toISOString()
  };
}

async function getLightState() {
  const res = await chrome.storage.local.get(["nandState"]);
  return { ...DEFAULT_STATE, ...(res.nandState || {}) };
}

async function getStateSettingsTimer() {
  const res = await chrome.storage.local.get(["nandState", "nandSettings", "nandTimer", "nandUpdateStatus"]);
  const settings = deepMergeSettings(DEFAULT_SETTINGS, res.nandSettings || {});
  const state = { ...DEFAULT_STATE, ...(res.nandState || {}) };
  const updateStatus = {
    ...DEFAULT_UPDATE_STATUS,
    currentVersion: getInstalledExtensionVersion(),
    ...(res.nandUpdateStatus || {})
  };
  const licenseStatus = evaluateLicenseStatus(null, "", settings, updateStatus);
  const timerStatus = buildEffectiveTimerStatus(evaluateTimerStatus(res.nandTimer));
  return { state, settings, timerStatus, licenseStatus, updateStatus, deviceId: "" };
}

// Serialized storage write queues prevent concurrent read-modify-write races
// across rapid CONTENT_STATUS / CONTENT_SECTION_SAVED / chrome.tabs.onUpdated events.
let stateWriteQueue = Promise.resolve();
let logWriteQueue = Promise.resolve();
let errorWriteQueue = Promise.resolve();
let metricsWriteQueue = Promise.resolve();

function applyScanMetricsUpdate(msg) {
  const run = async () => {
    const raw = await chrome.storage.local.get([
      "nandState",
      "nandSkippedIds",
      "nandDisabledSkippedIds",
      "nandEligibleIds",
      "nandDetectedIds"
    ]);
    const currentState = { ...DEFAULT_STATE, ...(raw.nandState || {}) };
    const storedSkippedIds = Array.isArray(raw.nandSkippedIds) ? raw.nandSkippedIds : [];
    const storedDisabledSkippedIds = Array.isArray(raw.nandDisabledSkippedIds) ? raw.nandDisabledSkippedIds : [];
    const storedEligibleIds = Array.isArray(raw.nandEligibleIds) ? raw.nandEligibleIds : [];
    const storedDetectedIds = Array.isArray(raw.nandDetectedIds) ? raw.nandDetectedIds : [];

    const existingSkipped = new Map();
    const skippedKeyToCanonical = new Map();
    const indexSkippedEntry = (canonicalId, entry) => {
      existingSkipped.set(canonicalId, entry);
      for (const k of getSkippedIdentityKeys(entry)) {
        skippedKeyToCanonical.set(k, canonicalId);
      }
    };

    for (const s of storedSkippedIds) {
      const pid = String(s?.patientId || "").trim();
      const keys = getSkippedIdentityKeys(s);
      if (!pid || keys.length === 0) continue;
      let matchedCanonical = null;
      for (const k of keys) {
        if (skippedKeyToCanonical.has(k)) {
          matchedCanonical = skippedKeyToCanonical.get(k);
          break;
        }
      }
      if (matchedCanonical) {
        const prev = existingSkipped.get(matchedCanonical);
        const merged = {
          ...prev,
          stableKey: prev?.stableKey || (s.stableKey ? normalizeSkipIdentityKey(s.stableKey) : ""),
          ekavachId: prev?.ekavachId || (s.ekavachId ? String(s.ekavachId).trim() : ""),
          fingerprint: prev?.fingerprint || (s.fingerprint ? normalizeSkipIdentityKey(s.fingerprint) : ""),
          category: isFillCbacSkipEntry(prev) ? "fill_cbac" : s.category || prev?.category || "",
          reason: isFillCbacSkipEntry(prev) ? prev.reason : s.reason || prev?.reason || "Examine unavailable"
        };
        indexSkippedEntry(matchedCanonical, merged);
      } else {
        indexSkippedEntry(pid, {
          patientId: pid,
          stableKey: s.stableKey ? normalizeSkipIdentityKey(s.stableKey) : "",
          ekavachId: s.ekavachId ? String(s.ekavachId).trim() : "",
          fingerprint: s.fingerprint ? normalizeSkipIdentityKey(s.fingerprint) : "",
          category: s.category || "",
          reason: s.reason || "Examine unavailable",
          skippedAt: s.skippedAt || new Date().toISOString()
        });
      }
    }

    const incomingSkipped = Array.isArray(msg.skippedPatients) ? msg.skippedPatients : [];
    for (const item of incomingSkipped) {
      const pid = String(item?.patientId || item?.ekavachId || item?.stableKey || item?.fingerprint || "").trim();
      const keys = getSkippedIdentityKeys(item);
      if (!pid || keys.length === 0) continue;

      let matchedCanonical = null;
      for (const k of keys) {
        if (skippedKeyToCanonical.has(k)) {
          matchedCanonical = skippedKeyToCanonical.get(k);
          break;
        }
      }
      const prev = matchedCanonical ? existingSkipped.get(matchedCanonical) : null;
      const incomingIsCbac = isFillCbacSkipEntry(item);
      const prevIsCbac = prev ? isFillCbacSkipEntry(prev) : false;
      const incomingCat = incomingIsCbac ? "fill_cbac" : String(item.category || "").trim();

      if (!prev) {
        indexSkippedEntry(pid, {
          patientId: pid,
          stableKey: item.stableKey ? normalizeSkipIdentityKey(item.stableKey) : "",
          ekavachId: item.ekavachId ? String(item.ekavachId).trim() : "",
          fingerprint: item.fingerprint ? normalizeSkipIdentityKey(item.fingerprint) : "",
          category: incomingCat,
          reason: item.reason || "Examine unavailable",
          skippedAt: new Date().toISOString()
        });
      } else {
        const nextCategory = prevIsCbac
          ? "fill_cbac"
          : incomingIsCbac
          ? "fill_cbac"
          : prev.category === "disabled_examine"
          ? "disabled_examine"
          : incomingCat || prev.category || "";
        const nextReason = prevIsCbac
          ? prev.reason
          : incomingIsCbac
          ? item.reason || prev.reason
          : prev.reason || item.reason || "Examine unavailable";
        indexSkippedEntry(matchedCanonical, {
          ...prev,
          stableKey: prev.stableKey || (item.stableKey ? normalizeSkipIdentityKey(item.stableKey) : ""),
          ekavachId: prev.ekavachId || (item.ekavachId ? String(item.ekavachId).trim() : ""),
          fingerprint: prev.fingerprint || (item.fingerprint ? normalizeSkipIdentityKey(item.fingerprint) : ""),
          category: nextCategory,
          reason: nextReason
        });
      }
    }

    const nextSkippedIds = Array.from(existingSkipped.values());
    const nextDisabledSkippedIds = deduplicateDisabledSkippedList(storedDisabledSkippedIds, nextSkippedIds);
    // Remove any patient from disabled list if it was subsequently classified as fill_cbac
    const cbacKeySet = new Set();
    for (const entry of nextSkippedIds) {
      if (isFillCbacSkipEntry(entry)) {
        for (const k of getSkippedIdentityKeys(entry)) cbacKeySet.add(k);
      }
    }
    const cleanDisabledSkippedIds = nextDisabledSkippedIds.filter(
      (entry) => !getSkippedIdentityKeys(entry).some((k) => cbacKeySet.has(k))
    );

    const existingEligible = new Set(storedEligibleIds.map((id) => String(id)));
    const incomingEligible = Array.isArray(msg.eligiblePatientIds) ? msg.eligiblePatientIds : [];
    for (const rawId of incomingEligible) {
      const pid = String(rawId || "").trim();
      if (pid && !existingSkipped.has(pid) && !skippedKeyToCanonical.has(normalizeSkipIdentityKey(pid))) {
        existingEligible.add(pid);
      }
    }
    for (const skippedKey of existingSkipped.keys()) {
      existingEligible.delete(skippedKey);
    }

    const existingDetected = new Set(storedDetectedIds.map((id) => String(id).trim().toUpperCase()).filter(Boolean));
    const incomingDetected = Array.isArray(msg.detectedPatientIds) ? msg.detectedPatientIds : [];
    for (const rawId of incomingDetected) {
      const norm = String(rawId || "").trim().toUpperCase();
      if (norm) existingDetected.add(norm);
    }
    for (const rawId of incomingEligible) {
      const norm = String(rawId || "").trim().toUpperCase();
      if (norm) existingDetected.add(norm);
    }
    for (const item of incomingSkipped) {
      const norm = String(item?.stableKey || item?.ekavachId || item?.patientId || "").trim().toUpperCase();
      if (norm) existingDetected.add(norm);
    }

    const nextEligibleIds = Array.from(existingEligible);
    const nextDetectedIds = Array.from(existingDetected);
    const nextDisabledSkippedCount = cleanDisabledSkippedIds.length;
    const nextFillCbacSkippedCount = countUniqueSkippedByPredicate(nextSkippedIds, isFillCbacSkipEntry);

    await chrome.storage.local.set({
      nandSkippedIds: nextSkippedIds,
      nandDisabledSkippedIds: cleanDisabledSkippedIds,
      nandEligibleIds: nextEligibleIds,
      nandDetectedIds: nextDetectedIds
    });

    const statePatch = {
      skippedCount: nextDisabledSkippedCount,
      disabledSkippedCount: nextDisabledSkippedCount,
      fillCbacSkippedCount: nextFillCbacSkippedCount,
      eligibleFoundCount: nextEligibleIds.length
    };
    if (Number.isFinite(msg.currentlyLoadedCount)) {
      statePatch.currentlyLoadedCount = Math.max(0, Number(msg.currentlyLoadedCount));
    }
    if (msg.portalSummary && typeof msg.portalSummary === "object") {
      if (Number.isFinite(msg.portalSummary.totalPortalRows)) {
        const rowsCount = Math.max(0, Number(msg.portalSummary.totalPortalRows));
        statePatch.portalTotalRows = rowsCount;
        if (!Number.isFinite(statePatch.currentlyLoadedCount)) {
          statePatch.currentlyLoadedCount = rowsCount;
        }
      }
      if (Number.isFinite(msg.portalSummary.activeExamineCount)) {
        statePatch.portalActiveExamineCount = Math.max(0, Number(msg.portalSummary.activeExamineCount));
      }
      if (Number.isFinite(msg.portalSummary.disabledExamineCount)) {
        statePatch.portalDisabledExamineCount = Math.max(0, Number(msg.portalSummary.disabledExamineCount));
      }
      if (Number.isFinite(msg.portalSummary.remainingEligibleCount)) {
        statePatch.remainingEligibleCount = Math.max(0, Number(msg.portalSummary.remainingEligibleCount));
      }
    }
    const effectiveLoaded = Number.isFinite(statePatch.currentlyLoadedCount)
      ? statePatch.currentlyLoadedCount
      : Math.max(0, Number(currentState.currentlyLoadedCount) || 0);
    statePatch.totalDetectedCount = Math.max(nextDetectedIds.length, effectiveLoaded);

    const nextState = await saveState(statePatch);
    return {
      state: nextState,
      skippedIds: nextSkippedIds,
      disabledSkippedIds: cleanDisabledSkippedIds,
      eligibleIds: nextEligibleIds,
      detectedIds: nextDetectedIds
    };
  };
  const task = metricsWriteQueue.then(run, run);
  metricsWriteQueue = task.catch(() => {});
  return task;
}

function saveState(patch) {
  const run = async () => {
    const state = await getLightState();
    const resolvedPatch = typeof patch === "function" ? patch(state) : patch || {};
    const next = {
      ...state,
      ...resolvedPatch,
      lastUpdated: Date.now()
    };
    await chrome.storage.local.set({ nandState: next });
    updateBadge(next);
    broadcastStateUpdate(next);
    return next;
  };
  const task = stateWriteQueue.then(run, run);
  stateWriteQueue = task.catch(() => {});
  return task;
}

function appendLog(entry) {
  const run = async () => {
    const res = await chrome.storage.local.get(["nandLogs"]);
    const logs = Array.isArray(res.nandLogs) ? res.nandLogs : [];
    const nextEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level: entry.level || "info",
      stage: entry.stage || "System",
      patientId: entry.patientId || null,
      message: String(entry.message || "")
    };
    const nextLogs = [nextEntry, ...logs].slice(0, MAX_LOGS);
    await chrome.storage.local.set({ nandLogs: nextLogs });
    return nextEntry;
  };
  const task = logWriteQueue.then(run, run);
  logWriteQueue = task.catch(() => {});
  return task;
}

function appendError(entry) {
  const run = async () => {
    const res = await chrome.storage.local.get(["nandErrors"]);
    const errors = Array.isArray(res.nandErrors) ? res.nandErrors : [];
    const nextError = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      code: entry.code || "AUTOMATION_ERROR",
      stage: entry.stage || "Unknown",
      patientId: entry.patientId || null,
      message: String(entry.message || "Unexpected automation error"),
      detail: entry.detail ? String(entry.detail) : "",
      diagnostics: entry.diagnostics && typeof entry.diagnostics === "object" ? entry.diagnostics : null
    };
    const nextErrors = [nextError, ...errors].slice(0, MAX_ERRORS);
    await chrome.storage.local.set({ nandErrors: nextErrors });
    const diagSummary = nextError.diagnostics
      ? ` | Retries: ${nextError.diagnostics.retryCount ?? 0} | Visible Buttons: ${(nextError.diagnostics.visibleButtons || nextError.diagnostics.availableVisibleButtons || []).length}${nextError.diagnostics.failureReason ? ` | Reason: ${nextError.diagnostics.failureReason}` : ""}`
      : "";
    await appendLog({
      level: "error",
      stage: nextError.stage,
      patientId: nextError.patientId,
      message: `[${nextError.code}] ${nextError.message}${diagSummary}`
    });
    return nextError;
  };
  const task = errorWriteQueue.then(run, run);
  errorWriteQueue = task.catch(() => {});
  return task;
}

function updateBadge(state) {
  try {
    let text = "";
    let color = "#06B6D4";
    if (state.status === "running") {
      text = `${state.completedCount}/${state.targetCount}`;
      color = "#06B6D4";
    } else if (state.status === "awaiting_operator") {
      text = "WAIT";
      color = "#D97706";
    } else if (state.status === "paused") {
      text = "PAUS";
      color = "#64748B";
    } else if (state.status === "completed") {
      text = "DONE";
      color = "#16A34A";
    } else if (state.status === "error") {
      text = "ERR";
      color = "#DC2626";
    }
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {}
}

function broadcastStateUpdate(state) {
  try {
    const maybePromise = chrome.runtime.sendMessage({ type: "STATE_UPDATED", state });
    if (maybePromise && typeof maybePromise.catch === "function") {
      maybePromise.catch(() => {});
    }
  } catch (_) {}
}

const inFlightTabInjections = new Map();
const inFlightTabAttaches = new Map();

function sleepBg(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getTabSafe(tabId) {
  if (!tabId) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function queryAllPortalTabs() {
  const seen = new Map();
  try {
    const matched = await chrome.tabs.query({ url: `https://${PORTAL_HOST}/*` });
    for (const t of matched || []) {
      if (t && t.id != null) seen.set(t.id, t);
    }
  } catch (_) {}
  // Also catch tabs still loading where Chrome has pendingUrl populated before url settles
  try {
    const allTabs = await chrome.tabs.query({});
    for (const t of allTabs || []) {
      if (t && t.id != null && !seen.has(t.id) && isAuthorizedPortalUrl(getTabUrl(t))) {
        seen.set(t.id, t);
      }
    }
  } catch (_) {}
  return Array.from(seen.values());
}

async function findMembersTab(preferredTabId = null, excludeTabId = null) {
  if (preferredTabId && preferredTabId !== excludeTabId) {
    const pref = await getTabSafe(preferredTabId);
    if (pref && isMembersUrl(getTabUrl(pref))) return pref;
  }
  const portalTabs = await queryAllPortalTabs();
  return portalTabs.find((t) => t.id !== excludeTabId && isMembersUrl(getTabUrl(t))) || null;
}

async function findExactScreeningTabForPatient(patientId, preferredTabId = null, excludeTabId = null) {
  const targetPid = String(patientId || "").trim().toUpperCase();
  if (!targetPid || targetPid.startsWith("ROW_")) return null;
  if (preferredTabId && preferredTabId !== excludeTabId && !intentionallyClosingTabIds.has(preferredTabId)) {
    const pref = await getTabSafe(preferredTabId);
    if (pref && isScreeningUrl(getTabUrl(pref))) {
      const pid = extractPatientId(getTabUrl(pref));
      if (pid && String(pid).toUpperCase() === targetPid) return pref;
    }
  }
  const portalTabs = await queryAllPortalTabs();
  return (
    portalTabs.find((t) => {
      if (!t || t.id == null || t.id === excludeTabId || intentionallyClosingTabIds.has(t.id)) return false;
      const u = getTabUrl(t);
      if (!isScreeningUrl(u)) return false;
      const pid = extractPatientId(u);
      return Boolean(pid && String(pid).toUpperCase() === targetPid);
    }) || null
  );
}

function isPatientInCompletedRecords(completedIds = [], patientId = "", ekavachId = "") {
  const pidUpper = String(patientId || "").trim().toUpperCase();
  const ekUpper = String(ekavachId || "").trim().toUpperCase();
  if (!pidUpper && !ekUpper) return false;
  return (completedIds || []).some((c) => {
    if (!c) return false;
    const cPid = String(c.patientId || "").trim().toUpperCase();
    const cPortalPid = String(c.portalPatientId || "").trim().toUpperCase();
    const cStable = String(c.stableKey || "").trim().toUpperCase();
    const cEk = String(c.ekavachId || "").trim().toUpperCase();
    if (pidUpper && (cPid === pidUpper || cPortalPid === pidUpper || cStable === pidUpper)) return true;
    if (ekUpper && cEk && cEk === ekUpper) return true;
    return false;
  });
}

async function canSafelyCloseScreeningTab(tabToCloseId, targetMembersTabId, msg, data) {
  if (!Number.isInteger(tabToCloseId)) {
    return { allowed: false, reason: "No valid screening tab ID provided." };
  }
  if (tabToCloseId === targetMembersTabId || (data.state.membersTabId && tabToCloseId === data.state.membersTabId)) {
    return { allowed: false, reason: `Refused to close protected NCD Members tab #${tabToCloseId}.` };
  }
  const tab = await getTabSafe(tabToCloseId);
  if (!tab) {
    return { allowed: false, reason: `Tab #${tabToCloseId} is already closed.` };
  }
  const tabUrl = getTabUrl(tab);
  if (!isAuthorizedPortalUrl(tabUrl)) {
    return { allowed: false, reason: `Refused to close unrelated non-eKavach tab #${tabToCloseId}.` };
  }

  const isScreening = isScreeningUrl(tabUrl);
  const isTrackedRedirectedScreeningTab =
    Boolean(data.state.screeningTabId && data.state.screeningTabId === tabToCloseId) &&
    isMembersUrl(tabUrl) &&
    Boolean(targetMembersTabId && targetMembersTabId !== tabToCloseId);

  if (!isScreening && !isTrackedRedirectedScreeningTab) {
    return {
      allowed: false,
      reason: `Refused to close tab #${tabToCloseId} because it is not an active CHO Screening tab.`
    };
  }

  const urlPid = isScreening ? extractPatientId(tabUrl) : "";
  const reqPid = String(msg?.patientId || urlPid || data.state.screeningTabPatientId || "").trim();
  const reqEk = String(msg?.ekavachId || "").trim();

  if (isScreening && msg?.patientId && urlPid && String(urlPid).toUpperCase() !== String(msg.patientId).trim().toUpperCase()) {
    return {
      allowed: false,
      reason: `Refused to close tab #${tabToCloseId}: tab patient (${urlPid}) does not match completed patient (${msg.patientId}).`
    };
  }

  const closeReason = String(msg?.reason || (msg?.completedVerified ? "completed" : "")).trim();
  if (msg?.completedVerified === true || closeReason === "completed" || closeReason === "already_completed") {
    const persisted = isPatientInCompletedRecords(data.completedIds, reqPid || urlPid, reqEk);
    if (!persisted) {
      return {
        allowed: false,
        reason: `Refused to close screening tab #${tabToCloseId}: completed checkpoint for patient ${reqPid || urlPid || "--"} is not persisted.`
      };
    }
    return { allowed: true, tab, tabUrl, patientId: reqPid || urlPid };
  }

  if ((closeReason === "needs_attention_handoff" || closeReason === "operator_next") && isScreening) {
    return { allowed: true, tab, tabUrl, patientId: reqPid || urlPid };
  }

  return {
    allowed: false,
    reason: `Refused to close screening tab #${tabToCloseId} without verified completion status.`
  };
}

async function closeVerifiedScreeningTabSafely(tabToCloseId) {
  if (!Number.isInteger(tabToCloseId)) return false;
  intentionallyClosingTabIds.add(tabToCloseId);
  const cleanupTimer = setTimeout(() => intentionallyClosingTabIds.delete(tabToCloseId), 5000);
  try {
    await chrome.tabs.remove(tabToCloseId);
    return true;
  } catch (_) {
    clearTimeout(cleanupTimer);
    intentionallyClosingTabIds.delete(tabToCloseId);
    return false;
  }
}

async function focusTabAndWindowSafely(tab) {
  if (!tab || tab.id == null) return;
  try {
    await chrome.tabs.update(tab.id, { active: true });
  } catch (_) {}
  try {
    if (tab.windowId != null && chrome.windows && typeof chrome.windows.update === "function") {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
  } catch (_) {}
}

async function findScreeningTabByPatient(patientId = null, preferredTabId = null) {
  const pref = await getTabSafe(preferredTabId);
  if (pref && isScreeningUrl(getTabUrl(pref))) {
    if (!patientId) return pref;
    const pid = extractPatientId(getTabUrl(pref));
    if (pid && String(pid).toUpperCase() === String(patientId).toUpperCase()) return pref;
  }
  const portalTabs = await queryAllPortalTabs();
  if (patientId) {
    const exact = portalTabs.find((t) => {
      const u = getTabUrl(t);
      if (!isScreeningUrl(u)) return false;
      const pid = extractPatientId(u);
      return Boolean(pid && String(pid).toUpperCase() === String(patientId).toUpperCase());
    });
    if (exact) return exact;
  }
  return portalTabs.find((t) => isScreeningUrl(getTabUrl(t))) || null;
}

async function findActivePortalTab(state, preferActiveTab = false) {
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const activeTab = activeTabs && activeTabs[0] ? activeTabs[0] : null;
  const activeIsPortal = Boolean(activeTab && isAuthorizedPortalUrl(getTabUrl(activeTab)));

  if (preferActiveTab && activeIsPortal) {
    return activeTab;
  }
  if (state.screeningTabId) {
    const st = await getTabSafe(state.screeningTabId);
    if (st && isAuthorizedPortalUrl(getTabUrl(st))) return st;
  }
  if (activeIsPortal) {
    return activeTab;
  }
  if (state.membersTabId) {
    const mt = await getTabSafe(state.membersTabId);
    if (mt && isAuthorizedPortalUrl(getTabUrl(mt))) return mt;
  }
  const portalTabs = await queryAllPortalTabs();
  return (
    portalTabs.find((t) => isMembersUrl(getTabUrl(t))) ||
    portalTabs.find((t) => isScreeningUrl(getTabUrl(t))) ||
    portalTabs[0] ||
    null
  );
}

function isRecoverableMessagingError(errText = "") {
  const s = String(errText || "");
  return (
    s.includes("Receiving end does not exist") ||
    s.includes("Could not establish connection") ||
    s.includes("The message port closed") ||
    s.includes("message channel closed")
  );
}

async function setConnectionProgress(connectionMessage, extraPatch = {}) {
  try {
    await saveState({
      connectionMessage: String(connectionMessage || ""),
      ...extraPatch
    });
  } catch (_) {}
}

async function waitForTabLoadComplete(tabId, timeoutMs = 35000, emitStatus = true) {
  const initialTab = await getTabSafe(tabId);
  if (!initialTab) {
    throw Object.assign(
      new Error("The eKavach tab was closed while connecting. Open eKavach and click Retry."),
      { code: "PORTAL_TAB_CLOSED" }
    );
  }
  const initialUrl = getTabUrl(initialTab);
  if (initialUrl && !isAuthorizedPortalUrl(initialUrl)) {
    throw Object.assign(
      new Error("Active tab is not on the authorized eKavach portal (https://ekavach.nhm.up.gov.in)."),
      { code: "UNAUTHORIZED_PORTAL_URL" }
    );
  }
  if (initialTab.status === "complete" && initialTab.url && isAuthorizedPortalUrl(initialTab.url)) {
    return initialTab;
  }

  if (emitStatus) {
    await setConnectionProgress("Waiting for eKavach Page...", {
      portalConnected: true,
      portalUrl: initialUrl || ""
    });
  }

  const boundedTimeout = Math.max(3000, Math.min(45000, Number(timeoutMs) || 35000));

  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let hardTimer = null;

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (hardTimer) clearTimeout(hardTimer);
      try {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      } catch (_) {}
      try {
        chrome.tabs.onRemoved.removeListener(onRemoved);
      } catch (_) {}
    };

    const finishResolve = (tab) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tab);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const checkTabNow = async () => {
      if (settled) return;
      const latest = await getTabSafe(tabId);
      if (!latest) {
        finishReject(
          Object.assign(new Error("The eKavach tab was closed while loading. Reopen eKavach and click Retry."), {
            code: "PORTAL_TAB_CLOSED"
          })
        );
        return;
      }
      const latestUrl = getTabUrl(latest);
      if (latestUrl && !isAuthorizedPortalUrl(latestUrl)) {
        finishReject(
          Object.assign(new Error("The tab navigated away from the authorized eKavach portal."), {
            code: "UNAUTHORIZED_PORTAL_URL"
          })
        );
        return;
      }
      if (latest.status === "complete" && latest.url && isAuthorizedPortalUrl(latest.url)) {
        finishResolve(latest);
      }
    };

    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId || settled) return;
      if (changeInfo.status === "complete") {
        const u = getTabUrl(tab);
        if (u && isAuthorizedPortalUrl(u)) {
          finishResolve(tab);
        } else {
          checkTabNow();
        }
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId !== tabId || settled) return;
      finishReject(
        Object.assign(new Error("The eKavach tab was closed while loading. Reopen eKavach and click Retry."), {
          code: "PORTAL_TAB_CLOSED"
        })
      );
    };

    try {
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
    } catch (_) {}

    pollTimer = setInterval(() => {
      checkTabNow().catch(() => {});
    }, 100);

    hardTimer = setTimeout(async () => {
      const latest = await getTabSafe(tabId);
      if (latest && latest.status === "complete" && isAuthorizedPortalUrl(getTabUrl(latest))) {
        finishResolve(latest);
        return;
      }
      finishReject(
        Object.assign(
          new Error(
            "eKavach portal is taking longer than expected to finish loading. Wait for the page to finish loading and click Retry."
          ),
          { code: "PORTAL_LOAD_TIMEOUT" }
        )
      );
    }, boundedTimeout);

    checkTabNow().catch(() => {});
  });
}

async function pingTabContentScript(tabId, timeoutMs = 2200) {
  let timerId = null;
  try {
    const res = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: "PING" }).catch(() => null),
      new Promise((resolve) => {
        timerId = setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
    if (res && res.ok && res.attached) {
      return res;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

async function injectContentScriptsSafely(tabId) {
  if (inFlightTabInjections.has(tabId)) {
    return inFlightTabInjections.get(tabId);
  }

  const job = (async () => {
    const tab = await getTabSafe(tabId);
    if (!tab) {
      throw Object.assign(new Error("The eKavach tab was closed before connection completed."), {
        code: "PORTAL_TAB_CLOSED"
      });
    }
    const url = getTabUrl(tab);
    if (!isAuthorizedPortalUrl(url)) {
      throw Object.assign(
        new Error("Cannot attach automation outside the authorized eKavach portal (https://ekavach.nhm.up.gov.in)."),
        { code: "UNAUTHORIZED_PORTAL_URL" }
      );
    }
    if (!chrome.scripting || typeof chrome.scripting.executeScript !== "function") {
      throw Object.assign(
        new Error("Chrome scripting API is unavailable in this browser context. Reload the extension and click Retry."),
        { code: "SCRIPTING_UNAVAILABLE" }
      );
    }

    // 1. Inject MAIN-world native dialog bridge (idempotent via window.__NAND_NATIVE_DIALOG_BRIDGE_INSTALLED__)
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["native-dialog-bridge.js"],
        world: "MAIN"
      });
    } catch (_) {
      // Non-fatal if browser restricts MAIN world or bridge already active
    }

    // 2. Inject isolated content script (idempotent via window.__NAND_EKAVACH_LOADED__)
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
  })();

  inFlightTabInjections.set(tabId, job);
  try {
    return await job;
  } finally {
    inFlightTabInjections.delete(tabId);
  }
}

async function ensureTabAttachedAndReady(tabId, options = {}) {
  const {
    overallTimeoutMs = 45000,
    maxAttachAttempts = 6,
    waitForPageReady = true,
    expectedMode = "auto",
    emitStatus = true,
    isResume = false
  } = options;

  const deadline = Date.now() + Math.max(5000, overallTimeoutMs);

  // 1. Verify tab exists & belongs to authorized eKavach portal
  let tab = await getTabSafe(tabId);
  if (!tab) {
    throw Object.assign(new Error("eKavach portal tab is not open. Open eKavach and click Retry."), {
      code: "PORTAL_TAB_CLOSED"
    });
  }
  let tabUrl = getTabUrl(tab);
  if (!isAuthorizedPortalUrl(tabUrl)) {
    throw Object.assign(
      new Error("Active Chrome tab is not on https://ekavach.nhm.up.gov.in. Switch to eKavach and click Retry."),
      { code: "UNAUTHORIZED_PORTAL_URL" }
    );
  }

  // 2. Wait for Chrome tab loading completion if still loading (supports slow 10–30s portal loads)
  if (tab.status !== "complete" || !tab.url) {
    if (emitStatus) {
      await setConnectionProgress("Waiting for eKavach Page...");
    }
    const loadWaitMs = Math.max(5000, Math.min(35000, deadline - Date.now() - 4000));
    tab = await waitForTabLoadComplete(tabId, loadWaitMs, emitStatus);
    tabUrl = getTabUrl(tab);
  }

  // 3. Probe whether content script is already attached and responding
  let pingRes = await pingTabContentScript(tabId, 800);

  // 4. If not attached, automatically inject and verify via handshake with bounded retries
  if (!pingRes) {
    if (emitStatus) {
      await setConnectionProgress("Waiting for Patient Data...", {
        portalConnected: true,
        portalUrl: tabUrl
      });
    }
    let lastAttachErr = null;
    for (let attempt = 1; attempt <= maxAttachAttempts && Date.now() < deadline; attempt++) {
      tab = await getTabSafe(tabId);
      if (!tab) {
        throw Object.assign(new Error("eKavach portal tab was closed during connection. Reopen eKavach and click Retry."), {
          code: "PORTAL_TAB_CLOSED"
        });
      }
      tabUrl = getTabUrl(tab);
      if (!isAuthorizedPortalUrl(tabUrl)) {
        throw Object.assign(new Error("eKavach tab navigated away from the authorized portal."), {
          code: "UNAUTHORIZED_PORTAL_URL"
        });
      }

      // If page started reloading or redirecting, wait for load to complete first
      if (tab.status !== "complete") {
        const remLoad = Math.max(3000, Math.min(12000, deadline - Date.now() - 2000));
        try {
          tab = await waitForTabLoadComplete(tabId, remLoad, emitStatus);
          tabUrl = getTabUrl(tab);
        } catch (loadErr) {
          lastAttachErr = loadErr;
          continue;
        }
      }

      // Re-check ping in case declarative content script finished attaching during load
      pingRes = await pingTabContentScript(tabId, 800);
      if (pingRes) break;

      if (emitStatus) {
        await setConnectionProgress("Attaching Content Script...");
      }

      try {
        await injectContentScriptsSafely(tabId);
      } catch (injErr) {
        lastAttachErr = injErr;
        if (injErr?.code === "PORTAL_TAB_CLOSED" || injErr?.code === "UNAUTHORIZED_PORTAL_URL") {
          throw injErr;
        }
      }

      if (emitStatus) {
        await setConnectionProgress("Verifying Connection...");
      }

      // Allow injected listener brief time to register, then verify via handshake
      await sleepBg(Math.min(30, 8 + attempt * 8));
      pingRes = await pingTabContentScript(tabId, 1200);
      if (pingRes) break;

      // Progressive bounded retry delay
      const retryDelay = Math.min(200, 60 * attempt);
      if (Date.now() + retryDelay < deadline) {
        await sleepBg(retryDelay);
      }
    }

    if (!pingRes) {
      const detail = lastAttachErr?.message ? ` (${lastAttachErr.message})` : "";
      throw Object.assign(
        new Error(
          `Could not verify connection to the eKavach tab after automatic attachment attempts${detail}. Make sure the eKavach portal has finished loading and click Retry.`
        ),
        { code: "CONTENT_SCRIPT_UNREACHABLE" }
      );
    }

    await appendLog({
      level: "info",
      stage: "Connection",
      message: `Content script automatically attached and verified on eKavach tab #${tabId}.`
    });
  }

  // 5. Wait automatically for portal DOM / app / patient list / screening section readiness
  let readiness = null;
  const pingAlreadyReady = Boolean(
    pingRes &&
      pingRes.readyState === "complete" &&
      !pingRes.isLoading &&
      ((expectedMode === "members" && pingRes.pageType === "members" && pingRes.membersReady) ||
        (expectedMode === "screening" && pingRes.pageType === "screening" && pingRes.screeningReady) ||
        (expectedMode === "auto" &&
          ((pingRes.pageType === "members" && pingRes.membersReady) ||
            (pingRes.pageType === "screening" && pingRes.screeningReady))))
  );
  if (waitForPageReady && pingAlreadyReady) {
    readiness = {
      ok: true,
      ready: true,
      pageType: pingRes.pageType,
      url: pingRes.url || tabUrl
    };
  } else if (waitForPageReady) {
    if (emitStatus) {
      await setConnectionProgress(
        pingRes.isLoading || pingRes.readyState !== "complete"
          ? "Waiting for eKavach Page..."
          : "Waiting for Patient Data..."
      );
    }

    for (let readyAttempt = 1; readyAttempt <= 3 && Date.now() < deadline; readyAttempt++) {
      const remainingForReady = Math.max(5000, Math.min(35000, deadline - Date.now()));
      try {
        readiness = await chrome.tabs.sendMessage(tabId, {
          type: "WAIT_FOR_PAGE_READY",
          expectedMode,
          isResume,
          timeoutMs: remainingForReady
        });
        break;
      } catch (err) {
        const errText = err?.message || String(err);
        // Handle transient SPA reload/navigation closing the message channel mid-wait
        if (isRecoverableMessagingError(errText) && readyAttempt < 3 && Date.now() < deadline - 2000) {
          if (emitStatus) {
            await setConnectionProgress("Waiting for eKavach Page...");
          }
          await sleepBg(250);
          await waitForTabLoadComplete(tabId, Math.max(4000, deadline - Date.now() - 2500), emitStatus).catch(() => {});
          const rePing = await pingTabContentScript(tabId, 2000);
          if (!rePing) {
            if (emitStatus) await setConnectionProgress("Attaching Content Script...");
            await injectContentScriptsSafely(tabId).catch(() => {});
            await sleepBg(120);
          }
          continue;
        }
        throw Object.assign(
          new Error(`Lost connection while waiting for eKavach to finish loading. Wait a moment and click Retry.`),
          { code: "PORTAL_READY_INTERRUPTED" }
        );
      }
    }

    if (!readiness || !readiness.ok) {
      throw Object.assign(
        new Error(
          readiness?.error ||
            "eKavach page did not respond to readiness check in time. Wait for the page to finish loading and click Retry."
        ),
        { code: "PORTAL_NOT_READY" }
      );
    }

    if (readiness.reason === "LOGIN_REQUIRED") {
      throw Object.assign(
        new Error("eKavach login or session renewal is required. Log into eKavach manually and click Retry."),
        { code: "SESSION_EXPIRED" }
      );
    }
    if (readiness.reason === "SECURITY_CHALLENGE") {
      throw Object.assign(
        new Error("Security verification / CAPTCHA detected on eKavach. Complete it manually and click Retry."),
        { code: "SECURITY_CHALLENGE" }
      );
    }
    if (!readiness.ready) {
      throw Object.assign(
        new Error(
          readiness.message ||
            "Required eKavach elements (patient list or screening section) are not ready yet. Ensure the NCD Members or Screening page is loaded and click Retry."
        ),
        { code: readiness.reason || "PORTAL_NOT_READY" }
      );
    }

    if (emitStatus && readiness.pageType === "members") {
      await setConnectionProgress("Patient List Detected...", {
        portalConnected: true,
        portalUrl: readiness.url || tabUrl,
        currentlyLoadedCount: Number.isFinite(readiness.rowCount) ? readiness.rowCount : undefined
      });
    }
  }

  tab = (await getTabSafe(tabId)) || tab;
  return {
    tab,
    url: readiness?.url || pingRes?.url || getTabUrl(tab),
    ping: pingRes,
    readiness
  };
}

async function sendToTab(tabId, message, opts = {}) {
  const passiveTypes = new Set(["PAUSE_SIGNAL", "STOP_SIGNAL", "TIMER_EXPIRED_SOFT_PAUSE"]);
  const allowAutoAttach = opts.autoAttach !== false && !passiveTypes.has(message?.type);

  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const errText = err?.message || String(err);
    if (allowAutoAttach && isRecoverableMessagingError(errText)) {
      await ensureTabAttachedAndReady(tabId, {
        overallTimeoutMs: opts.timeoutMs || 15000,
        maxAttachAttempts: 4,
        waitForPageReady: Boolean(opts.waitForPageReady),
        expectedMode: opts.expectedMode || "auto",
        emitStatus: opts.emitStatus !== false
      });
      return await chrome.tabs.sendMessage(tabId, message);
    }
    if (isRecoverableMessagingError(errText)) {
      throw new Error("Unable to reach the eKavach tab right now. Ensure the eKavach page is open and click Retry.");
    }
    throw new Error(`Unable to communicate with eKavach portal: ${errText}`);
  }
}

async function sendToTabWithRetry(tabId, message, attempts = 5, delayMs = 200, opts = {}) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await sendToTab(tabId, message, opts);
    } catch (err) {
      lastErr = err;
      if (err?.code === "PORTAL_TAB_CLOSED" || err?.code === "UNAUTHORIZED_PORTAL_URL" || err?.code === "SESSION_EXPIRED") {
        throw err;
      }
      if (i < attempts - 1) {
        await sleepBg(delayMs);
      }
    }
  }
  throw lastErr;
}

async function attachToScreeningTab(tabId, url, triggerRun = false) {
  clearNewTabWatchdog();
  if (inFlightTabAttaches.has(tabId)) {
    return inFlightTabAttaches.get(tabId);
  }

  const state = await getLightState();
  const patientId = extractPatientId(url) || state.currentPatientId;

  // Duplicate screening tab prevention: if another live screening tab is ALREADY open for the exact same patient,
  // close the duplicate tab safely and keep focus on the original screening tab!
  if (patientId && state.screeningTabId && state.screeningTabId !== tabId && !intentionallyClosingTabIds.has(state.screeningTabId)) {
    const existingScreeningTab = await getTabSafe(state.screeningTabId);
    const existingUrl = existingScreeningTab ? getTabUrl(existingScreeningTab) : "";
    const existingPid = existingUrl && isScreeningUrl(existingUrl) ? extractPatientId(existingUrl) : "";
    if (
      existingScreeningTab &&
      existingPid &&
      String(existingPid).toUpperCase() === String(patientId).toUpperCase()
    ) {
      await closeVerifiedScreeningTabSafely(tabId);
      await focusTabAndWindowSafely(existingScreeningTab);
      await appendLog({
        level: "info",
        stage: "Tab Manager",
        patientId,
        message: `Prevented duplicate CHO Screening tab #${tabId} for Patient ${patientId}; kept active screening tab #${existingScreeningTab.id}.`
      });
      return;
    }
  }

  const sameTabAndPatient =
    state.screeningTabId === tabId &&
    Boolean(patientId && state.currentPatientId && String(patientId).toUpperCase() === String(state.currentPatientId).toUpperCase());

  // If this exact screening tab + patient is already attached and actively running its content loop,
  // avoid clobbering currentStage/currentAction or sending duplicate RUN_TICKs on SPA query/hash updates!
  if (sameTabAndPatient && !state.awaitingNewScreeningTab) {
    const livePing = await pingTabContentScript(tabId, 800);
    if (livePing && livePing.isLoopActive) {
      if (state.portalUrl !== url) {
        await saveState({ portalUrl: url, portalConnected: true });
      }
      return;
    }
  }

  const newlyAttached = state.screeningTabId !== tabId || !sameTabAndPatient;
  const attachPatch = {
    screeningTabId: tabId,
    screeningTabPatientId: patientId || null,
    activeTabId: tabId,
    portalConnected: true,
    portalUrl: url,
    currentTabLabel: buildTabLabel(tabId, url),
    currentPatientId: patientId,
    awaitingNewScreeningTab: false,
    awaitingNewScreeningTabSince: null
  };
  if (newlyAttached || state.awaitingNewScreeningTab) {
    attachPatch.connectionMessage = "Waiting for eKavach Page...";
    attachPatch.currentStage = "Loading Screening Tab";
    attachPatch.currentAction = `Attached to CHO Screening tab #${tabId} for Patient ${patientId || "--"}`;
  }
  await saveState(attachPatch);

  if (newlyAttached) {
    await appendLog({
      level: "info",
      stage: "Tab Manager",
      patientId,
      message: `Detected and attached to CHO Screening tab #${tabId} while keeping NCD Members tab open.`
    });
  }

  if (triggerRun) {
    const attachJob = (async () => {
      const MAX_ATTACH_RECOVERIES = 3;
      let lastAttachErr = null;
      for (let pass = 1; pass <= MAX_ATTACH_RECOVERIES; pass++) {
        try {
          const latestBeforePass = await getLightState();
          if (latestBeforePass.status !== "running" || latestBeforePass.screeningTabId !== tabId) return;
          const liveTab = await chrome.tabs.get(tabId).catch(() => null);
          if (!liveTab) return;

          await chrome.tabs.update(tabId, { active: true }).catch(() => {});
          const readyInfo = await ensureTabAttachedAndReady(tabId, {
            overallTimeoutMs: 45000,
            maxAttachAttempts: 6,
            waitForPageReady: true,
            expectedMode: "screening",
            emitStatus: true
          });
          const latestBeforeKick = await getLightState();
          if (latestBeforeKick.status !== "running" || latestBeforeKick.screeningTabId !== tabId) return;
          if (readyInfo?.ping?.isLoopActive) {
            await setConnectionProgress("Automation Running...");
            return;
          }
          await sendToTab(tabId, { type: "RUN_TICK" }, { emitStatus: false });
          await setConnectionProgress("Automation Running...");
          return;
        } catch (err) {
          lastAttachErr = err;
          const latestMid = await getLightState();
          if (latestMid.status !== "running" || latestMid.screeningTabId !== tabId) return;
          if (pass < MAX_ATTACH_RECOVERIES) {
            await setConnectionProgress(`Reconnecting to Screening Tab (${pass}/${MAX_ATTACH_RECOVERIES})...`);
            await sleepBg(300 * pass);
            continue;
          }
        }
      }

      if (lastAttachErr) {
        const latest = await getLightState();
        if (latest.status === "running" && latest.screeningTabId === tabId) {
          const snapshot = buildPausedSnapshot(latest, null, {
            pausedStatus: "error",
            tabId,
            tabUrl: url,
            isScreeningTab: true,
            patientId: patientId || latest.currentPatientId || "",
            sectionLabel: "Loading Screening Tab",
            errorCode: lastAttachErr?.code || "CONTENT_SCRIPT_UNREACHABLE",
            errorMessage: lastAttachErr.message,
            pendingAction: "Verify screening tab loaded and click Retry"
          });
          await appendError({
            code: lastAttachErr?.code || "CONTENT_SCRIPT_UNREACHABLE",
            stage: "Tab Manager",
            patientId,
            message: lastAttachErr.message,
            detail: `Tab #${tabId} (${url}) failed automatic attachment/readiness verification after ${MAX_ATTACH_RECOVERIES} passes.`
          });
          await saveState({
            status: "error",
            connectionMessage: "",
            lastStartMode: "resume",
            pausedSnapshot: snapshot,
            currentAction: "Paused — Waiting for screening tab readiness",
            lastError: `[${lastAttachErr?.code || "CONTENT_SCRIPT_UNREACHABLE"}] ${lastAttachErr.message}`
          });
        }
      }
    })();
    inFlightTabAttaches.set(tabId, attachJob);
    try {
      await attachJob;
    } finally {
      inFlightTabAttaches.delete(tabId);
    }
  }
}

/* --------------------------------------------------------------------------
 * Extension Lifecycle Initialization
 * -------------------------------------------------------------------------- */
async function initExtension(reason) {
  const existing = await chrome.storage.local.get([
    "nandSettings",
    "nandState",
    "nandTimer",
    "nandDevAuth",
    "nandLocalAdminSetupVersion"
  ]);
  if (!existing.nandSettings) {
    await chrome.storage.local.set({ nandSettings: DEFAULT_SETTINGS });
  } else if (
    reason === "update" &&
    existing.nandSettings.healthInfrastructure === "PETHIYA" &&
    existing.nandSettings.healthInfrastructureUserConfigured !== true
  ) {
    await chrome.storage.local.set({
      nandSettings: {
        ...existing.nandSettings,
        healthInfrastructure: ""
      }
    });
  }
  if (!existing.nandState) {
    await chrome.storage.local.set({ nandState: DEFAULT_STATE });
  }
  if (!existing.nandTimer) {
    // Persist initial timer object only on fresh install — never reset existing timer across restarts!
    await chrome.storage.local.set({ nandTimer: DEFAULT_TIMER });
  }
  if (existing.nandLocalAdminSetupVersion !== LOCAL_ADMIN_SETUP_VERSION) {
    // Reset only the local administrator credential once; preserve automation data and progress.
    await chrome.storage.local.set({
      nandDevAuth: DEFAULT_DEV_AUTH,
      nandLocalAdminSetupVersion: LOCAL_ADMIN_SETUP_VERSION
    });
  } else if (!existing.nandDevAuth || !existing.nandDevAuth.hashHex || !existing.nandDevAuth.saltHex) {
    await chrome.storage.local.set({ nandDevAuth: DEFAULT_DEV_AUTH });
  }
  await chrome.storage.local.remove(["nandLicense", "nandActivationOnboarding", "nandDeviceId"]);
  const currentState = existing.nandState ? { ...DEFAULT_STATE, ...existing.nandState } : DEFAULT_STATE;
  const { updateStatus: initUpdate } = await getRawLicenseAndUpdate();
  const licenseStatus = evaluateLicenseStatus(null, "", existing.nandSettings || DEFAULT_SETTINGS, initUpdate);
  const timerStatus = buildEffectiveTimerStatus(evaluateTimerStatus(existing.nandTimer || DEFAULT_TIMER));

  const accessBlockReason = getAutomationAccessBlockReason(
    existing.nandSettings || DEFAULT_SETTINGS,
    timerStatus,
    licenseStatus
  );
  if (accessBlockReason && (currentState.status === "running" || currentState.status === "awaiting_operator")) {
    await saveState({
      status: "paused",
      awaitingNewScreeningTab: false,
      pendingOperatorTask: null,
      connectionMessage: "",
      currentAction: accessBlockReason,
      lastError: `[AUTOMATION_ACCESS_BLOCKED] ${accessBlockReason}`
    });
  } else if (
    reason === "browser_startup" &&
    (currentState.status === "running" || currentState.status === "awaiting_operator")
  ) {
    // Preserve all saved progress cleanly across Chrome close & reopen so RESUME continues from exact step
    const snapshot =
      currentState.pausedSnapshot ||
      buildPausedSnapshot(currentState, null, {
        pausedStatus: "paused",
        sectionLabel: currentState.currentStage,
        pendingAction: "Browser restarted — click RESUME to restore from last unfinished step"
      });
    await saveState({
      status: "paused",
      awaitingNewScreeningTab: false,
      pendingOperatorTask: null,
      connectionMessage: "",
      lastStartMode: "resume",
      pausedSnapshot: snapshot,
      currentAction: "Saved progress restored after Chrome restart — click RESUME to continue"
    });
  } else {
    updateBadge(currentState);
  }
  await appendLog({
    level: "info",
    stage: "Extension Init",
    message: `${EXTENSION_OFFICIAL_NAME} v${getInstalledExtensionVersion()} initialized (${reason}).`
  });

  // Check for public extension updates without activation or device registration.
  checkForExtensionUpdatesOnline().catch(() => {});
}

let lastBackgroundUpdateAttemptAt = 0;

// Lightweight background access and stale watchdog check
setInterval(async () => {
  try {
    const now = Date.now();
    const { state, settings, timerStatus, licenseStatus, updateStatus } = await getStateSettingsTimer();
    const blockReason = getAutomationAccessBlockReason(settings, timerStatus, licenseStatus);
    if (blockReason && (state.status === "running" || state.status === "awaiting_operator")) {
      await notifyTabsOfExpiryIfRunning(state, timerStatus, licenseStatus);
    } else if (state.awaitingNewScreeningTab && state.status === "running") {
      await checkStaleNewTabWatchdog(state);
    }

    if (
      (!updateStatus.lastCheckedAt || now - updateStatus.lastCheckedAt >= UPDATE_CHECK_INTERVAL_MS) &&
      now - lastBackgroundUpdateAttemptAt >= 120000
    ) {
      lastBackgroundUpdateAttemptAt = now;
      checkForExtensionUpdatesOnline().catch(() => {});
    }
  } catch (_) {}
}, 15000);

chrome.runtime.onInstalled.addListener((details) => {
  initExtension(details?.reason || "installed").catch(() => {});
});

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    initExtension("browser_startup").catch(() => {});
  });
}

/* --------------------------------------------------------------------------
 * Multi-Tab Detection: Detect newly opened CHO Screening tab via Tabs API
 * -------------------------------------------------------------------------- */
chrome.tabs.onCreated.addListener(async (tab) => {
  const candidateUrl = getTabUrl(tab);
  if (!isScreeningUrl(candidateUrl)) return;
  const state = await getLightState();
  if (state.status !== "running" && !state.awaitingNewScreeningTab) return;
  await attachToScreeningTab(tab.id, candidateUrl, false);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
  const tabUrl = changeInfo.url || getTabUrl(tab);
  if (!isAuthorizedPortalUrl(tabUrl)) return;
  const { state, settings, timerStatus, licenseStatus } = await getStateSettingsTimer();
  const accessBlocked = Boolean(getAutomationAccessBlockReason(settings, timerStatus, licenseStatus));

  // 1. Detect newly opened or SPA-navigated CHO Screening tab
  if (isScreeningUrl(tabUrl) && (state.status === "running" || state.awaitingNewScreeningTab)) {
    if (accessBlocked) return;
    if (changeInfo.status === "loading" && !changeInfo.url) {
      if (state.screeningTabId !== tabId || state.awaitingNewScreeningTab) {
        await setConnectionProgress("Waiting for Portal to Load...", {
          screeningTabId: tabId,
          activeTabId: tabId,
          portalConnected: true,
          portalUrl: tabUrl
        });
      }
      return;
    }
    const shouldKick = changeInfo.status === "complete" || Boolean(changeInfo.url);
    await attachToScreeningTab(tabId, tabUrl, shouldKick);
    return;
  }

  // 2. Handle Members tab reload, SPA return, or portal refresh — reconnect automatically!
  // Never let a screening tab that redirected to /members steal membersTabId from an already-open original Members tab.
  if (isMembersUrl(tabUrl) && (changeInfo.status === "complete" || Boolean(changeInfo.url))) {
    const existingOtherMembersTab =
      state.membersTabId && state.membersTabId !== tabId ? await getTabSafe(state.membersTabId) : null;
    const isRedirectedScreeningTab =
      Boolean(state.screeningTabId && state.screeningTabId === tabId) &&
      Boolean(existingOtherMembersTab && isMembersUrl(getTabUrl(existingOtherMembersTab)));
    const isTrackedMembers =
      !isRedirectedScreeningTab &&
      (state.membersTabId === tabId ||
        (!state.membersTabId && state.activeTabId === tabId) ||
        !state.membersTabId ||
        !existingOtherMembersTab);
    if (isTrackedMembers) {
      await saveState({
        membersTabId: tabId,
        activeTabId: state.screeningTabId ? state.activeTabId : tabId,
        portalConnected: true,
        portalUrl: tabUrl,
        currentTabLabel: state.screeningTabId ? state.currentTabLabel : buildTabLabel(tabId, tabUrl)
      });
      if (!accessBlocked && state.status === "running" && !state.screeningTabId && !state.awaitingNewScreeningTab) {
        if (!inFlightTabAttaches.has(tabId)) {
          const membersJob = (async () => {
            try {
              const readyInfo = await ensureTabAttachedAndReady(tabId, {
                overallTimeoutMs: 40000,
                maxAttachAttempts: 6,
                waitForPageReady: true,
                expectedMode: "members",
                emitStatus: true
              });
              const fresh = await getLightState();
              if (fresh.status === "running" && !fresh.screeningTabId && !fresh.awaitingNewScreeningTab) {
                if (!readyInfo?.ping?.isLoopActive) {
                  await sendToTab(tabId, { type: "RUN_TICK" }, { emitStatus: false });
                }
                await setConnectionProgress("Automation Running...");
              }
            } catch (_) {}
          })();
          inFlightTabAttaches.set(tabId, membersJob);
          try {
            await membersJob;
          } finally {
            inFlightTabAttaches.delete(tabId);
          }
        }
      }
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (intentionallyClosingTabIds.has(tabId)) {
    intentionallyClosingTabIds.delete(tabId);
    return;
  }

  const state = await getLightState();

  if (state.screeningTabId === tabId) {
    clearNewTabWatchdog();
    const membersTab = await getTabSafe(state.membersTabId);
    const patch = {
      screeningTabId: null,
      screeningTabPatientId: null,
      activeTabId: membersTab ? membersTab.id : null,
      currentTabLabel: membersTab ? buildTabLabel(membersTab.id, membersTab.url) : "Not Connected",
      portalConnected: Boolean(membersTab),
      portalUrl: membersTab?.url || "",
      awaitingNewScreeningTab: false,
      awaitingNewScreeningTabSince: null,
      pendingOperatorTask: null
    };
    if (state.status === "running" || state.status === "awaiting_operator") {
      patch.status = "paused";
      patch.lastStartMode = "resume";
      patch.connectionMessage = "";
      patch.currentAction = "Paused — Screening tab closed unexpectedly. Click RESUME to recover.";
      patch.pausedSnapshot = buildPausedSnapshot(state, null, {
        pausedStatus: "paused",
        tabId: membersTab ? membersTab.id : null,
        tabUrl: state.portalUrl || "",
        isScreeningTab: true,
        sectionLabel: state.currentStage,
        errorCode: "SCREENING_TAB_CLOSED",
        errorMessage: `Screening tab #${tabId} was closed before patient completion.`,
        pendingAction: "Reopen patient screening tab or resume from NCD Members"
      });
      await appendLog({
        level: "warn",
        stage: "Tab Manager",
        patientId: state.currentPatientLabel || state.currentPatientId,
        message: `Screening tab #${tabId} closed unexpectedly while automation was active. Paused safely with exact checkpoint preserved (patient NOT marked completed).`
      });
    }
    await saveState(patch);
    return;
  }

  if (state.membersTabId === tabId) {
    // Check if another NCD Members tab is already open so we can re-bind without interrupting
    const fallbackMembers = await findMembersTab(null, tabId);
    if (fallbackMembers) {
      await saveState({
        membersTabId: fallbackMembers.id,
        activeTabId: state.screeningTabId || fallbackMembers.id,
        portalConnected: true
      });
      return;
    }

    // If a screening tab is currently active and running, do NOT abort the in-flight patient screening!
    // Clear membersTabId so RETURN_TO_MEMBERS_TAB safely recovers the Members page upon completion without losing progress.
    const liveScreeningTab = state.screeningTabId ? await getTabSafe(state.screeningTabId) : null;
    if (liveScreeningTab && state.status === "running") {
      await saveState({
        membersTabId: null,
        activeTabId: liveScreeningTab.id,
        portalConnected: true
      });
      await appendLog({
        level: "warn",
        stage: "Tab Manager",
        patientId: state.currentPatientLabel || state.currentPatientId,
        message: `Original NCD Members tab #${tabId} was closed while CHO Screening tab #${liveScreeningTab.id} is active. Will safely reopen NCD Members page after completion without losing progress.`
      });
      return;
    }

    clearNewTabWatchdog();
    const nextStatus =
      state.status === "running" || state.status === "awaiting_operator" ? "paused" : state.status;
    await saveState({
      membersTabId: null,
      activeTabId: state.screeningTabId || null,
      portalConnected: Boolean(state.screeningTabId),
      status: nextStatus,
      awaitingNewScreeningTab: false,
      awaitingNewScreeningTabSince: null,
      pendingOperatorTask: nextStatus === "paused" ? null : state.pendingOperatorTask,
      currentAction: nextStatus === "paused" ? "Paused — NCD Members tab closed" : state.currentAction
    });
    if (nextStatus === "paused") {
      await appendLog({
        level: "warn",
        stage: "Tab Manager",
        patientId: state.currentPatientId,
        message: "Original NCD Members tab was closed. Automation paused safely."
      });
    }
  }
});

/* --------------------------------------------------------------------------
 * Runtime Message Router
 * -------------------------------------------------------------------------- */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then((res) => sendResponse({ ok: true, ...res }))
    .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
  return true;
});

async function handleMessage(msg, sender) {
  // Fast-path high-frequency lightweight RPCs so they never deserialize all 18 storage keys
  // (including large Excel workbooks, logs, and patient record histories).
  if (msg.type === "GET_SETTINGS_ONLY") {
    const res = await chrome.storage.local.get(["nandSettings"]);
    const settings = deepMergeSettings(DEFAULT_SETTINGS, res.nandSettings || {});
    return { settings };
  }
  if (msg.type === "GET_LOOP_DATA") {
    const needExcel = !msg.knownExcelRevision || msg.knownExcelRevision !== excelDataRevision;
    const needRecords = !msg.knownRecordsRevision || msg.knownRecordsRevision !== patientRecordsRevision;
    const keys = [
      "nandSettings",
      "nandState",
      "nandTimer",
      "nandUpdateStatus",
      "nandCompletedIds",
      "nandSkippedIds",
      "nandDisabledSkippedIds",
      "nandNeedsAttention",
      "nandFailed"
    ];
    if (needExcel) keys.push("nandExcelData");
    if (needRecords) keys.push("nandPatientRecords");

    const raw = await chrome.storage.local.get(keys);
    const settings = deepMergeSettings(DEFAULT_SETTINGS, raw.nandSettings || {});
    let state = { ...DEFAULT_STATE, ...(raw.nandState || {}) };
    const completedIds = Array.isArray(raw.nandCompletedIds) ? raw.nandCompletedIds : [];
    const skippedIds = Array.isArray(raw.nandSkippedIds) ? raw.nandSkippedIds : [];
    const disabledSkippedIds = deduplicateDisabledSkippedList(raw.nandDisabledSkippedIds, skippedIds);
    const needsAttentionIds = Array.isArray(raw.nandNeedsAttention) ? raw.nandNeedsAttention : [];
    const failedIds = Array.isArray(raw.nandFailed) ? raw.nandFailed : [];

    state.completedCount = completedIds.length;
    state.disabledSkippedCount = disabledSkippedIds.length;
    state.fillCbacSkippedCount = countUniqueSkippedByPredicate(skippedIds, isFillCbacSkipEntry);
    state.skippedCount = state.disabledSkippedCount;
    state.needsAttentionCount = needsAttentionIds.length;
    state.disabledSectionsPatientCount = needsAttentionIds.filter((n) => n?.category === "disabled_sections").length;
    state.failedCount = failedIds.length;

    if (state.awaitingNewScreeningTab && state.status === "running") {
      const handledStale = await checkStaleNewTabWatchdog(state);
      if (handledStale) {
        state = await getLightState();
      }
    }

    const updateStatus = {
      ...DEFAULT_UPDATE_STATUS,
      currentVersion: getInstalledExtensionVersion(),
      ...(raw.nandUpdateStatus || {})
    };
    const licenseStatus = evaluateLicenseStatus(null, "", settings, updateStatus);
    const timerStatus = buildEffectiveTimerStatus(evaluateTimerStatus(raw.nandTimer));
    const accessStatus = buildAccessStatus(settings, timerStatus, licenseStatus, updateStatus);

    if (!accessStatus.allowed && (state.status === "running" || state.status === "awaiting_operator")) {
      state = await saveState({
        status: "paused",
        connectionMessage: "",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        lastError: `[${licenseStatus?.code || "AUTOMATION_ACCESS_EXPIRED"}] ${accessStatus.message || EXPIRY_MESSAGE}`,
        currentAction: accessStatus.message || EXPIRY_MESSAGE
      });
    }

    return {
      settings,
      state,
      timerStatus,
      licenseStatus,
      updateStatus,
      accessStatus,
      completedIds,
      skippedIds,
      disabledSkippedIds,
      needsAttentionIds,
      failedIds,
      excelRevision: excelDataRevision,
      excelUnchanged: !needExcel,
      excelData: needExcel
        ? raw.nandExcelData && typeof raw.nandExcelData === "object" && !Array.isArray(raw.nandExcelData)
          ? raw.nandExcelData
          : null
        : undefined,
      recordsRevision: patientRecordsRevision,
      recordsUnchanged: !needRecords,
      patientRecords: needRecords
        ? raw.nandPatientRecords && typeof raw.nandPatientRecords === "object" && !Array.isArray(raw.nandPatientRecords)
          ? raw.nandPatientRecords
          : {}
        : undefined
    };
  }
  if (msg.type === "CONTENT_LOG") {
    const log = await appendLog(msg.entry || {});
    return { log };
  }
  if (msg.type === "CLEAR_RESUME_CHECKPOINT") {
    const nextState = await saveState({ activeResumeCheckpoint: null });
    return { state: nextState };
  }
  if (msg.type === "CHECK_ACCESS_STATUS") {
    const { settings, timerStatus, licenseStatus, updateStatus } = await getStateSettingsTimer();
    return buildAccessStatus(settings, timerStatus, licenseStatus, updateStatus);
  }
  if (msg.type === "CONTENT_STATUS") {
    const currentState = await getLightState();
    const tabId = sender.tab ? sender.tab.id : currentState.activeTabId;
    const url = sender.tab?.url || currentState.portalUrl;
    const screening = isScreeningUrl(url);
    const members = isMembersUrl(url);

    const isTerminalOrPaused =
      currentState.status === "paused" ||
      currentState.status === "idle" ||
      currentState.status === "completed" ||
      currentState.status === "error";
    if (isTerminalOrPaused && msg.status !== "completed" && msg.status !== "paused" && msg.status !== "error") {
      return { state: currentState, ignoredStale: true };
    }

    const patch = {
      activeTabId: tabId,
      portalConnected: true,
      portalUrl: url,
      currentTabLabel: buildTabLabel(tabId, url)
    };
    if (members && tabId) {
      const isRedirectedScreening =
        Boolean(currentState.screeningTabId && currentState.screeningTabId === tabId) &&
        Boolean(currentState.membersTabId && currentState.membersTabId !== tabId);
      if (!isRedirectedScreening) {
        patch.membersTabId = tabId;
      }
    }
    if (screening && tabId) {
      clearNewTabWatchdog();
      patch.screeningTabId = tabId;
      patch.screeningTabPatientId = extractPatientId(url) || currentState.screeningTabPatientId || null;
      patch.awaitingNewScreeningTab = false;
      patch.awaitingNewScreeningTabSince = null;
    }
    if (msg.currentPatientId !== undefined) patch.currentPatientId = msg.currentPatientId;
    if (msg.currentEkavachId !== undefined) patch.currentEkavachId = msg.currentEkavachId;
    if (msg.currentPatientName !== undefined) patch.currentPatientName = msg.currentPatientName;
    if (msg.currentSeqIndex !== undefined) patch.currentSeqIndex = msg.currentSeqIndex;
    if (msg.currentPatientLabel !== undefined) patch.currentPatientLabel = msg.currentPatientLabel;
    if (msg.portalCursorIndex !== undefined) patch.portalCursorIndex = msg.portalCursorIndex;
    if (msg.currentPortalRowNumber !== undefined) patch.currentPortalRowNumber = msg.currentPortalRowNumber;
    if (msg.currentStage !== undefined) patch.currentStage = msg.currentStage;
    if (msg.currentField !== undefined) patch.currentField = msg.currentField;
    if (msg.currentExcelRow !== undefined) patch.currentExcelRow = msg.currentExcelRow;
    if (msg.currentAction !== undefined) patch.currentAction = msg.currentAction;
    if (msg.connectionMessage !== undefined) patch.connectionMessage = msg.connectionMessage;
    if (msg.status !== undefined) patch.status = msg.status;
    if (msg.pendingOperatorTask !== undefined) patch.pendingOperatorTask = msg.pendingOperatorTask;
    if (msg.lastError !== undefined) patch.lastError = msg.lastError;
    if (msg.lastSuccessfulSave !== undefined) patch.lastSuccessfulSave = msg.lastSuccessfulSave;

    const nextState = await saveState(patch);
    return { state: nextState };
  }

  if (msg.type === "CONTENT_SCAN_METRICS") {
    return await applyScanMetricsUpdate(msg);
  }

  if (msg.type === "CANCEL_NEW_TAB_WAIT") {
    clearNewTabWatchdog();
    const nextState = await saveState({ awaitingNewScreeningTab: false, awaitingNewScreeningTabSince: null });
    return { state: nextState };
  }

  if (msg.type === "RETURN_TO_MEMBERS_TAB") {
    const rawLight = await chrome.storage.local.get(["nandState", "nandCompletedIds"]);
    const lightState = { ...DEFAULT_STATE, ...(rawLight.nandState || {}) };
    const completedIds = Array.isArray(rawLight.nandCompletedIds) ? rawLight.nandCompletedIds : [];
    const data = { state: lightState, completedIds };

    clearNewTabWatchdog();
    const tabToCloseId = sender.tab ? sender.tab.id : data.state.screeningTabId;
    const isBatchFinished = Boolean(msg.finishedAll || data.state.status === "completed");
    const shouldContinue = msg.shouldContinue !== false && !isBatchFinished;
    const shouldRefresh = msg.refreshList === true;

    // Always prefer the original kept-open NCD Members tab (excluding the completed screening tab itself)
    let membersTab = await findMembersTab(data.state.membersTabId, tabToCloseId);
    let recoveredClosedMembersTab = false;

    // If the original NCD Members tab was accidentally closed, recover safely by opening MEMBERS_URL
    // in a new tab WITHOUT losing completedIds, currentSeqIndex, or Excel progress!
    if (!membersTab && tabToCloseId) {
      try {
        if (chrome.tabs && typeof chrome.tabs.create === "function") {
          const created = await chrome.tabs.create({ url: MEMBERS_URL, active: true });
          if (created && created.id != null) {
            membersTab = created;
            recoveredClosedMembersTab = true;
            await appendLog({
              level: "info",
              stage: "Tab Manager",
              patientId: msg.patientId || data.state.currentPatientLabel || "",
              message: `Original NCD Members tab was not open; safely reopened NCD Members tab #${created.id} with all progress preserved.`
            });
          }
        }
      } catch (_) {}
    }

    if (membersTab && tabToCloseId && membersTab.id !== tabToCloseId) {
      // Verify strict safety gate BEFORE closing the screening tab (never closes Members tab, unrelated tabs,
      // or incomplete/unpersisted screening tabs!)
      let closeCheck = { allowed: false, reason: "closeScreeningTab disabled" };
      if (msg.closeScreeningTab !== false) {
        closeCheck = await canSafelyCloseScreeningTab(tabToCloseId, membersTab.id, msg, data);
      }

      // Update state FIRST (clearing screeningTabId before removal so chrome.tabs.onRemoved never races!)
      const returnStatePatch = {
        screeningTabId: null,
        screeningTabPatientId: null,
        membersTabId: membersTab.id,
        activeTabId: membersTab.id,
        currentTabLabel: buildTabLabel(membersTab.id, getTabUrl(membersTab) || MEMBERS_URL),
        portalConnected: true,
        portalUrl: getTabUrl(membersTab) || MEMBERS_URL,
        awaitingNewScreeningTab: false,
        awaitingNewScreeningTabSince: null,
        currentPatientId: null,
        currentEkavachId: null,
        currentPatientName: "",
        currentField: ""
      };
      if (!isBatchFinished) {
        returnStatePatch.currentStage = shouldRefresh
          ? "Refreshing NCD Members List"
          : recoveredClosedMembersTab
          ? "Recovering NCD Members Tab"
          : "Returning to NCD Members List";
        returnStatePatch.currentAction = shouldRefresh
          ? `Reloading NCD Members list for ${data.state.currentPatientLabel || "next sequential patient"}`
          : `Returning to NCD Members list for ${data.state.currentPatientLabel || "next sequential patient"}`;
      }
      await saveState(returnStatePatch);

      // Switch focus back to the original (or recovered) NCD Members tab FIRST
      await focusTabAndWindowSafely(membersTab);

      // Close ONLY the verified completed screening tab
      let closedScreeningTab = false;
      if (msg.closeScreeningTab !== false) {
        if (closeCheck.allowed) {
          closedScreeningTab = await closeVerifiedScreeningTabSafely(tabToCloseId);
          if (closedScreeningTab) {
            await appendLog({
              level: "info",
              stage: "Tab Manager",
              patientId: msg.patientId || closeCheck.patientId || data.state.currentPatientLabel || "",
              message: `Automatically closed completed CHO Screening tab #${tabToCloseId} and returned to NCD Members tab #${membersTab.id}.`
            });
          }
        } else {
          await appendLog({
            level: "warn",
            stage: "Tab Manager",
            patientId: msg.patientId || data.state.currentPatientLabel || "",
            message: `Skipped closing tab #${tabToCloseId}: ${closeCheck.reason}`
          });
        }
      }

      if (shouldContinue) {
        if (shouldRefresh) {
          await setConnectionProgress("Waiting for Portal to Load...");
          await chrome.tabs.reload(membersTab.id);
        } else {
          // Wait until the Members page is ready and its patient list is accessible, then start the next eligible patient
          const MAX_RETURN_RECOVERIES = 3;
          let lastReturnErr = null;
          let returnTabId = membersTab.id;
          for (let pass = 1; pass <= MAX_RETURN_RECOVERIES; pass++) {
            try {
              if (pass > 1) {
                const refound = await findMembersTab(returnTabId);
                if (refound && refound.id) {
                  returnTabId = refound.id;
                  await focusTabAndWindowSafely(refound);
                }
              }
              const liveMembersTab = await getTabSafe(returnTabId);
              const quickPing =
                !recoveredClosedMembersTab && liveMembersTab && liveMembersTab.status === "complete"
                  ? await pingTabContentScript(returnTabId, 600)
                  : null;
              let readyPing = quickPing;
              if (
                !quickPing ||
                quickPing.isLoading ||
                quickPing.readyState !== "complete" ||
                quickPing.pageType !== "members" ||
                !quickPing.membersReady
              ) {
                const readyInfo = await ensureTabAttachedAndReady(returnTabId, {
                  overallTimeoutMs: recoveredClosedMembersTab ? 35000 : 25000,
                  maxAttachAttempts: 6,
                  waitForPageReady: true,
                  expectedMode: "members",
                  emitStatus: true
                });
                readyPing = readyInfo?.ping || null;
              }
              const latestAfterReturn = await getLightState();
              if (latestAfterReturn.status === "running" && !latestAfterReturn.screeningTabId) {
                if (!readyPing || !readyPing.isLoopActive) {
                  await sendToTab(returnTabId, { type: "RUN_TICK" }, { emitStatus: false });
                }
                if (!quickPing) {
                  await setConnectionProgress("Automation Running...");
                }
              }
              lastReturnErr = null;
              break;
            } catch (err) {
              lastReturnErr = err;
              const latestMid = await getLightState();
              if (latestMid.status !== "running") {
                lastReturnErr = null;
                break;
              }
              if (pass < MAX_RETURN_RECOVERIES) {
                await setConnectionProgress(`Reconnecting to NCD Members Tab (${pass}/${MAX_RETURN_RECOVERIES})...`);
                await sleepBg(150 * pass);
              }
            }
          }
          if (lastReturnErr) {
            const latest = await getLightState();
            if (latest.status === "running") {
              await saveState({
                status: "error",
                connectionMessage: "",
                lastStartMode: "resume",
                lastError: `[CONTENT_SCRIPT_UNREACHABLE] ${lastReturnErr.message}`,
                currentAction: lastReturnErr.message
              });
            }
          }
        }
      }
      return {
        returnedToMembersTab: true,
        tabId: membersTab.id,
        closedScreeningTab,
        closedTabId: closedScreeningTab ? tabToCloseId : null,
        recoveredClosedMembersTab,
        refreshed: shouldRefresh
      };
    }

    // Same-tab fallback (only when Members tab could not be created separately and screening ran in-place)
    if (tabToCloseId) {
      const sameTabPatch = {
        screeningTabId: null,
        screeningTabPatientId: null,
        membersTabId: tabToCloseId,
        activeTabId: tabToCloseId,
        awaitingNewScreeningTab: false,
        awaitingNewScreeningTabSince: null,
        currentPatientId: null,
        currentEkavachId: null,
        currentPatientName: "",
        currentField: ""
      };
      if (!isBatchFinished) {
        sameTabPatch.currentStage = "Returning to NCD Members";
        sameTabPatch.currentAction = `Navigating back to NCD Members list for ${data.state.currentPatientLabel || "next sequential patient"}`;
      }
      await saveState(sameTabPatch);
      await chrome.tabs.update(tabToCloseId, { url: MEMBERS_URL, active: true });
      if (shouldContinue) {
        try {
          const readyInfo = await ensureTabAttachedAndReady(tabToCloseId, {
            overallTimeoutMs: 30000,
            maxAttachAttempts: 6,
            waitForPageReady: true,
            expectedMode: "members",
            emitStatus: true
          });
          const latestAfterNav = await getLightState();
          if (latestAfterNav.status === "running" && !latestAfterNav.screeningTabId) {
            if (!readyInfo?.ping?.isLoopActive) {
              await sendToTab(tabToCloseId, { type: "RUN_TICK" }, { emitStatus: false });
            }
          }
        } catch (_) {}
      }
    }
    return { returnedToMembersTab: true, closedScreeningTab: false, tabId: tabToCloseId || null };
  }

  const data = await getStorageData();

  switch (msg.type) {
    case "CONTENT_READY": {
      const tabId = sender.tab?.id || null;
      const url = msg.url || sender.tab?.url || "";
      const screening = isScreeningUrl(url);
      const members = isMembersUrl(url);
      const patientId = screening ? extractPatientId(url) : null;

      await appendLog({
        level: "info",
        stage: "Content Script",
        patientId,
        message: `Content script injected on ${screening ? "CHO Screening" : members ? "NCD Members" : "eKavach"} tab #${tabId || "?"}.`
      });

      // Duplicate screening tab guard on content script mount
      if (screening && tabId && patientId && data.state.screeningTabId && data.state.screeningTabId !== tabId && !intentionallyClosingTabIds.has(data.state.screeningTabId)) {
        const existingTab = await getTabSafe(data.state.screeningTabId);
        const existingUrl = existingTab ? getTabUrl(existingTab) : "";
        const existingPid = existingUrl && isScreeningUrl(existingUrl) ? extractPatientId(existingUrl) : "";
        if (existingTab && existingPid && String(existingPid).toUpperCase() === String(patientId).toUpperCase()) {
          await closeVerifiedScreeningTabSafely(tabId);
          await focusTabAndWindowSafely(existingTab);
          await appendLog({
            level: "info",
            stage: "Tab Manager",
            patientId,
            message: `Closed duplicate CHO Screening tab #${tabId} for Patient ${patientId} and focused existing screening tab #${existingTab.id}.`
          });
          return { state: data.state, shouldRun: false, duplicateClosed: true, timerStatus: data.timerStatus, accessBlocked: false };
        }
      }

      const patch = {
        portalConnected: true,
        portalUrl: url
      };
      let isRedirectedScreeningOnMembers = false;
      if (members && tabId) {
        const existingOtherMembers =
          data.state.membersTabId && data.state.membersTabId !== tabId
            ? await getTabSafe(data.state.membersTabId)
            : null;
        isRedirectedScreeningOnMembers =
          Boolean(data.state.screeningTabId && data.state.screeningTabId === tabId) &&
          Boolean(existingOtherMembers && isMembersUrl(getTabUrl(existingOtherMembers)));
        if (!isRedirectedScreeningOnMembers && (!existingOtherMembers || !isMembersUrl(getTabUrl(existingOtherMembers)))) {
          patch.membersTabId = tabId;
        }
        if (!data.state.screeningTabId && !isRedirectedScreeningOnMembers) {
          patch.activeTabId = tabId;
          patch.currentTabLabel = buildTabLabel(tabId, url);
        }
      }
      if (screening && tabId && (data.state.status === "running" || data.state.awaitingNewScreeningTab)) {
        clearNewTabWatchdog();
        patch.screeningTabId = tabId;
        patch.screeningTabPatientId = patientId || data.state.screeningTabPatientId || null;
        patch.activeTabId = tabId;
        patch.currentTabLabel = buildTabLabel(tabId, url);
        patch.currentPatientId = patientId || data.state.currentPatientId;
        patch.awaitingNewScreeningTab = false;
        patch.currentStage = "Detecting Active Section";
        patch.currentAction = `Screening tab #${tabId} ready — detecting available sections`;
      }

      const nextState = await saveState(patch);
      const accessBlocked = Boolean(getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus));
      const shouldRun =
        !accessBlocked &&
        nextState.status === "running" &&
        !isRedirectedScreeningOnMembers &&
        (screening || (members && !nextState.screeningTabId && !nextState.awaitingNewScreeningTab));
      return { state: nextState, shouldRun, timerStatus: data.timerStatus, licenseStatus: data.licenseStatus, accessBlocked };
    }

    case "CONTENT_ROUTE_CHANGED": {
      const tabId = sender.tab?.id || null;
      const url = msg.url || getTabUrl(sender.tab);
      if (!tabId || !isAuthorizedPortalUrl(url)) {
        return { state: data.state, shouldRun: false };
      }
      const screening = isScreeningUrl(url);
      const members = isMembersUrl(url);
      const patientId = screening ? extractPatientId(url) : null;
      const patch = {
        portalConnected: true,
        portalUrl: url
      };
      let isRedirectedScreeningOnMembers = false;
      if (members) {
        const existingOtherMembers =
          data.state.membersTabId && data.state.membersTabId !== tabId
            ? await getTabSafe(data.state.membersTabId)
            : null;
        isRedirectedScreeningOnMembers =
          Boolean(data.state.screeningTabId && data.state.screeningTabId === tabId) &&
          Boolean(existingOtherMembers && isMembersUrl(getTabUrl(existingOtherMembers)));

        // If the screening tab redirected in-place to /members while the original Members tab is still open,
        // keep membersTabId pointing to the original Members tab and keep screeningTabId until RETURN_TO_MEMBERS_TAB closes it!
        if (!isRedirectedScreeningOnMembers) {
          patch.membersTabId = tabId;
          if (data.state.screeningTabId === tabId) {
            patch.screeningTabId = null;
            patch.screeningTabPatientId = null;
          }
          if (!data.state.screeningTabId || data.state.screeningTabId === tabId) {
            patch.activeTabId = tabId;
            patch.currentTabLabel = buildTabLabel(tabId, url);
          }
        }
      } else if (screening) {
        clearNewTabWatchdog();
        patch.screeningTabId = tabId;
        patch.screeningTabPatientId = patientId || data.state.screeningTabPatientId || null;
        patch.activeTabId = tabId;
        patch.currentTabLabel = buildTabLabel(tabId, url);
        patch.awaitingNewScreeningTab = false;
        if (patientId) patch.currentPatientId = patientId;
      }
      const nextState = await saveState(patch);
      const accessBlocked = Boolean(getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus));
      const shouldRun =
        !accessBlocked &&
        nextState.status === "running" &&
        !isRedirectedScreeningOnMembers &&
        (screening || (members && !nextState.screeningTabId && !nextState.awaitingNewScreeningTab));
      return { state: nextState, shouldRun };
    }

    case "CHECK_ACCESS_STATUS": {
      return buildAccessStatus(data.settings, data.timerStatus, data.licenseStatus, data.updateStatus);
    }

    case "CHECK_FOR_UPDATES": {
      const updateStatus = await checkForExtensionUpdatesOnline();
      const refreshed = await getStateSettingsTimer();
      const accessStatus = buildAccessStatus(
        refreshed.settings,
        refreshed.timerStatus,
        refreshed.licenseStatus,
        updateStatus
      );
      return { updateStatus, accessStatus };
    }

    case "DOWNLOAD_UPDATE": {
      assertTrustedExtensionPage(sender);
      return await downloadAndVerifyReleaseZip();
    }

    case "CONTENT_TIMER_EXPIRED_PAUSE": {
      clearNewTabWatchdog();
      const pauseTitle = data.licenseStatus?.title || EXPIRY_TITLE;
      const pauseMsg = data.licenseStatus?.message || EXPIRY_MESSAGE;
      const pauseCode = data.licenseStatus?.code || "AUTOMATION_ACCESS_EXPIRED";
      const snapshot = buildPausedSnapshot(data.state, sender, {
        ...(msg.pauseContext || {}),
        pausedStatus: "paused",
        sectionLabel: msg.sectionLabel || data.state.currentStage,
        errorCode: pauseCode,
        errorMessage: `${pauseTitle}. ${pauseMsg}`,
        pendingAction: pauseMsg
      });
      const nextState = await saveState({
        status: "paused",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        pausedSnapshot: snapshot,
        currentAction: `${pauseTitle} — ${pauseMsg}`,
        lastError: `[${pauseCode}] ${pauseTitle}. ${pauseMsg}`
      });
      await appendLog({
        level: "warn",
        stage: "Access Timer",
        patientId: data.state.currentPatientLabel || data.state.currentPatientId,
        message: `${pauseTitle}. Automation paused safely with all Excel records and progress preserved.`
      });
      return { state: nextState, timerStatus: data.timerStatus, licenseStatus: data.licenseStatus };
    }

    case "GET_ALL_DATA": {
      if (data.state.awaitingNewScreeningTab && data.state.status === "running") {
        const handledStale = await checkStaleNewTabWatchdog(data.state);
        if (handledStale) {
          const refreshed = await getStorageData();
          data.state = refreshed.state;
        }
      }

      const accessStatus = buildAccessStatus(data.settings, data.timerStatus, data.licenseStatus, data.updateStatus);

      // Fast-path for content scripts: NEVER run chrome.tabs.query({}) or mutate nandState on every loop tick!
      // NEVER expose auth metadata or password hashes to content scripts!
      if (sender && sender.tab) {
        return {
          ...data,
          accessStatus
        };
      }

      const portalTab = await findActivePortalTab(data.state);
      const membersTab = await findMembersTab(data.state.membersTabId);
      const portalConnected = Boolean(portalTab);
      const portalUrl = portalTab ? getTabUrl(portalTab) : "";
      const tabLabel = portalTab ? buildTabLabel(portalTab.id, portalUrl) : "Not Connected";

      if (
        portalConnected !== data.state.portalConnected ||
        portalUrl !== data.state.portalUrl ||
        tabLabel !== data.state.currentTabLabel ||
        (membersTab && data.state.membersTabId !== membersTab.id)
      ) {
        data.state = await saveState({
          portalConnected,
          portalUrl,
          membersTabId: membersTab ? membersTab.id : data.state.membersTabId,
          activeTabId: portalTab ? portalTab.id : data.state.activeTabId,
          currentTabLabel: tabLabel
        });
      }

      if (accessStatus.allowed === false && (data.state.status === "running" || data.state.status === "awaiting_operator")) {
        await notifyTabsOfExpiryIfRunning(data.state, data.timerStatus, data.licenseStatus);
        data.state = await getLightState();
      }

      const rawAuth = await getRawDevAuth();
      return {
        ...data,
        accessStatus,
        authStatus: buildPublicAuthStatus(rawAuth)
      };
    }

    /* ----------------------------------------------------------------------
     * Local administrator password & day-based timer protected RPCs
     * ---------------------------------------------------------------------- */
    case "DEV_SETUP_PASSWORD": {
      assertTrustedExtensionPage(sender);
      const rawAuth = await getRawDevAuth();
      if (rawAuth.hashHex && rawAuth.saltHex) {
        throw new Error("Local administrator password is already configured. Verify it to unlock settings.");
      }
      const newPassword = String(msg.password || "");
      const confirmPassword = String(msg.confirmPassword ?? msg.password ?? "");
      if (newPassword.length < 8) {
        throw new Error("Local administrator password must be at least 8 characters long.");
      }
      if (newPassword !== confirmPassword) {
        throw new Error("Passwords do not match. Please re-enter carefully.");
      }
      const saltHex = generateRandomHex(16);
      const hashHex = await derivePasswordHashHex(newPassword, saltHex, PBKDF2_ITERATIONS);
      const nowIso = new Date().toISOString();
      const savedAuth = {
        algorithm: "PBKDF2-SHA256",
        iterations: PBKDF2_ITERATIONS,
        saltHex,
        hashHex,
        failedAttempts: 0,
        lockoutUntil: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      await chrome.storage.local.set({ nandDevAuth: savedAuth });
      const session = issueDevSessionToken(msg.scope || "developer");
      await appendLog({
        level: "success",
        stage: "Developer Auth",
        message: "Local administrator password configured with salted PBKDF2-SHA-256 hash."
      });
      return {
        devToken: session.devToken,
        scope: session.scope,
        expiresAt: session.expiresAt,
        authStatus: buildPublicAuthStatus(savedAuth)
      };
    }

    case "DEV_VERIFY_PASSWORD": {
      assertTrustedExtensionPage(sender);
      const rawAuth = await getRawDevAuth();
      if (!rawAuth.hashHex || !rawAuth.saltHex) {
        throw new Error("Local administrator password has not been set yet. Complete first-time setup first.");
      }
      const now = Date.now();
      if (rawAuth.lockoutUntil && rawAuth.lockoutUntil > now) {
        const mins = Math.ceil((rawAuth.lockoutUntil - now) / 60000);
        throw new Error(
          `Too many failed password attempts. Protected settings are temporarily locked for ~${mins} minute(s).`
        );
      }
      const candidate = String(msg.password || "");
      if (!candidate) {
        throw new Error("Please enter your local administrator password.");
      }
      const candidateHash = await derivePasswordHashHex(candidate, rawAuth.saltHex, rawAuth.iterations || PBKDF2_ITERATIONS);
      if (!timingSafeEqualHex(candidateHash, rawAuth.hashHex)) {
        const nextFailed = (Number(rawAuth.failedAttempts) || 0) + 1;
        const lockedOut = nextFailed >= MAX_FAILED_PASSWORD_ATTEMPTS;
        const nextLockoutUntil = lockedOut ? now + PASSWORD_LOCKOUT_MS : 0;
        const updatedAuth = {
          ...rawAuth,
          failedAttempts: lockedOut ? MAX_FAILED_PASSWORD_ATTEMPTS : nextFailed,
          lockoutUntil: nextLockoutUntil
        };
        await chrome.storage.local.set({ nandDevAuth: updatedAuth });
        await appendLog({
          level: "warn",
          stage: "Developer Auth",
          message: lockedOut
            ? `Local administrator password verification failed (${nextFailed}/${MAX_FAILED_PASSWORD_ATTEMPTS}) — temporary 5-minute lockout activated.`
            : `Incorrect local administrator password attempt (${nextFailed}/${MAX_FAILED_PASSWORD_ATTEMPTS}).`
        });
        const remaining = Math.max(0, MAX_FAILED_PASSWORD_ATTEMPTS - nextFailed);
        throw new Error(
          lockedOut
            ? "Too many incorrect password attempts. Protected settings are locked for 5 minutes."
            : `Incorrect local administrator password. ${remaining} attempt(s) remaining before temporary lockout.`
        );
      }

      const resetAuth = {
        ...rawAuth,
        failedAttempts: 0,
        lockoutUntil: 0
      };
      await chrome.storage.local.set({ nandDevAuth: resetAuth });
      const session = issueDevSessionToken(msg.scope || "developer");
      await appendLog({
        level: "info",
        stage: "Developer Auth",
        message: `Local administrator password verified for ${session.scope === "automation" ? "Automation Settings" : "Developer Settings"}.`
      });
      return {
        devToken: session.devToken,
        scope: session.scope,
        expiresAt: session.expiresAt,
        authStatus: buildPublicAuthStatus(resetAuth)
      };
    }

    case "DEV_VALIDATE_SESSION": {
      assertTrustedExtensionPage(sender);
      pruneExpiredDevSessions();
      const token = String(msg.devToken || "").trim();
      const session = token ? activeDevSessions.get(token) : null;
      const valid = Boolean(
        session &&
          session.expiresAt > Date.now() &&
          (!msg.scope || session.scope === msg.scope)
      );
      return { valid, scope: valid ? session.scope : null, expiresAt: valid ? session.expiresAt : null };
    }

    case "DEV_LOCK_SESSION": {
      assertTrustedExtensionPage(sender);
      const token = String(msg.devToken || "").trim();
      if (token) activeDevSessions.delete(token);
      if (msg.lockAll) activeDevSessions.clear();
      return { locked: true };
    }

    case "DEV_CHANGE_PASSWORD": {
      assertDeveloperAuthorized(sender, msg, "developer");
      const rawAuth = await getRawDevAuth();
      const currentPassword = String(msg.currentPassword || "");
      const newPassword = String(msg.newPassword || "");
      const confirmPassword = String(msg.confirmPassword ?? newPassword);
      if (!currentPassword) throw new Error("Enter your current local administrator password.");
      if (newPassword.length < 8) throw new Error("New local administrator password must be at least 8 characters long.");
      if (newPassword !== confirmPassword) throw new Error("New passwords do not match.");

      const currentHash = await derivePasswordHashHex(currentPassword, rawAuth.saltHex, rawAuth.iterations || PBKDF2_ITERATIONS);
      if (!timingSafeEqualHex(currentHash, rawAuth.hashHex)) {
        throw new Error("Current local administrator password is incorrect.");
      }

      const nextSaltHex = generateRandomHex(16);
      const nextHashHex = await derivePasswordHashHex(newPassword, nextSaltHex, PBKDF2_ITERATIONS);
      const nextAuth = {
        ...rawAuth,
        algorithm: "PBKDF2-SHA256",
        iterations: PBKDF2_ITERATIONS,
        saltHex: nextSaltHex,
        hashHex: nextHashHex,
        failedAttempts: 0,
        lockoutUntil: 0,
        updatedAt: new Date().toISOString()
      };
      await chrome.storage.local.set({ nandDevAuth: nextAuth });
      // Invalidate all other sessions and re-issue fresh token for current caller
      activeDevSessions.clear();
      const freshSession = issueDevSessionToken("developer");
      await appendLog({
        level: "success",
        stage: "Developer Auth",
        message: "Local administrator password updated with new random salt and PBKDF2-SHA-256 hash."
      });
      return {
        devToken: freshSession.devToken,
        authStatus: buildPublicAuthStatus(nextAuth)
      };
    }

    case "DEV_ACTIVATE_TIMER": {
      assertDeveloperAuthorized(sender, msg, "developer");
      const days = parseStrictDays(msg.days);
      const activatedAt = Date.now();
      const expiresAt = activatedAt + days * DAY_MS;
      const nextTimer = {
        enabled: true,
        activated: true,
        durationDays: days,
        activatedAt,
        expiresAt,
        activatedDateIso: new Date(activatedAt).toISOString(),
        expiresDateIso: new Date(expiresAt).toISOString(),
        updatedAt: new Date(activatedAt).toISOString()
      };
      await chrome.storage.local.set({ nandTimer: nextTimer });
      const timerStatus = evaluateTimerStatus(nextTimer, activatedAt);
      if (String(data.state.lastError || "").includes("AUTOMATION_ACCESS_EXPIRED")) {
        await saveState({ lastError: null, currentAction: `Access renewed for ${days} day(s)` });
      }
      await appendLog({
        level: "success",
        stage: "Access Timer",
        message: `Day-based automation timer activated for ${days} day(s). Expires ${timerStatus.expiryDateDisplay}.`
      });
      return { timerStatus };
    }

    case "DEV_EXTEND_TIMER": {
      assertDeveloperAuthorized(sender, msg, "developer");
      const addDays = parseStrictDays(msg.addDays);
      const rawTimer = await getRawTimer();
      const now = Date.now();
      const baseTs = rawTimer.activated && Number.isFinite(rawTimer.expiresAt) && rawTimer.expiresAt > now ? rawTimer.expiresAt : now;
      const activatedAt = rawTimer.activated && Number.isFinite(rawTimer.activatedAt) && rawTimer.expiresAt > now ? rawTimer.activatedAt : now;
      const expiresAt = baseTs + addDays * DAY_MS;
      const totalDays = Math.max(addDays, Math.round((expiresAt - activatedAt) / DAY_MS));
      const nextTimer = {
        enabled: true,
        activated: true,
        durationDays: totalDays,
        activatedAt,
        expiresAt,
        activatedDateIso: new Date(activatedAt).toISOString(),
        expiresDateIso: new Date(expiresAt).toISOString(),
        updatedAt: new Date(now).toISOString()
      };
      await chrome.storage.local.set({ nandTimer: nextTimer });
      const timerStatus = evaluateTimerStatus(nextTimer, now);
      if (String(data.state.lastError || "").includes("AUTOMATION_ACCESS_EXPIRED")) {
        await saveState({ lastError: null, currentAction: `Access extended by +${addDays} day(s)` });
      }
      await appendLog({
        level: "success",
        stage: "Access Timer",
        message: `Automation timer extended by +${addDays} day(s). New expiry: ${timerStatus.expiryDateDisplay}.`
      });
      return { timerStatus };
    }

    case "DEV_RESET_TIMER": {
      assertDeveloperAuthorized(sender, msg, "developer");
      const now = Date.now();
      const nextTimer = {
        ...DEFAULT_TIMER,
        enabled: true,
        activated: false,
        updatedAt: new Date(now).toISOString()
      };
      await chrome.storage.local.set({ nandTimer: nextTimer });
      const timerStatus = evaluateTimerStatus(nextTimer, now);
      await notifyTabsOfExpiryIfRunning(data.state, timerStatus);
      await appendLog({
        level: "warn",
        stage: "Access Timer",
        message: "Automation timer reset by Developer. Access requires day-based renewal."
      });
      return { timerStatus };
    }

    case "DEV_SET_TIMER_ENABLED": {
      assertDeveloperAuthorized(sender, msg, "developer");
      const rawTimer = await getRawTimer();
      const enabled = Boolean(msg.enabled);
      const now = Date.now();
      const nextTimer = {
        ...rawTimer,
        enabled,
        updatedAt: new Date(now).toISOString()
      };
      await chrome.storage.local.set({ nandTimer: nextTimer });
      const timerStatus = evaluateTimerStatus(nextTimer, now);
      if (enabled && timerStatus.expired) {
        await notifyTabsOfExpiryIfRunning(data.state, timerStatus);
      } else if (!enabled && String(data.state.lastError || "").includes("AUTOMATION_ACCESS_EXPIRED")) {
        await saveState({ lastError: null, currentAction: "Timer protection disabled by Developer" });
      }
      await appendLog({
        level: "info",
        stage: "Access Timer",
        message: `Day-based timer protection ${enabled ? "enabled" : "disabled"} by Developer.`
      });
      return { timerStatus };
    }

    case "DEV_SET_AUTOMATION_ENABLED": {
      assertDeveloperAuthorized(sender, msg, "developer");
      const automationEnabled = Boolean(msg.enabled);
      const merged = deepMergeSettings(data.settings, { automationEnabled });
      await chrome.storage.local.set({ nandSettings: merged });
      if (!automationEnabled && (data.state.status === "running" || data.state.status === "awaiting_operator")) {
        const snapshot = buildPausedSnapshot(data.state, null, {
          pausedStatus: "paused",
          sectionLabel: data.state.currentStage,
          pendingAction: "Automation disabled by Developer"
        });
        await saveState({
          status: "paused",
          awaitingNewScreeningTab: false,
          pendingOperatorTask: null,
          pausedSnapshot: snapshot,
          currentAction: "Automation paused — disabled by Developer"
        });
        for (const tid of new Set([data.state.activeTabId, data.state.membersTabId, data.state.screeningTabId].filter(Boolean))) {
          sendToTab(tid, { type: "PAUSE_SIGNAL" }).catch(() => {});
        }
      }
      await appendLog({
        level: "info",
        stage: "Developer Settings",
        message: `Automation globally ${automationEnabled ? "enabled" : "disabled"} by Developer.`
      });
      return { settings: merged };
    }

    case "UPDATE_SETTINGS": {
      // Every configuration change requires an active verified session!
      const session = assertDeveloperAuthorized(sender, msg);
      const rawIncoming = { ...(msg.settings || {}) };
      const requestedScope =
        msg.settingsScope === "automation" || msg.settingsScope === "developer"
          ? msg.settingsScope
          : session.scope;

      if (session.scope === "automation" && requestedScope === "developer") {
        throw new Error("Please verify your local administrator password to modify Developer Settings.");
      }

      const incomingSettings = {};
      const allowedKeys = requestedScope === "automation" ? AUTOMATION_SETTING_KEYS : DEVELOPER_SETTING_KEYS;
      const enforceKeySubset = msg.settingsScope === "automation" || msg.settingsScope === "developer" || session.scope === "automation";
      for (const [k, v] of Object.entries(rawIncoming)) {
        if (!enforceKeySubset || allowedKeys.includes(k)) {
          incomingSettings[k] = v;
        }
      }

      if (Object.prototype.hasOwnProperty.call(incomingSettings, "healthInfrastructure")) {
        incomingSettings.healthInfrastructure = String(incomingSettings.healthInfrastructure ?? "").trim();
        incomingSettings.healthInfrastructureUserConfigured = Boolean(incomingSettings.healthInfrastructure);
      }
      const merged = deepMergeSettings(data.settings, incomingSettings);
      await chrome.storage.local.set({ nandSettings: merged });

      await appendLog({
        level: "info",
        stage: requestedScope === "developer" ? "Developer Settings" : "Settings",
        message:
          requestedScope === "developer"
            ? "Developer settings saved independently."
            : `Automation settings saved (Health Infrastructure: ${merged.healthInfrastructure || "Not Set"}).`
      });
      return { settings: merged };
    }

    case "RESET_SETTINGS": {
      const session = assertDeveloperAuthorized(sender, msg);
      const resetScope =
        msg.resetScope === "automation" || msg.resetScope === "developer"
          ? msg.resetScope
          : session.scope === "automation"
          ? "automation"
          : "all";
      if (session.scope === "automation" && resetScope !== "automation") {
        throw new Error("Please verify your local administrator password to reset Developer Settings.");
      }
      let nextSettings = DEFAULT_SETTINGS;
      if (resetScope === "automation") {
        const patch = {};
        for (const k of AUTOMATION_SETTING_KEYS) {
          patch[k] = DEFAULT_SETTINGS[k];
        }
        nextSettings = deepMergeSettings(data.settings, patch);
      } else if (resetScope === "developer") {
        const patch = {};
        for (const k of DEVELOPER_SETTING_KEYS) {
          patch[k] = DEFAULT_SETTINGS[k];
        }
        nextSettings = deepMergeSettings(data.settings, patch);
      }
      await chrome.storage.local.set({ nandSettings: nextSettings });
      await appendLog({
        level: "info",
        stage: resetScope === "developer" ? "Developer Settings" : "Settings",
        message: `${resetScope === "developer" ? "Developer" : resetScope === "automation" ? "Automation" : "All"} settings restored to defaults.`
      });
      return { settings: nextSettings };
    }

    case "SCAN_MEMBERS_PREVIEW": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        throw new Error(accessBlock);
      }
      const membersTab = await findMembersTab(data.state.membersTabId);
      if (!membersTab) {
        throw new Error(`Open ${MEMBERS_URL} in Chrome first to preview eKavach patient order.`);
      }
      await ensureTabAttachedAndReady(membersTab.id, {
        overallTimeoutMs: 18000,
        maxAttachAttempts: 4,
        waitForPageReady: true,
        expectedMode: "members",
        emitStatus: false
      });
      const res = await sendToTab(membersTab.id, { type: "SCAN_MEMBERS_PREVIEW" }, { emitStatus: false });
      const rows = Array.isArray(res?.patients) ? res.patients : [];
      const activeExamineCount = rows.filter((r) => r && r.examineEnabled).length;
      const disabledExamineCount = Math.max(0, rows.length - activeExamineCount);
      const scannedAt = new Date().toISOString();
      const nextState = await saveState({
        membersTabId: membersTab.id,
        portalConnected: true,
        portalUrl: getTabUrl(membersTab),
        portalTotalRows: rows.length,
        currentlyLoadedCount: rows.length,
        portalActiveExamineCount: activeExamineCount,
        portalDisabledExamineCount: disabledExamineCount,
        remainingEligibleCount: activeExamineCount,
        previewPortalPatients: rows,
        previewScannedAt: scannedAt
      });
      return {
        patients: rows,
        scannedAt,
        summary: {
          totalPortalRows: rows.length,
          activeExamineCount,
          disabledExamineCount,
          remainingEligibleCount: activeExamineCount
        },
        state: nextState
      };
    }

    case "START_AUTOMATION": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        await saveState({
          connectionMessage: "",
          lastError: `[AUTOMATION_ACCESS_BLOCKED] ${accessBlock}`,
          currentAction: accessBlock
        });
        throw new Error(accessBlock);
      }

      const configuredInfra = String(data.settings?.healthInfrastructure || "").trim();
      if (!configuredInfra) {
        const missingMsg = "Please enter Health Infrastructure Name in Automation Settings.";
        const existingSnapshot = data.state.pausedSnapshot || buildPausedSnapshot(data.state, null, {
          pausedStatus: "paused",
          sectionLabel: data.state.currentStage || "Automation Settings",
          field: "Health Infrastructure",
          errorCode: "HEALTH_INFRASTRUCTURE_MISSING",
          errorMessage: missingMsg,
          pauseDetails: {
            section: data.state.currentStage || "Automation Settings",
            field: "Health Infrastructure",
            reason: missingMsg
          },
          pendingAction: missingMsg
        });
        await saveState({
          status: "paused",
          connectionMessage: "",
          lastStartMode: data.state.pausedSnapshot ? "resume" : "start",
          lastPauseDetails: {
            section: data.state.currentStage || "Automation Settings",
            field: "Health Infrastructure",
            reason: missingMsg
          },
          pausedSnapshot: existingSnapshot,
          lastError: `[HEALTH_INFRASTRUCTURE_MISSING] ${missingMsg}`,
          currentAction: missingMsg
        });
        await appendError({
          code: "HEALTH_INFRASTRUCTURE_MISSING",
          stage: "Automation Settings",
          message: missingMsg
        });
        throw new Error(missingMsg);
      }

      const hasExcel = Boolean(data.excelData && Array.isArray(data.excelData.rows) && data.excelData.rows.length > 0);
      if (!hasExcel) {
        throw new Error("Please upload an Excel file with patient records before starting automation.");
      }

      const excelBatchTarget = getExcelBatchTarget(data.excelData);
      if (excelBatchTarget < 1) {
        throw new Error(
          `Uploaded Excel "${data.excelData.fileName}" has 0 valid patient records. Fix empty or invalid cells and upload again.`
        );
      }

      const requested = excelBatchTarget;
      if (data.completedIds.length >= requested) {
        throw new Error(
          `All ${requested} uploaded Excel patient(s) are already completed. Click RESET or upload a new Excel file to start another batch.`
        );
      }

      await setConnectionProgress("Connecting to eKavach...", {
        lastStartMode: "start",
        lastError: null,
        lastErrorDiagnostics: null
      });

      const activeTab = await findActivePortalTab(data.state, true);
      const membersTab = await findMembersTab(data.state.membersTabId);
      const targetTab = activeTab || membersTab;
      if (!targetTab) {
        await setConnectionProgress("", { portalConnected: false });
        throw new Error(
          `Please open and log into ${MEMBERS_URL} in Chrome before starting automation.`
        );
      }

      clearNewTabWatchdog();
      let attachedInfo = null;
      try {
        attachedInfo = await ensureTabAttachedAndReady(targetTab.id, {
          overallTimeoutMs: 45000,
          maxAttachAttempts: 6,
          waitForPageReady: true,
          expectedMode: "auto",
          emitStatus: true,
          isResume: false
        });
      } catch (err) {
        const errCode = err?.code || "CONNECTION_TIMEOUT";
        await appendError({
          code: errCode,
          stage: "Connection",
          message: err.message,
          detail: `Target tab #${targetTab.id} (${getTabUrl(targetTab)})`
        });
        await saveState({
          status: "error",
          connectionMessage: "",
          lastStartMode: "start",
          currentAction: err.message,
          lastError: `[${errCode}] ${err.message}`
        });
        throw err;
      }

      const verifiedUrl = attachedInfo.url || getTabUrl(attachedInfo.tab);
      const targetIsScreening = isScreeningUrl(verifiedUrl);
      const targetIsMembers = isMembersUrl(verifiedUrl);
      if (!targetIsScreening && !targetIsMembers) {
        const pageMsg =
          "Open the eKavach NCD Members page (or a patient's CHO Screening page) and click Retry to start automation.";
        await saveState({
          status: "error",
          connectionMessage: "",
          lastStartMode: "start",
          portalConnected: true,
          portalUrl: verifiedUrl,
          currentAction: pageMsg,
          lastError: `[UNEXPECTED_URL] ${pageMsg}`
        });
        throw new Error(pageMsg);
      }

      const existingSeq = Number(data.state.currentSeqIndex) || 0;
      const nextSeq = existingSeq >= 1 && existingSeq <= requested ? existingSeq : data.completedIds.length + 1;
      const seqRow = getExcelSeqRow(data.excelData, nextSeq);

      const nextState = await saveState({
        status: "running",
        targetCount: requested,
        currentSeqIndex: nextSeq,
        currentPatientLabel: seqRow ? seqRow.patientLabel : `Patient ${nextSeq}`,
        currentExcelRow: seqRow ? seqRow.rowNumber : null,
        membersTabId: targetIsMembers
          ? targetTab.id
          : membersTab
          ? membersTab.id
          : data.state.membersTabId,
        screeningTabId: targetIsScreening ? targetTab.id : null,
        activeTabId: targetTab.id,
        currentTabLabel: buildTabLabel(targetTab.id, verifiedUrl),
        portalConnected: true,
        portalUrl: verifiedUrl,
        connectionMessage: targetIsScreening ? "Screening Page Loaded..." : "Automation Running...",
        lastStartMode: "start",
        lastPauseDetails: null,
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        pausedSnapshot: null,
        lastError: null,
        lastErrorDiagnostics: null,
        currentStage: targetIsScreening ? "Detecting Active Section" : "Scanning NCD Members",
        currentAction: targetIsScreening
          ? `Detecting visible screening section for ${seqRow ? seqRow.patientLabel : `Patient ${nextSeq}`}`
          : `Matching sequential slot ${seqRow ? seqRow.patientLabel : `Patient ${nextSeq}`} on NCD Members list`
      });

      await appendLog({
        level: "info",
        stage: "Automation",
        message: `Exact Excel batch automation started for ${requested} valid patient(s) starting at ${nextState.currentPatientLabel}${seqRow ? ` (Excel Row #${seqRow.rowNumber})` : ""}.`
      });

      try {
        await sendToTab(targetTab.id, { type: "START_OR_RESUME" }, { emitStatus: false });
        const runningState = await saveState({ connectionMessage: "Automation Running..." });
        return { state: runningState };
      } catch (err) {
        await appendError({
          code: "CONTENT_SCRIPT_UNREACHABLE",
          stage: "Automation",
          message: err.message,
          detail: `Target tab #${targetTab.id} (${verifiedUrl})`
        });
        await saveState({
          status: "error",
          connectionMessage: "",
          lastStartMode: "start",
          currentAction: err.message,
          lastError: `[CONTENT_SCRIPT_UNREACHABLE] ${err.message}`
        });
        throw err;
      }
    }

    case "PAUSE_AUTOMATION": {
      clearNewTabWatchdog();
      const snapshot = buildPausedSnapshot(data.state, sender, {
        pausedStatus: "paused",
        sectionLabel: data.state.currentStage,
        pendingAction: data.state.currentAction || "Paused by operator"
      });
      // Clear pendingOperatorTask so clicking RESUME cleanly continues the current section without deadlocking!
      const nextState = await saveState({
        status: "paused",
        connectionMessage: "",
        lastStartMode: "resume",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        pausedSnapshot: snapshot,
        currentAction: "Paused by operator — click RESUME to continue"
      });
      await appendLog({
        level: "warn",
        stage: data.state.currentStage,
        patientId: data.state.currentPatientId,
        message: "Automation paused by operator."
      });
      for (const tid of new Set([data.state.activeTabId, data.state.membersTabId, data.state.screeningTabId].filter(Boolean))) {
        sendToTab(tid, { type: "PAUSE_SIGNAL" }, { autoAttach: false }).catch(() => {});
      }
      return { state: nextState };
    }

    case "RESUME_AUTOMATION": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        await saveState({
          status: "paused",
          connectionMessage: "",
          lastError: `[AUTOMATION_ACCESS_BLOCKED] ${accessBlock}`,
          currentAction: accessBlock
        });
        throw new Error(accessBlock);
      }

      const snapshot = data.state.pausedSnapshot || null;
      const configuredInfra = String(data.settings?.healthInfrastructure || "").trim();
      if (!configuredInfra) {
        const missingMsg = "Please enter Health Infrastructure Name in Automation Settings.";
        const snapshotToKeep = snapshot || buildPausedSnapshot(data.state, null, {
          pausedStatus: "paused",
          sectionLabel: data.state.currentStage || "Automation Settings",
          field: "Health Infrastructure",
          errorCode: "HEALTH_INFRASTRUCTURE_MISSING",
          errorMessage: missingMsg,
          pauseDetails: {
            section: data.state.currentStage || "Automation Settings",
            field: "Health Infrastructure",
            reason: missingMsg
          },
          pendingAction: missingMsg
        });
        await saveState({
          status: "paused",
          connectionMessage: "",
          lastStartMode: "resume",
          pausedSnapshot: snapshotToKeep,
          lastPauseDetails: {
            patient: snapshotToKeep?.patientLabel || data.state.currentPatientLabel || "",
            section: snapshotToKeep?.sectionLabel || data.state.currentStage || "Automation Settings",
            field: "Health Infrastructure",
            reason: missingMsg
          },
          lastError: `[HEALTH_INFRASTRUCTURE_MISSING] ${missingMsg}`,
          currentAction: missingMsg
        });
        throw new Error(missingMsg);
      }
      const prevStatus = data.state.status;
      const prevLastError = data.state.lastError;
      const prevLastErrorDiagnostics = data.state.lastErrorDiagnostics;
      const prevAction = data.state.currentAction;

      await setConnectionProgress("Connecting to eKavach...", { lastStartMode: "resume" });

      let targetTab = null;

      if (msg.fromDock && sender?.tab?.id) {
        targetTab = (await getTabSafe(sender.tab.id)) || sender.tab;
      } else if (snapshot?.tabId) {
        const pausedTab = await getTabSafe(snapshot.tabId);
        if (pausedTab && isAuthorizedPortalUrl(getTabUrl(pausedTab))) {
          targetTab = pausedTab;
        }
      }

      if (!targetTab && snapshot?.isScreeningTab && snapshot.patientId) {
        // Recover cleanly after Chrome close/reopen or tab reopen by locating the matching patient's screening tab
        targetTab = await findScreeningTabByPatient(snapshot.patientId, data.state.screeningTabId);
        if (!targetTab) {
          const membersCandidate = await findMembersTab(data.state.membersTabId);
          if (!membersCandidate) {
            await setConnectionProgress("");
            throw new Error(
              "Original CHO Screening tab is no longer open. Reopen the paused patient's screening page (or NCD Members) and click Retry."
            );
          }
          targetTab = membersCandidate;
        }
      }

      if (!targetTab) {
        targetTab = await findActivePortalTab(data.state, false);
      }
      if (!targetTab || !isAuthorizedPortalUrl(getTabUrl(targetTab))) {
        await setConnectionProgress("", { portalConnected: false });
        throw new Error("eKavach portal tab is not open. Open eKavach and click Retry to resume.");
      }

      clearNewTabWatchdog();
      let attachedInfo = null;
      try {
        attachedInfo = await ensureTabAttachedAndReady(targetTab.id, {
          overallTimeoutMs: 45000,
          maxAttachAttempts: 6,
          waitForPageReady: true,
          expectedMode: snapshot?.isScreeningTab ? "screening" : "auto",
          emitStatus: true,
          isResume: true
        });
      } catch (err) {
        const errCode = err?.code || "CONNECTION_TIMEOUT";
        await saveState({
          status: prevStatus === "running" ? "paused" : prevStatus || "paused",
          connectionMessage: "",
          lastStartMode: "resume",
          pausedSnapshot: snapshot,
          lastError: `[${errCode}] ${err.message}`,
          lastErrorDiagnostics: prevLastErrorDiagnostics || null,
          currentAction: err.message
        });
        throw err;
      }

      const targetUrl = String(msg.currentUrl || attachedInfo.url || getTabUrl(attachedInfo.tab) || "");
      const targetIsScreening = isScreeningUrl(targetUrl);
      const targetIsMembers = isMembersUrl(targetUrl);

      if (snapshot?.isScreeningTab && snapshot.patientId) {
        if (targetIsScreening) {
          const currentPid = extractPatientId(targetUrl);
          if (currentPid && String(currentPid).toUpperCase() !== String(snapshot.patientId).toUpperCase()) {
            await saveState({
              status: prevStatus === "running" ? "paused" : prevStatus || "paused",
              connectionMessage: "",
              pausedSnapshot: snapshot
            });
            throw new Error(
              `Portal tab changed from paused ${snapshot.patientLabel || snapshot.patientId} to a different patient (${currentPid}). Return to the paused patient before resuming to prevent wrong-patient data entry.`
            );
          }
        } else if (!targetIsMembers) {
          await saveState({
            status: prevStatus === "running" ? "paused" : prevStatus || "paused",
            connectionMessage: "",
            pausedSnapshot: snapshot
          });
          throw new Error(
            "Portal tab navigated away from CHO Screening. Return to the paused screening page before resuming."
          );
        }
      } else if (!targetIsScreening && !targetIsMembers) {
        await saveState({
          status: prevStatus === "running" ? "paused" : prevStatus || "paused",
          connectionMessage: "",
          pausedSnapshot: snapshot
        });
        throw new Error(
          "Active eKavach tab is neither NCD Members nor CHO Screening. Open the paused screening page or NCD Members and click Retry."
        );
      }

      const restoredSlot =
        data.state.activeSequentialSlot ||
        snapshot?.activeSequentialSlot ||
        (snapshot?.seqIndex
          ? {
              seqIndex: snapshot.seqIndex,
              patientLabel: snapshot.patientLabel || `Patient ${snapshot.seqIndex}`,
              excelRowNumber: snapshot.excelRowNumber ?? snapshot.seqIndex,
              assignedPortalPatientId: snapshot.patientId || "",
              assignedEkavachId: snapshot.ekavachId || "",
              assignedPatientName: snapshot.patientName || ""
            }
          : null);

      const restoredTrackers = { ...(data.state.sectionTrackersByPatient || {}) };
      if (snapshot?.patientId && snapshot?.sectionTracker && !restoredTrackers[snapshot.patientId]) {
        restoredTrackers[snapshot.patientId] = { ...snapshot.sectionTracker };
      }

      // Clear the resumed patient from nandFailed so resuming from either Screening or Members tab
      // never blacklists the patient being recovered!
      const resumePidNorm = String(snapshot?.patientId || data.state.currentPatientId || "").trim().toUpperCase();
      const resumeEkNorm = String(snapshot?.ekavachId || data.state.currentEkavachId || "").trim().toUpperCase();
      let nextFailedList = data.failedIds;
      if ((resumePidNorm || resumeEkNorm) && Array.isArray(data.failedIds) && data.failedIds.length > 0) {
        const filteredFailed = data.failedIds.filter((f) => {
          const fp = String(f?.patientId || "").trim().toUpperCase();
          const fe = String(f?.ekavachId || "").trim().toUpperCase();
          if (resumePidNorm && fp === resumePidNorm) return false;
          if (resumeEkNorm && fe && fe === resumeEkNorm) return false;
          return true;
        });
        if (filteredFailed.length !== data.failedIds.length) {
          nextFailedList = filteredFailed;
          await chrome.storage.local.set({ nandFailed: nextFailedList });
        }
      }

      // Focus target portal tab so Chrome does not throttle timers/MutationObservers during recovery
      await chrome.tabs.update(targetTab.id, { active: true }).catch(() => {});

      const nextState = await saveState({
        status: "running",
        failedCount: nextFailedList.length,
        activeTabId: targetTab.id,
        screeningTabId: targetIsScreening ? targetTab.id : null,
        membersTabId: targetIsMembers ? targetTab.id : data.state.membersTabId,
        currentTabLabel: buildTabLabel(targetTab.id, targetUrl),
        portalConnected: true,
        portalUrl: targetUrl,
        connectionMessage: targetIsScreening ? "Screening Page Loaded..." : "Automation Running...",
        lastStartMode: "resume",
        lastPauseDetails: null,
        awaitingNewScreeningTab: false,
        awaitingNewScreeningTabSince: null,
        pendingOperatorTask: null,
        pausedSnapshot: null,
        activeResumeCheckpoint: snapshot ? { ...snapshot, resumedAt: new Date().toISOString() } : null,
        activeSequentialSlot: restoredSlot,
        sectionTrackersByPatient: restoredTrackers,
        currentSeqIndex: snapshot?.seqIndex || data.state.currentSeqIndex,
        currentPatientLabel: snapshot?.patientLabel || data.state.currentPatientLabel,
        currentPatientId: snapshot?.patientId || data.state.currentPatientId,
        currentEkavachId: snapshot?.ekavachId || data.state.currentEkavachId,
        currentPatientName: snapshot?.patientName || data.state.currentPatientName,
        currentExcelRow: snapshot?.excelRowNumber ?? data.state.currentExcelRow,
        currentStage: snapshot?.sectionLabel || data.state.currentStage,
        currentField: snapshot?.field || data.state.currentField,
        lastError: null,
        lastErrorDiagnostics: null,
        currentAction: snapshot?.patientLabel
          ? `Resuming ${snapshot.patientLabel}${snapshot.sectionLabel ? ` · ${snapshot.sectionLabel}` : ""}${snapshot.field ? ` (${snapshot.field})` : ""}`
          : "Resuming workflow on active eKavach tab"
      });
      await appendLog({
        level: "info",
        stage: nextState.currentStage,
        patientId: nextState.currentPatientLabel || nextState.currentPatientId,
        message: `Automation resumed by operator on ${buildTabLabel(targetTab.id, targetUrl)}${snapshot?.patientLabel ? ` for ${snapshot.patientLabel}` : ""}${snapshot?.sectionLabel ? ` · ${snapshot.sectionLabel}` : ""}${snapshot?.field ? ` · ${snapshot.field}` : ""}.`
      });

      try {
        await sendToTab(
          targetTab.id,
          {
            type: "START_OR_RESUME",
            resumedFromPause: true,
            resumeSnapshot: snapshot
          },
          { emitStatus: false }
        );
        const runningState = await saveState({ connectionMessage: "Automation Running..." });
        return { state: runningState, resumedFromSnapshot: snapshot };
      } catch (err) {
        await saveState({
          status: prevStatus === "running" ? "paused" : prevStatus || "paused",
          connectionMessage: "",
          lastStartMode: "resume",
          pausedSnapshot: snapshot,
          lastError: prevLastError || err.message,
          lastErrorDiagnostics: prevLastErrorDiagnostics || null,
          currentAction: prevAction || "Paused — Unable to contact eKavach tab"
        });
        throw err;
      }
    }

    case "SKIP_PAUSED_ACTION": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        const errCode = data.licenseStatus?.code || "AUTOMATION_ACCESS_EXPIRED";
        await saveState({
          status: "paused",
          connectionMessage: "",
          lastError: `[${errCode}] ${accessBlock}`,
          currentAction: accessBlock
        });
        throw new Error(accessBlock);
      }

      const snapshot = data.state.pausedSnapshot || null;
      const skipSpec = msg.skipAction || null;
      const skipField = String(skipSpec?.field || snapshot?.field || "").trim();
      const skipSectionKey = String(skipSpec?.sectionKey || msg.currentSectionKey || snapshot?.sectionKey || "").trim();
      const skipSectionLabel = String(skipSpec?.sectionLabel || snapshot?.sectionLabel || skipSectionKey || "Current Section").trim();

      if (!skipField) {
        throw new Error("No specific failed field or action is paused to skip safely.");
      }

      const prevStatus = data.state.status;
      const prevLastError = data.state.lastError;
      const prevLastErrorDiagnostics = data.state.lastErrorDiagnostics;
      const prevAction = data.state.currentAction;

      let targetTab = null;
      if (msg.fromDock && sender?.tab?.id) {
        targetTab = (await getTabSafe(sender.tab.id)) || sender.tab;
      } else if (snapshot?.tabId) {
        const pausedTab = await getTabSafe(snapshot.tabId);
        if (pausedTab && isAuthorizedPortalUrl(getTabUrl(pausedTab))) {
          targetTab = pausedTab;
        }
      }
      if (!targetTab && snapshot?.patientId) {
        targetTab = await findScreeningTabByPatient(snapshot.patientId, data.state.screeningTabId);
      }
      if (!targetTab || !isAuthorizedPortalUrl(getTabUrl(targetTab)) || !isScreeningUrl(getTabUrl(targetTab))) {
        throw new Error("Paused CHO Screening tab is not active. Return to the paused screening section before clicking SKIP.");
      }

      clearNewTabWatchdog();
      let attachedInfo = null;
      try {
        attachedInfo = await ensureTabAttachedAndReady(targetTab.id, {
          overallTimeoutMs: 25000,
          maxAttachAttempts: 5,
          waitForPageReady: true,
          expectedMode: "screening",
          emitStatus: true,
          isResume: true
        });
      } catch (err) {
        await saveState({
          status: prevStatus === "running" ? "paused" : prevStatus || "paused",
          connectionMessage: "",
          pausedSnapshot: snapshot,
          lastError: prevLastError || err.message,
          lastErrorDiagnostics: prevLastErrorDiagnostics || null,
          currentAction: prevAction || err.message
        });
        throw err;
      }

      const targetUrl = String(msg.currentUrl || attachedInfo.url || getTabUrl(attachedInfo.tab) || "");
      const currentPid = extractPatientId(targetUrl);
      const expectedPid = String(skipSpec?.patientId || snapshot?.patientId || data.state.currentPatientId || "").trim();
      if (expectedPid && currentPid && String(currentPid).toUpperCase() !== expectedPid.toUpperCase()) {
        throw new Error(
          `Portal tab changed from paused patient (${expectedPid}) to (${currentPid}). Return to the paused patient before clicking SKIP.`
        );
      }

      const restoredSlot =
        data.state.activeSequentialSlot ||
        snapshot?.activeSequentialSlot ||
        (snapshot?.seqIndex
          ? {
              seqIndex: snapshot.seqIndex,
              patientLabel: snapshot.patientLabel || `Patient ${snapshot.seqIndex}`,
              excelRowNumber: snapshot.excelRowNumber ?? snapshot.seqIndex,
              assignedPortalPatientId: snapshot.patientId || currentPid || "",
              assignedEkavachId: snapshot.ekavachId || "",
              assignedPatientName: snapshot.patientName || ""
            }
          : null);

      const restoredTrackers = { ...(data.state.sectionTrackersByPatient || {}) };
      if (snapshot?.patientId && snapshot?.sectionTracker && !restoredTrackers[snapshot.patientId]) {
        restoredTrackers[snapshot.patientId] = { ...snapshot.sectionTracker };
      }

      const skipOnceAction = {
        patientId: String(currentPid || expectedPid || "").trim(),
        sectionKey: skipSectionKey,
        sectionLabel: skipSectionLabel,
        field: skipField,
        code: String(skipSpec?.code || snapshot?.errorCode || ""),
        consumed: false
      };

      const checkpointWithSkip = {
        ...(snapshot || {}),
        patientId: skipOnceAction.patientId || snapshot?.patientId || data.state.currentPatientId || "",
        sectionKey: skipSectionKey || snapshot?.sectionKey || null,
        sectionLabel: skipSectionLabel,
        field: skipField,
        skipOnceAction,
        resumedAt: new Date().toISOString()
      };

      await chrome.tabs.update(targetTab.id, { active: true }).catch(() => {});

      const nextState = await saveState({
        status: "running",
        activeTabId: targetTab.id,
        screeningTabId: targetTab.id,
        currentTabLabel: buildTabLabel(targetTab.id, targetUrl),
        portalConnected: true,
        portalUrl: targetUrl,
        connectionMessage: "Automation Running...",
        lastStartMode: "resume",
        lastPauseDetails: null,
        awaitingNewScreeningTab: false,
        awaitingNewScreeningTabSince: null,
        pendingOperatorTask: null,
        pausedSnapshot: null,
        activeResumeCheckpoint: checkpointWithSkip,
        activeSequentialSlot: restoredSlot,
        sectionTrackersByPatient: restoredTrackers,
        currentSeqIndex: snapshot?.seqIndex || data.state.currentSeqIndex,
        currentPatientLabel: snapshot?.patientLabel || data.state.currentPatientLabel,
        currentPatientId: skipOnceAction.patientId || data.state.currentPatientId,
        currentEkavachId: snapshot?.ekavachId || data.state.currentEkavachId,
        currentPatientName: snapshot?.patientName || data.state.currentPatientName,
        currentExcelRow: snapshot?.excelRowNumber ?? data.state.currentExcelRow,
        currentStage: skipSectionLabel || data.state.currentStage,
        currentField: skipField,
        lastError: null,
        lastErrorDiagnostics: null,
        currentAction: `Skipping failed field "${skipField}" in ${skipSectionLabel} and continuing in the same section`
      });

      await appendLog({
        level: "warn",
        stage: skipSectionLabel,
        patientId: nextState.currentPatientLabel || nextState.currentPatientId,
        message: `Operator clicked SKIP for "${skipField}" in ${skipSectionLabel} — skipping only this failed field/action and continuing with the next valid action in the same section.`
      });

      try {
        await sendToTab(
          targetTab.id,
          {
            type: "START_OR_RESUME",
            resumedFromPause: true,
            resumeSnapshot: checkpointWithSkip
          },
          { emitStatus: false }
        );
        return { state: nextState, skippedAction: skipOnceAction };
      } catch (err) {
        await saveState({
          status: prevStatus === "running" ? "paused" : prevStatus || "paused",
          connectionMessage: "",
          pausedSnapshot: snapshot,
          activeResumeCheckpoint: null,
          lastError: prevLastError || err.message,
          lastErrorDiagnostics: prevLastErrorDiagnostics || null,
          currentAction: prevAction || "Paused — Unable to contact eKavach tab"
        });
        throw err;
      }
    }

    case "NEXT_PATIENT_FROM_PAUSE": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        const errCode = data.licenseStatus?.code || "AUTOMATION_ACCESS_EXPIRED";
        await saveState({
          status: "paused",
          connectionMessage: "",
          lastError: `[${errCode}] ${accessBlock}`,
          currentAction: accessBlock
        });
        throw new Error(accessBlock);
      }

      clearNewTabWatchdog();
      const snapshot = data.state.pausedSnapshot || null;
      const slot = data.state.activeSequentialSlot || snapshot?.activeSequentialSlot || null;
      const senderTabId = sender?.tab?.id || null;
      const currentUrl = String(msg.currentUrl || getTabUrl(sender?.tab) || data.state.portalUrl || "");
      const fromScreening = Boolean(isScreeningUrl(currentUrl) || (snapshot?.isScreeningTab && senderTabId && senderTabId === data.state.screeningTabId));

      const urlPid = isScreeningUrl(currentUrl) ? extractPatientId(currentUrl) : "";
      const skipPid = String(
        msg.patientId ||
          urlPid ||
          snapshot?.patientId ||
          slot?.assignedPortalPatientId ||
          data.state.currentPatientId ||
          ""
      ).trim();
      const skipEk = String(
        msg.ekavachId ||
          snapshot?.ekavachId ||
          slot?.assignedEkavachId ||
          data.state.currentEkavachId ||
          ""
      ).trim();
      const skipStableKey = String(
        msg.stableKey ||
          slot?.assignedStableKey ||
          skipEk ||
          skipPid ||
          ""
      )
        .trim()
        .toUpperCase();
      const skipFingerprint = String(msg.fingerprint || "").trim().toUpperCase();
      const skipPatientName = String(
        msg.patientName ||
          snapshot?.patientName ||
          slot?.assignedPortalName ||
          data.state.currentPatientName ||
          ""
      ).trim();

      // Record this patient under category "operator_next" in nandSkippedIds (serialized via metricsWriteQueue)
      // so Members List skips it immediately to prevent duplicate processing, WITHOUT affecting
      // Disabled Patients Skipped, Fill CBAC Skipped, Completed count, or Excel sequence index!
      if (skipPid || skipEk || skipStableKey || skipFingerprint) {
        const recordOperatorNext = async () => {
          const cur = await chrome.storage.local.get(["nandSkippedIds"]);
          const list = Array.isArray(cur.nandSkippedIds) ? [...cur.nandSkippedIds] : [];
          const targetKeys = new Set(
            [skipPid, urlPid, skipEk, skipStableKey, skipFingerprint]
              .map((v) => String(v || "").trim().toUpperCase())
              .filter(Boolean)
          );
          const alreadyMarked = list.some(
            (s) =>
              s?.category === "operator_next" &&
              [s.patientId, s.portalPatientId, s.stableKey, s.ekavachId, s.fingerprint].some(
                (v) => v && targetKeys.has(String(v).trim().toUpperCase())
              )
          );
          if (!alreadyMarked) {
            list.push({
              patientId: skipPid || skipEk || skipStableKey,
              portalPatientId: urlPid || skipPid || "",
              stableKey: skipStableKey || String(skipEk || skipPid || "").toUpperCase(),
              ekavachId: skipEk,
              fingerprint: skipFingerprint,
              patientName: skipPatientName,
              category: "operator_next",
              reason: `Skipped by operator via NEXT button (${skipPatientName || skipEk || skipPid || "current patient"})`,
              skippedAt: new Date().toISOString()
            });
            await chrome.storage.local.set({ nandSkippedIds: list });
          }
        };
        const queueTask = metricsWriteQueue.then(recordOperatorNext, recordOperatorNext);
        metricsWriteQueue = queueTask.catch(() => {});
        await queueTask;
      }

      // Preserve exact Excel sequence (currentSeqIndex) so Excel record is NOT consumed unnecessarily,
      // and preserve completedSectionsByPatient + sectionTrackersByPatient + nandCompletedIds intact!
      const preservedSeqIndex = Math.max(1, Number(data.state.currentSeqIndex || snapshot?.seqIndex || 1));
      const preservedPatientLabel =
        data.state.currentPatientLabel || snapshot?.patientLabel || `Patient ${preservedSeqIndex}`;

      if (fromScreening) {
        const tabToCloseId = senderTabId || data.state.screeningTabId || snapshot?.tabId || null;
        let membersTab = await findMembersTab(data.state.membersTabId, tabToCloseId);
        let recoveredMembersTab = false;
        if (!membersTab && tabToCloseId) {
          try {
            if (chrome.tabs && typeof chrome.tabs.create === "function") {
              const created = await chrome.tabs.create({ url: MEMBERS_URL, active: true });
              if (created && created.id != null) {
                membersTab = created;
                recoveredMembersTab = true;
              }
            }
          } catch (_) {}
        }

        if (!membersTab || !membersTab.id) {
          throw new Error("Unable to locate or open the NCD Members tab to move to the next eligible patient.");
        }

        let closeCheck = { allowed: false, reason: "No screening tab to close" };
        if (tabToCloseId && tabToCloseId !== membersTab.id) {
          closeCheck = await canSafelyCloseScreeningTab(
            tabToCloseId,
            membersTab.id,
            { reason: "operator_next", patientId: skipPid || urlPid },
            data
          );
        }

        const nextState = await saveState({
          status: "running",
          screeningTabId: null,
          screeningTabPatientId: null,
          membersTabId: membersTab.id,
          activeTabId: membersTab.id,
          currentTabLabel: buildTabLabel(membersTab.id, getTabUrl(membersTab) || MEMBERS_URL),
          portalConnected: true,
          portalUrl: getTabUrl(membersTab) || MEMBERS_URL,
          connectionMessage: "Moving to Next Eligible Patient...",
          lastStartMode: "resume",
          awaitingNewScreeningTab: false,
          awaitingNewScreeningTabSince: null,
          pendingOperatorTask: null,
          pausedSnapshot: null,
          activeResumeCheckpoint: null,
          activeSequentialSlot: null,
          lastError: null,
          lastErrorDiagnostics: null,
          lastPauseDetails: null,
          currentSeqIndex: preservedSeqIndex,
          currentPatientLabel: preservedPatientLabel,
          currentPatientId: null,
          currentEkavachId: null,
          currentPatientName: "",
          currentField: "",
          currentStage: "NCD Members List",
          currentAction: `Operator clicked NEXT — moving to next eligible patient for ${preservedPatientLabel}`
        });

        await focusTabAndWindowSafely(membersTab);

        let closedScreeningTab = false;
        if (closeCheck.allowed && tabToCloseId && tabToCloseId !== membersTab.id) {
          closedScreeningTab = await closeVerifiedScreeningTabSafely(tabToCloseId);
        }

        await appendLog({
          level: "info",
          stage: "Operator Action",
          patientId: preservedPatientLabel,
          message: `Operator clicked NEXT on ${skipPatientName || skipEk || skipPid || "current patient"} — preserved saved sections and Excel slot ${preservedPatientLabel}, returned to NCD Members tab #${membersTab.id} to continue with next eligible patient.`
        });

        const liveMembersTab = await getTabSafe(membersTab.id);
        const quickPing =
          !recoveredMembersTab && liveMembersTab && liveMembersTab.status === "complete"
            ? await pingTabContentScript(membersTab.id, 600)
            : null;
        let readyPing = quickPing;
        if (
          !quickPing ||
          quickPing.isLoading ||
          quickPing.readyState !== "complete" ||
          quickPing.pageType !== "members" ||
          !quickPing.membersReady
        ) {
          const readyInfo = await ensureTabAttachedAndReady(membersTab.id, {
            overallTimeoutMs: recoveredMembersTab ? 35000 : 25000,
            maxAttachAttempts: 6,
            waitForPageReady: true,
            expectedMode: "members",
            emitStatus: true
          });
          readyPing = readyInfo?.ping || null;
        }
        const latestState = await getLightState();
        if (latestState.status === "running" && !latestState.screeningTabId) {
          if (!readyPing || !readyPing.isLoopActive) {
            await sendToTab(membersTab.id, { type: "RUN_TICK" }, { emitStatus: false });
          }
          await saveState({ connectionMessage: "Automation Running..." });
        }
        return {
          state: nextState,
          movedToNextPatient: true,
          closedScreeningTab,
          membersTabId: membersTab.id,
          preservedSeqIndex
        };
      }

      // Triggered from NCD Members page pause
      const membersTab =
        (senderTabId ? await getTabSafe(senderTabId) : null) ||
        (await findMembersTab(data.state.membersTabId));
      if (!membersTab || !membersTab.id || !isMembersUrl(getTabUrl(membersTab))) {
        throw new Error("NCD Members tab is not active. Open NCD Members and try again.");
      }

      await ensureTabAttachedAndReady(membersTab.id, {
        overallTimeoutMs: 25000,
        maxAttachAttempts: 5,
        waitForPageReady: true,
        expectedMode: "members",
        emitStatus: true
      });

      const nextState = await saveState({
        status: "running",
        activeTabId: membersTab.id,
        membersTabId: membersTab.id,
        screeningTabId: null,
        screeningTabPatientId: null,
        currentTabLabel: buildTabLabel(membersTab.id, getTabUrl(membersTab) || MEMBERS_URL),
        portalConnected: true,
        portalUrl: getTabUrl(membersTab) || MEMBERS_URL,
        connectionMessage: "Automation Running...",
        lastStartMode: "resume",
        awaitingNewScreeningTab: false,
        awaitingNewScreeningTabSince: null,
        pendingOperatorTask: null,
        pausedSnapshot: null,
        activeResumeCheckpoint: null,
        activeSequentialSlot: null,
        lastError: null,
        lastErrorDiagnostics: null,
        lastPauseDetails: null,
        currentSeqIndex: preservedSeqIndex,
        currentPatientLabel: preservedPatientLabel,
        currentPatientId: null,
        currentEkavachId: null,
        currentPatientName: "",
        currentField: "",
        currentStage: "NCD Members List",
        currentAction: `Operator clicked NEXT — skipping paused row and moving to next eligible patient for ${preservedPatientLabel}`
      });

      await appendLog({
        level: "info",
        stage: "Operator Action",
        patientId: preservedPatientLabel,
        message: `Operator clicked NEXT on NCD Members list — skipped ${skipPatientName || skipEk || skipPid || "paused patient"} without consuming ${preservedPatientLabel} and continuing to the next eligible patient.`
      });

      await sendToTab(membersTab.id, { type: "START_OR_RESUME" }, { emitStatus: false });
      return {
        state: nextState,
        movedToNextPatient: true,
        closedScreeningTab: false,
        membersTabId: membersTab.id,
        preservedSeqIndex
      };
    }

    case "STOP_AUTOMATION": {
      clearNewTabWatchdog();
      const tabIds = new Set([data.state.activeTabId, data.state.membersTabId, data.state.screeningTabId].filter(Boolean));
      const nextState = await saveState({
        status: "idle",
        connectionMessage: "",
        currentStage: "Stopped",
        currentAction: "Stopped by operator",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        activeResumeCheckpoint: null
      });
      await appendLog({
        level: "warn",
        stage: "Automation",
        patientId: data.state.currentPatientId,
        message: "Automation stopped immediately by operator."
      });
      for (const tid of tabIds) {
        sendToTab(tid, { type: "STOP_SIGNAL" }, { autoAttach: false }).catch(() => {});
      }
      return { state: nextState };
    }

    case "RESET_PROGRESS": {
      clearNewTabWatchdog();
      const membersTab = await findMembersTab(data.state.membersTabId);
      const tabIds = new Set([data.state.activeTabId, data.state.membersTabId, data.state.screeningTabId].filter(Boolean));
      await metricsWriteQueue.catch(() => {});
      await chrome.storage.local.set({
        nandCompletedIds: [],
        nandSkippedIds: [],
        nandDisabledSkippedIds: [],
        nandEligibleIds: [],
        nandDetectedIds: [],
        nandNeedsAttention: [],
        nandFailed: [],
        nandMatchedIds: [],
        nandUnmatched: [],
        nandInvalid: [],
        nandDiscrepancies: []
      });
      const excelBatchTarget = getExcelBatchTarget(data.excelData);
      const firstSeqRow = excelBatchTarget > 0 ? getExcelSeqRow(data.excelData, 1) : null;
      const nextState = await saveState({
        ...DEFAULT_STATE,
        targetCount: excelBatchTarget,
        currentSeqIndex: excelBatchTarget > 0 ? 1 : 0,
        currentPatientLabel: firstSeqRow ? firstSeqRow.patientLabel : "",
        currentExcelRow: firstSeqRow ? firstSeqRow.rowNumber : null,
        excelFileName: data.excelData?.fileName || "",
        excelTotalRecords: Number(data.excelData?.totalRows) || 0,
        excelValidRecords: Number(data.excelData?.validCount) || 0,
        excelInvalidRecords: Number(data.excelData?.invalidCount) || 0,
        previewPortalPatients: data.state.previewPortalPatients || [],
        previewScannedAt: data.state.previewScannedAt || null,
        membersTabId: membersTab ? membersTab.id : null,
        activeTabId: membersTab ? membersTab.id : null,
        currentTabLabel: membersTab ? buildTabLabel(membersTab.id, membersTab.url) : "Not Connected",
        portalConnected: Boolean(membersTab),
        portalUrl: membersTab ? membersTab.url : "",
        activeResumeCheckpoint: null,
        currentAction: "Progress reset — ready to start from Patient 1"
      });
      await appendLog({
        level: "info",
        stage: "Automation",
        message: "Batch counters, completed/skipped/matched/unmatched/invalid/discrepancy lists, and error banner reset (uploaded Excel dataset preserved)."
      });
      for (const tid of tabIds) {
        sendToTab(tid, { type: "STOP_SIGNAL" }).catch(() => {});
      }
      return {
        state: nextState,
        completedIds: [],
        skippedIds: [],
        disabledSkippedIds: [],
        eligibleIds: [],
        needsAttentionIds: [],
        failedIds: [],
        matchedIds: [],
        unmatchedIds: [],
        invalidIds: [],
        discrepancies: []
      };
    }

    case "EXPECT_NEW_SCREENING_TAB": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        throw new Error(accessBlock);
      }
      const membersTabId = sender.tab ? sender.tab.id : data.state.membersTabId;
      const displayId = msg.ekavachId || msg.patientId || data.state.currentPatientId;

      // Prevent duplicate screening tabs for the same patient: if a screening tab for this exact patient
      // is already open, reuse and focus it instead of opening a second tab!
      const existingSamePatientTab = await findExactScreeningTabForPatient(
        msg.patientId,
        data.state.screeningTabId,
        membersTabId
      );
      if (existingSamePatientTab) {
        const existingUrl = getTabUrl(existingSamePatientTab);
        await saveState({
          membersTabId,
          screeningTabId: existingSamePatientTab.id,
          screeningTabPatientId: extractPatientId(existingUrl) || msg.patientId || null,
          activeTabId: existingSamePatientTab.id,
          currentPatientId: msg.patientId || extractPatientId(existingUrl) || data.state.currentPatientId,
          currentEkavachId: msg.ekavachId || null,
          currentPatientName: msg.patientName || "",
          awaitingNewScreeningTab: false,
          awaitingNewScreeningTabSince: null,
          currentStage: "Resuming Open Screening Tab",
          currentAction: `Reusing already-open CHO Screening tab #${existingSamePatientTab.id} for Patient ${displayId || "--"}`
        });
        await focusTabAndWindowSafely(existingSamePatientTab);
        attachToScreeningTab(existingSamePatientTab.id, existingUrl, true).catch(() => {});
        return {
          state: await getLightState(),
          reuseExistingTab: true,
          existingScreeningTabId: existingSamePatientTab.id
        };
      }

      const nextState = await saveState({
        membersTabId,
        awaitingNewScreeningTab: true,
        awaitingNewScreeningTabSince: Date.now(),
        currentPatientId: msg.patientId || data.state.currentPatientId,
        currentEkavachId: msg.ekavachId || null,
        currentPatientName: msg.patientName || "",
        currentStage: "Opening Screening Tab",
        currentAction: `Waiting for new CHO Screening tab for Patient ${displayId || "--"}`
      });
      startNewTabWatchdog(msg.patientId || data.state.currentPatientId);
      return { state: nextState, reuseExistingTab: false };
    }

    case "CANCEL_NEW_TAB_WAIT": {
      clearNewTabWatchdog();
      const nextState = await saveState({ awaitingNewScreeningTab: false, awaitingNewScreeningTabSince: null });
      return { state: nextState };
    }

    case "CLEAR_RESUME_CHECKPOINT": {
      const nextState = await saveState({ activeResumeCheckpoint: null });
      return { state: nextState };
    }

    case "OPERATOR_RESOLVE_TASK": {
      const targetTab = await findActivePortalTab(data.state);
      if (!targetTab) {
        throw new Error("Portal tab is no longer available.");
      }
      const isCancel = msg.decision === "cancel";
      const isNeedsAttention = msg.decision === "needs_attention";
      const nextState = await saveState({
        status: isCancel ? "paused" : "running",
        pendingOperatorTask: null,
        currentAction: isCancel
          ? "Paused by operator at verification gate"
          : isNeedsAttention
          ? "Marking patient Needs Attention & moving to next patient"
          : "Applying operator-verified entries and saving section"
      });
      await sendToTab(targetTab.id, {
        type: "OPERATOR_RESPONSE",
        taskId: msg.taskId,
        decision: msg.decision || "approve",
        payload: msg.payload || {}
      });
      return { state: nextState };
    }

    case "CONTENT_STATUS": {
      const tabId = sender.tab ? sender.tab.id : data.state.activeTabId;
      const url = sender.tab?.url || data.state.portalUrl;
      const screening = isScreeningUrl(url);
      const members = isMembersUrl(url);

      // Ignore stale in-flight progress updates arriving after operator paused, stopped, or hit an error
      const isTerminalOrPaused =
        data.state.status === "paused" ||
        data.state.status === "idle" ||
        data.state.status === "completed" ||
        data.state.status === "error";
      if (isTerminalOrPaused && msg.status !== "completed" && msg.status !== "paused" && msg.status !== "error") {
        return { state: data.state, ignoredStale: true };
      }

      const patch = {
        activeTabId: tabId,
        portalConnected: true,
        portalUrl: url,
        currentTabLabel: buildTabLabel(tabId, url)
      };
      if (members && tabId) {
        const isRedirectedScreening =
          Boolean(data.state.screeningTabId && data.state.screeningTabId === tabId) &&
          Boolean(data.state.membersTabId && data.state.membersTabId !== tabId);
        if (!isRedirectedScreening) {
          patch.membersTabId = tabId;
        }
      }
      if (screening && tabId) {
        clearNewTabWatchdog();
        patch.screeningTabId = tabId;
        patch.screeningTabPatientId = extractPatientId(url) || data.state.screeningTabPatientId || null;
        patch.awaitingNewScreeningTab = false;
        patch.awaitingNewScreeningTabSince = null;
      }
      if (msg.currentPatientId !== undefined) patch.currentPatientId = msg.currentPatientId;
      if (msg.currentEkavachId !== undefined) patch.currentEkavachId = msg.currentEkavachId;
      if (msg.currentPatientName !== undefined) patch.currentPatientName = msg.currentPatientName;
      if (msg.currentSeqIndex !== undefined) patch.currentSeqIndex = msg.currentSeqIndex;
      if (msg.currentPatientLabel !== undefined) patch.currentPatientLabel = msg.currentPatientLabel;
      if (msg.portalCursorIndex !== undefined) patch.portalCursorIndex = msg.portalCursorIndex;
      if (msg.currentPortalRowNumber !== undefined) patch.currentPortalRowNumber = msg.currentPortalRowNumber;
      if (msg.currentStage !== undefined) patch.currentStage = msg.currentStage;
      if (msg.currentField !== undefined) patch.currentField = msg.currentField;
      if (msg.currentExcelRow !== undefined) patch.currentExcelRow = msg.currentExcelRow;
      if (msg.currentAction !== undefined) patch.currentAction = msg.currentAction;
      if (msg.connectionMessage !== undefined) patch.connectionMessage = msg.connectionMessage;
      if (msg.status !== undefined) patch.status = msg.status;
      if (msg.pendingOperatorTask !== undefined) patch.pendingOperatorTask = msg.pendingOperatorTask;
      if (msg.lastError !== undefined) patch.lastError = msg.lastError;
      if (msg.lastSuccessfulSave !== undefined) patch.lastSuccessfulSave = msg.lastSuccessfulSave;

      const nextState = await saveState(patch);
      return { state: nextState };
    }

    case "LOCK_SEQUENTIAL_SLOT": {
      const accessBlock = getAutomationAccessBlockReason(data.settings, data.timerStatus, data.licenseStatus);
      if (accessBlock) {
        throw new Error(accessBlock);
      }
      const slot = {
        seqIndex: Number(msg.seqIndex) || data.state.currentSeqIndex || 1,
        patientLabel: String(msg.patientLabel || `Patient ${msg.seqIndex || 1}`),
        excelRowNumber: Number(msg.excelRowNumber) || null,
        assignedPortalPatientId: String(msg.assignedPortalPatientId || ""),
        assignedStableKey: String(msg.assignedStableKey || msg.assignedPortalPatientId || "").toUpperCase(),
        assignedEkavachId: String(msg.assignedEkavachId || ""),
        assignedPortalName: String(msg.assignedPortalName || ""),
        portalRowIndex: Number.isFinite(msg.portalRowIndex) ? msg.portalRowIndex : data.state.portalCursorIndex,
        lockedAt: new Date().toISOString()
      };
      const nextState = await saveState({
        currentSeqIndex: slot.seqIndex,
        currentPatientLabel: slot.patientLabel,
        currentExcelRow: slot.excelRowNumber,
        activeSequentialSlot: slot,
        portalCursorIndex: slot.portalRowIndex + 1,
        currentPortalRowNumber: slot.portalRowIndex + 1,
        currentPatientId: slot.assignedPortalPatientId || data.state.currentPatientId,
        currentEkavachId: slot.assignedEkavachId || null,
        currentPatientName: slot.assignedPortalName || ""
      });
      await appendLog({
        level: "info",
        stage: "Sequential Mapping",
        patientId: slot.patientLabel,
        message: `Locked ${slot.patientLabel}${slot.excelRowNumber ? ` (Excel Row #${slot.excelRowNumber})` : ""} → Portal Row #${slot.portalRowIndex + 1}${slot.assignedPortalName ? ` (${slot.assignedPortalName})` : ""}${slot.assignedEkavachId ? ` [${slot.assignedEkavachId}]` : ""}.`
      });
      return { state: nextState, slot };
    }

    case "CONTENT_MAPPING_PAUSED": {
      clearNewTabWatchdog();
      const reason = String(msg.reason || "Sequential mapping confirmation required before continuing.");
      const pauseSnapshot = buildPausedSnapshot(data.state, sender, {
        ...(msg.pauseContext || {}),
        pausedStatus: "paused",
        sectionLabel: msg.pauseContext?.sectionLabel || "Mapping Verification",
        errorCode: msg.pauseContext?.errorCode || "MAPPING_SAFETY_STOP",
        errorMessage: reason,
        pendingAction: reason
      });
      const nextState = await saveState({
        status: "paused",
        connectionMessage: "",
        lastStartMode: "resume",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        pausedSnapshot: pauseSnapshot,
        currentStage: "Mapping Verification",
        currentAction: `Paused — ${reason}`,
        lastError: `[MAPPING_SAFETY_STOP] ${reason}`
      });
      await appendLog({
        level: "warn",
        stage: "Sequential Mapping",
        patientId: data.state.currentPatientLabel || data.state.currentPatientId,
        message: `Automation paused for mapping safety: ${reason}`
      });
      return { state: nextState };
    }

    case "CONTENT_SECTION_SAVED": {
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const sectionKey = String(msg.sectionKey || "").trim();
      const prevMap =
        data.state.completedSectionsByPatient && typeof data.state.completedSectionsByPatient === "object"
          ? { ...data.state.completedSectionsByPatient }
          : {};
      if (pid && sectionKey) {
        const existing = Array.isArray(prevMap[pid]) ? prevMap[pid] : [];
        if (!existing.includes(sectionKey)) {
          prevMap[pid] = [...existing, sectionKey];
        }
      }
      const prevTrackers =
        data.state.sectionTrackersByPatient && typeof data.state.sectionTrackersByPatient === "object"
          ? { ...data.state.sectionTrackersByPatient }
          : {};
      if (pid && msg.sectionTracker && typeof msg.sectionTracker === "object") {
        prevTrackers[pid] = msg.sectionTracker;
      }
      const saveInfo = {
        section: msg.section || data.state.currentStage || "Section",
        sectionKey: sectionKey || null,
        patientId: pid,
        ekavachId: msg.ekavachId || data.state.currentEkavachId || "",
        patientLabel: msg.patientLabel || data.state.currentPatientLabel || "",
        timestamp: new Date().toISOString(),
        detail: msg.detail || "Saved"
      };
      const nextState = await saveState({
        lastSuccessfulSave: saveInfo,
        completedSectionsByPatient: prevMap,
        sectionTrackersByPatient: prevTrackers,
        pausedSnapshot: null,
        lastError: null,
        lastErrorDiagnostics: null
      });
      return { state: nextState, lastSuccessfulSave: saveInfo };
    }

    case "CONTENT_SECTION_TRACKER_UPDATE": {
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const prevTrackers =
        data.state.sectionTrackersByPatient && typeof data.state.sectionTrackersByPatient === "object"
          ? { ...data.state.sectionTrackersByPatient }
          : {};
      if (pid && msg.sectionTracker && typeof msg.sectionTracker === "object") {
        prevTrackers[pid] = msg.sectionTracker;
      }
      const nextState = await saveState({
        sectionTrackersByPatient: prevTrackers
      });
      return { state: nextState };
    }

    case "CONTENT_CONFIRMATION_EVENT": {
      const incoming = msg.entry || {};
      const confirmationId = String(incoming.confirmationId || `conf_${Date.now()}`);
      const existingLogs = Array.isArray(data.confirmationLogs) ? data.confirmationLogs : [];
      const prev = existingLogs.find((x) => x.confirmationId === confirmationId) || {};
      const validStatuses = new Set(["Pending", "Verified", "Approved", "Failed"]);
      const status = validStatuses.has(incoming.status) ? incoming.status : prev.status || "Pending";

      const record = {
        confirmationId,
        patientNumber:
          incoming.patientNumber ||
          prev.patientNumber ||
          data.state.currentPatientLabel ||
          (data.state.currentSeqIndex ? `Patient ${data.state.currentSeqIndex}` : "") ||
          incoming.patientId ||
          data.state.currentPatientId ||
          "—",
        patientId: incoming.patientId || prev.patientId || data.state.currentPatientId || "",
        ekavachId: incoming.ekavachId || prev.ekavachId || data.state.currentEkavachId || "",
        section: incoming.section || prev.section || data.state.currentStage || "Screening",
        message: incoming.message || prev.message || "Portal confirmation",
        excelVerificationStatus: incoming.excelVerificationStatus || prev.excelVerificationStatus || "Verified",
        status,
        portalResponse: incoming.portalResponse || prev.portalResponse || "Waiting for portal response",
        autoApproved:
          typeof incoming.autoApproved === "boolean"
            ? incoming.autoApproved
            : Boolean(prev.autoApproved),
        dialogType: incoming.dialogType || prev.dialogType || "html",
        matchedPattern: incoming.matchedPattern || prev.matchedPattern || "",
        timestamp: incoming.timestamp || new Date().toISOString()
      };

      const filtered = existingLogs.filter((x) => x.confirmationId !== confirmationId);
      const nextConfirmationLogs = [record, ...filtered].slice(0, MAX_CONFIRMATION_LOGS);
      await chrome.storage.local.set({ nandConfirmationLogs: nextConfirmationLogs });

      const nextState = await saveState({
        lastConfirmation: record
      });
      return { state: nextState, lastConfirmation: record, confirmationLogs: nextConfirmationLogs };
    }

    case "CONTENT_PATIENT_NEEDS_ATTENTION": {
      clearNewTabWatchdog();
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const patientName = String(msg.patientName || data.state.currentPatientName || "").trim();
      const entry = {
        patientId: pid || ekavachId || `UNKNOWN_${Date.now()}`,
        ekavachId,
        patientName,
        category: msg.category || "",
        seqIndex: Number(msg.seqIndex) || null,
        patientLabel: String(msg.patientLabel || "").trim(),
        rowNumber: msg.rowNumber ?? null,
        stage: msg.stage || data.state.currentStage || "Screening",
        missingFields: Array.isArray(msg.missingFields) ? msg.missingFields : [],
        sectionsSaved: Array.isArray(msg.sectionsSaved) ? msg.sectionsSaved : [],
        genuinelyDisabledSections: Array.isArray(msg.genuinelyDisabledSections) ? msg.genuinelyDisabledSections : [],
        pendingSections: Array.isArray(msg.pendingSections) ? msg.pendingSections : [],
        reason: msg.reason || "Missing required clinical information",
        timestamp: new Date().toISOString()
      };
      const existing = data.needsAttentionIds.filter(
        (x) => x.patientId !== entry.patientId && (!ekavachId || x.ekavachId !== ekavachId)
      );
      const nextNeeds = [entry, ...existing];
      await chrome.storage.local.set({ nandNeedsAttention: nextNeeds });
      const nextState = await saveState({
        needsAttentionCount: nextNeeds.length,
        disabledSectionsPatientCount: nextNeeds.filter((n) => n?.category === "disabled_sections").length,
        pendingOperatorTask: null,
        status: msg.continueBatch ? "running" : "paused",
        currentAction: msg.continueBatch
          ? `Marked ${entry.ekavachId || entry.patientId} as Needs Attention — moving to next patient`
          : `Paused — ${entry.ekavachId || entry.patientId} Needs Attention (${entry.reason})`
      });
      await appendLog({
        level: "warn",
        stage: entry.stage,
        patientId: entry.ekavachId || entry.patientId,
        message: `Patient ${entry.ekavachId || entry.patientId}${patientName ? ` (${patientName})` : ""} marked Needs Attention: ${entry.reason}. Not counted as completed.`
      });
      return { state: nextState, needsAttentionIds: nextNeeds };
    }

    case "CONTENT_PATIENT_FAILED": {
      clearNewTabWatchdog();
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const entry = {
        patientId: pid || ekavachId || `FAILED_${Date.now()}`,
        ekavachId,
        patientName: String(msg.patientName || data.state.currentPatientName || "").trim(),
        stage: msg.stage || data.state.currentStage || "Workflow",
        code: msg.code || "FAILED",
        message: msg.message || "Screening failed",
        timestamp: new Date().toISOString()
      };
      const existing = data.failedIds.filter((x) => x.patientId !== entry.patientId);
      const nextFailed = [entry, ...existing];
      await chrome.storage.local.set({ nandFailed: nextFailed });
      const nextState = await saveState({ failedCount: nextFailed.length });
      return { state: nextState, failedIds: nextFailed };
    }

    case "UPSERT_PATIENT_RECORD": {
      assertDeveloperAuthorized(sender, msg);
      const rec = msg.record || {};
      const key = String(rec.id || "").trim().toUpperCase();
      if (!key) throw new Error("Patient ID or Ekavach ID is required.");
      const clean = {
        id: key,
        height: rec.height !== undefined && rec.height !== "" ? String(rec.height).trim() : "",
        weight: rec.weight !== undefined && rec.weight !== "" ? String(rec.weight).trim() : "",
        systolic: rec.systolic !== undefined && rec.systolic !== "" ? String(rec.systolic).trim() : "",
        diastolic: rec.diastolic !== undefined && rec.diastolic !== "" ? String(rec.diastolic).trim() : "",
        heartRate: rec.heartRate !== undefined && rec.heartRate !== "" ? String(rec.heartRate).trim() : "",
        randomGlucose:
          rec.randomGlucose !== undefined && rec.randomGlucose !== "" ? String(rec.randomGlucose).trim() : "",
        updatedAt: new Date().toISOString()
      };
      const nextRecords = { ...data.patientRecords, [key]: clean };
      await chrome.storage.local.set({ nandPatientRecords: nextRecords });
      bumpPatientRecordsRevision();
      await appendLog({
        level: "info",
        stage: "Authorized Records",
        patientId: key,
        message: `Saved authorized clinical record for Patient ID ${key} (strictly isolated to this ID).`
      });
      return { patientRecords: nextRecords };
    }

    case "DELETE_PATIENT_RECORD": {
      assertDeveloperAuthorized(sender, msg);
      const key = String(msg.id || "").trim().toUpperCase();
      const nextRecords = { ...data.patientRecords };
      delete nextRecords[key];
      await chrome.storage.local.set({ nandPatientRecords: nextRecords });
      bumpPatientRecordsRevision();
      return { patientRecords: nextRecords };
    }

    case "CLEAR_PATIENT_RECORDS": {
      assertDeveloperAuthorized(sender, msg);
      await chrome.storage.local.set({ nandPatientRecords: {} });
      bumpPatientRecordsRevision();
      return { patientRecords: {} };
    }

    case "SAVE_EXCEL_DATASET": {
      const ds = msg.dataset;
      if (!ds || typeof ds !== "object" || !Array.isArray(ds.rows) || ds.rows.length === 0) {
        throw new Error("Invalid or empty Excel dataset.");
      }
      clearNewTabWatchdog();
      const batchTarget = getExcelBatchTarget(ds);
      const firstRow = batchTarget > 0 ? getExcelSeqRow(ds, 1) : null;
      await metricsWriteQueue.catch(() => {});
      await chrome.storage.local.set({
        nandExcelData: ds,
        nandCompletedIds: [],
        nandSkippedIds: [],
        nandDisabledSkippedIds: [],
        nandEligibleIds: [],
        nandDetectedIds: [],
        nandNeedsAttention: [],
        nandFailed: [],
        nandMatchedIds: [],
        nandUnmatched: [],
        nandInvalid: [],
        nandDiscrepancies: []
      });
      bumpExcelDataRevision();
      const nextState = await saveState({
        status: "idle",
        targetCount: batchTarget,
        completedCount: 0,
        skippedCount: 0,
        disabledSkippedCount: 0,
        fillCbacSkippedCount: 0,
        needsAttentionCount: 0,
        disabledSectionsPatientCount: 0,
        failedCount: 0,
        eligibleFoundCount: 0,
        portalTotalRows: 0,
        currentlyLoadedCount: 0,
        totalDetectedCount: 0,
        portalActiveExamineCount: 0,
        portalDisabledExamineCount: 0,
        remainingEligibleCount: 0,
        excelFileName: ds.fileName || "uploaded.xlsx",
        excelTotalRecords: Number(ds.totalRows) || ds.rows.length,
        excelValidRecords: Number(ds.validCount) || batchTarget,
        excelInvalidRecords: Number(ds.invalidCount) || 0,
        matchedCount: 0,
        unmatchedCount: 0,
        invalidDataCount: 0,
        discrepancyCount: 0,
        currentSeqIndex: batchTarget > 0 ? 1 : 0,
        currentPatientLabel: firstRow ? firstRow.patientLabel : "",
        currentExcelRow: firstRow ? firstRow.rowNumber : null,
        activeSequentialSlot: null,
        pausedSnapshot: null,
        completedSectionsByPatient: {},
        sectionTrackersByPatient: {},
        pendingOperatorTask: null,
        awaitingNewScreeningTab: false,
        portalCursorIndex: 0,
        currentPortalRowNumber: 0,
        lastError: null,
        lastErrorDiagnostics: null,
        currentAction: `Excel loaded: ${ds.fileName} — screening target automatically set to ${batchTarget} patient(s)`
      });
      await appendLog({
        level: "success",
        stage: "Excel Upload",
        message: `Loaded local Excel "${ds.fileName}": ${ds.totalRows} row(s) (${batchTarget} valid). Screening target automatically set to ${batchTarget}.`
      });
      return { excelData: ds, state: nextState };
    }

    case "CLEAR_EXCEL_DATASET": {
      clearNewTabWatchdog();
      await metricsWriteQueue.catch(() => {});
      await chrome.storage.local.set({
        nandExcelData: null,
        nandCompletedIds: [],
        nandSkippedIds: [],
        nandDisabledSkippedIds: [],
        nandEligibleIds: [],
        nandDetectedIds: [],
        nandNeedsAttention: [],
        nandFailed: [],
        nandMatchedIds: [],
        nandUnmatched: [],
        nandInvalid: [],
        nandDiscrepancies: []
      });
      bumpExcelDataRevision();
      const nextState = await saveState({
        status: "idle",
        targetCount: 0,
        completedCount: 0,
        skippedCount: 0,
        disabledSkippedCount: 0,
        fillCbacSkippedCount: 0,
        needsAttentionCount: 0,
        disabledSectionsPatientCount: 0,
        failedCount: 0,
        eligibleFoundCount: 0,
        portalTotalRows: 0,
        currentlyLoadedCount: 0,
        totalDetectedCount: 0,
        portalActiveExamineCount: 0,
        portalDisabledExamineCount: 0,
        remainingEligibleCount: 0,
        excelFileName: "",
        excelTotalRecords: 0,
        excelValidRecords: 0,
        excelInvalidRecords: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        invalidDataCount: 0,
        discrepancyCount: 0,
        currentSeqIndex: 0,
        currentPatientLabel: "",
        activeSequentialSlot: null,
        pausedSnapshot: null,
        completedSectionsByPatient: {},
        sectionTrackersByPatient: {},
        pendingOperatorTask: null,
        currentExcelRow: null,
        currentField: "",
        lastError: null,
        lastErrorDiagnostics: null
      });
      await appendLog({
        level: "info",
        stage: "Excel Upload",
        message: "Cleared uploaded Excel dataset from local browser storage."
      });
      return { excelData: null, state: nextState };
    }

    case "CONTENT_PATIENT_MATCHED": {
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const patientName = String(msg.patientName || data.state.currentPatientName || "").trim();
      const rowNumber = Number(msg.rowNumber) || null;
      const entry = {
        patientId: pid || ekavachId,
        ekavachId,
        patientName,
        rowNumber,
        matchedAt: new Date().toISOString()
      };
      const existing = data.matchedIds.filter(
        (m) => m.patientId !== entry.patientId && (!ekavachId || m.ekavachId !== ekavachId)
      );
      const nextMatched = [entry, ...existing];
      await chrome.storage.local.set({ nandMatchedIds: nextMatched });
      const nextState = await saveState({
        matchedCount: nextMatched.length,
        currentExcelRow: rowNumber
      });
      await appendLog({
        level: "info",
        stage: "Excel Match",
        patientId: ekavachId || pid,
        message: `Exact Patient ID match verified: ${ekavachId || pid} → Excel Row #${rowNumber || "?"}.`
      });
      return { state: nextState, matchedIds: nextMatched };
    }

    case "CONTENT_PATIENT_UNMATCHED": {
      clearNewTabWatchdog();
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const patientName = String(msg.patientName || data.state.currentPatientName || "").trim();
      const displayId = ekavachId || pid || "UNKNOWN";
      const reason =
        msg.reason ||
        `Patient ID "${displayId}" was not found in the uploaded Excel file. Numeric fields were not filled and screening was paused.`;
      const entry = {
        patientId: pid || displayId,
        ekavachId,
        patientName,
        stage: msg.stage || data.state.currentStage || "Excel Match",
        reason,
        timestamp: new Date().toISOString()
      };
      const existing = data.unmatchedIds.filter(
        (u) => u.patientId !== entry.patientId && (!ekavachId || u.ekavachId !== ekavachId)
      );
      const nextUnmatched = [entry, ...existing];
      await chrome.storage.local.set({ nandUnmatched: nextUnmatched });
      const nextState = await saveState({
        status: "paused",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        currentField: "",
        currentExcelRow: null,
        unmatchedCount: nextUnmatched.length,
        currentStage: "Unmatched Patient",
        currentAction: `Paused — Patient ID ${displayId} not found in Excel`,
        lastError: `[UNMATCHED_PATIENT] ${reason}`
      });
      await appendLog({
        level: "warn",
        stage: "Excel Match",
        patientId: displayId,
        message: `Unmatched Patient ID ${displayId}${patientName ? ` (${patientName})` : ""}: ${reason}`
      });
      return { state: nextState, unmatchedIds: nextUnmatched };
    }

    case "CONTENT_PATIENT_INVALID_DATA": {
      clearNewTabWatchdog();
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const patientName = String(msg.patientName || data.state.currentPatientName || "").trim();
      const seqIndex = Number(msg.seqIndex) || Number(data.state.currentSeqIndex) || null;
      const patientLabel = String(msg.patientLabel || data.state.currentPatientLabel || (seqIndex ? `Patient ${seqIndex}` : "")).trim();
      const displayId = patientLabel || ekavachId || pid || "UNKNOWN";
      const rowNumber = Number(msg.rowNumber) || null;
      const field = String(msg.field || "Unknown Field");
      const value = msg.value !== undefined && msg.value !== null ? String(msg.value) : "";
      const stage = msg.stage || data.state.currentStage || "Validation";
      const reason =
        msg.reason ||
        `${patientLabel ? `${patientLabel} · ` : ""}Row ${rowNumber || "?"} · ${field} ("${value}") failed validation. Incomplete screening was not submitted.`;
      const entry = {
        seqIndex,
        patientLabel,
        patientId: pid || displayId,
        ekavachId,
        patientName,
        rowNumber,
        field,
        value,
        stage,
        reason,
        timestamp: new Date().toISOString()
      };
      const existing = data.invalidIds.filter(
        (x) => !(x.patientLabel === entry.patientLabel && x.field === entry.field && x.rowNumber === entry.rowNumber)
      );
      const nextInvalid = [entry, ...existing];
      await chrome.storage.local.set({ nandInvalid: nextInvalid });
      await appendError({
        code: "INVALID_EXCEL_DATA",
        stage,
        patientId: displayId,
        message: reason,
        detail: `${patientLabel ? `${patientLabel} | ` : ""}Excel Row #${rowNumber || "?"} | Field: ${field} | Value: "${value}"`
      });
      const pauseSnapshot = buildPausedSnapshot(data.state, sender, {
        ...(msg.pauseContext || {}),
        pausedStatus: "paused",
        patientId: pid || displayId,
        ekavachId,
        patientName,
        seqIndex,
        patientLabel,
        excelRowNumber: rowNumber,
        sectionLabel: stage,
        errorCode: "INVALID_EXCEL_DATA",
        errorMessage: reason,
        pendingAction: `Fix Excel Row #${rowNumber || "?"} (${field}) and resume`
      });
      const nextState = await saveState({
        status: "paused",
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        pausedSnapshot: pauseSnapshot,
        currentField: field,
        currentExcelRow: rowNumber,
        invalidDataCount: nextInvalid.length,
        currentStage: stage,
        currentAction: `Paused — Invalid Excel data (${patientLabel || "Row"} #${rowNumber || "?"} · ${field})`,
        lastError: `[INVALID_EXCEL_DATA] ${reason}`
      });
      return { state: nextState, invalidIds: nextInvalid };
    }

    case "CONTENT_PORTAL_DISCREPANCY": {
      const pid = String(msg.patientId || data.state.currentPatientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const patientName = String(msg.patientName || data.state.currentPatientName || "").trim();
      const seqIndex = Number(msg.seqIndex) || Number(data.state.currentSeqIndex) || null;
      const patientLabel = String(msg.patientLabel || data.state.currentPatientLabel || (seqIndex ? `Patient ${seqIndex}` : "")).trim();
      const displayId = patientLabel || ekavachId || pid || "UNKNOWN";
      const entry = {
        seqIndex,
        patientLabel,
        patientId: pid || displayId,
        ekavachId,
        patientName,
        rowNumber: Number(msg.rowNumber) || data.state.currentExcelRow || null,
        section: String(msg.section || data.state.currentStage || "Screening"),
        field: String(msg.field || "Field"),
        portalValue: String(msg.portalValue ?? ""),
        excelValue: String(msg.excelValue ?? ""),
        timestamp: new Date().toISOString()
      };
      const existing = data.discrepancies.filter(
        (d) => !(d.patientLabel === entry.patientLabel && d.section === entry.section && d.field === entry.field)
      );
      const nextDiscrepancies = [entry, ...existing];
      await chrome.storage.local.set({ nandDiscrepancies: nextDiscrepancies });
      const nextState = await saveState({
        discrepancyCount: nextDiscrepancies.length
      });
      await appendLog({
        level: "warn",
        stage: entry.section,
        patientId: displayId,
        message: `Preserved existing portal ${entry.field}="${entry.portalValue}" (differs from ${patientLabel || "Excel"} Row #${entry.rowNumber || "?"} value "${entry.excelValue}").`
      });
      return { state: nextState, discrepancies: nextDiscrepancies };
    }

    case "CONTENT_LOG": {
      const log = await appendLog(msg.entry || {});
      return { log };
    }

    case "CONTENT_ERROR": {
      clearNewTabWatchdog();
      const error = await appendError(msg.entry || {});
      const shouldPause = msg.pauseOnError !== false;
      const pauseDetails = msg.pauseDetails || msg.entry?.pauseDetails || msg.pauseContext?.pauseDetails || null;
      const pauseSnapshot = shouldPause
        ? buildPausedSnapshot(data.state, sender, {
            ...(msg.pauseContext || {}),
            pausedStatus: "error",
            sectionLabel: pauseDetails?.section || msg.pauseContext?.sectionLabel || msg.entry?.stage || data.state.currentStage,
            errorCode: error.code,
            errorMessage: error.message,
            pauseDetails,
            pendingAction: msg.pauseContext?.pendingAction || error.message
          })
        : data.state.pausedSnapshot;
      const nextState = await saveState({
        status: shouldPause ? "error" : data.state.status,
        connectionMessage: shouldPause ? "Automation Paused – Action Needed." : data.state.connectionMessage,
        lastStartMode: shouldPause ? "resume" : data.state.lastStartMode,
        lastPauseDetails: shouldPause ? pauseDetails : data.state.lastPauseDetails,
        awaitingNewScreeningTab: false,
        pendingOperatorTask: null,
        pausedSnapshot: pauseSnapshot,
        currentStage: pauseDetails?.section || msg.entry?.stage || data.state.currentStage,
        currentAction: shouldPause ? "Automation Paused – Action Needed." : `Error: ${error.code}`,
        lastError: `[${error.code}] ${error.message}`,
        lastErrorDiagnostics: error.diagnostics || null
      });
      return { error, state: nextState };
    }

    case "CONTENT_SCAN_METRICS": {
      return await applyScanMetricsUpdate(msg);
    }

    case "CONTENT_PATIENT_COMPLETED": {
      const patientId = String(msg.patientId || "").trim();
      const ekavachId = String(msg.ekavachId || data.state.currentEkavachId || "").trim();
      const patientName = String(msg.patientName || data.state.currentPatientName || "").trim();
      const seqIndex = Number(msg.seqIndex) || Number(data.state.activeSequentialSlot?.seqIndex) || Number(data.state.currentSeqIndex) || (data.completedIds.length + 1);
      const patientLabel = String(msg.patientLabel || data.state.activeSequentialSlot?.patientLabel || data.state.currentPatientLabel || `Patient ${seqIndex}`);
      const rowNumber = msg.rowNumber ?? data.state.activeSequentialSlot?.excelRowNumber ?? data.state.currentExcelRow ?? null;

      if (!patientId) {
        throw new Error("Missing patientId for completion record.");
      }
      const sectionsProcessed = Array.isArray(msg.sectionsProcessed)
        ? msg.sectionsProcessed
        : Array.isArray(msg.sections)
        ? msg.sections
        : [];
      const skippedDisabledSections = Array.isArray(msg.skippedDisabledSections)
        ? msg.skippedDisabledSections
        : [];
      const sectionStatuses =
        msg.sectionStatuses && typeof msg.sectionStatuses === "object"
          ? { ...msg.sectionStatuses }
          : null;
      const portalPatientId = String(
        msg.portalPatientId || data.state.activeSequentialSlot?.assignedPortalPatientId || patientId
      ).trim();
      const stableKey = String(
        msg.stableKey ||
          data.state.activeSequentialSlot?.assignedStableKey ||
          portalPatientId ||
          ekavachId ||
          patientId
      )
        .trim()
        .toUpperCase();
      const alreadyExists = data.completedIds.some(
        (c) =>
          c.patientId === patientId ||
          (ekavachId && c.ekavachId && c.ekavachId === ekavachId) ||
          (portalPatientId && c.portalPatientId && c.portalPatientId === portalPatientId) ||
          (stableKey && c.stableKey && String(c.stableKey).toUpperCase() === stableKey)
      );
      const nextCompleted = alreadyExists
        ? data.completedIds
        : [
            {
              seqIndex,
              patientLabel,
              patientId,
              portalPatientId,
              stableKey,
              ekavachId,
              patientName,
              rowNumber,
              completedAt: new Date().toISOString(),
              stagesVerified: sectionsProcessed.length + skippedDisabledSections.length || 1,
              sections: sectionsProcessed,
              skippedDisabledSections,
              sectionStatuses,
              healthInfrastructure: msg.healthInfrastructure || data.settings.healthInfrastructure
            },
            ...data.completedIds
          ];

      const newCount = nextCompleted.length;
      const effectiveTarget = getExcelBatchTarget(data.excelData) || Number(data.state.targetCount) || newCount;
      const finishedAll = newCount >= effectiveTarget;
      const nextSeq = finishedAll ? seqIndex : seqIndex + 1;
      const nextExcelRowObj = !finishedAll ? getExcelSeqRow(data.excelData, nextSeq) : null;

      const completedPidUpper = patientId.toUpperCase();
      const completedEkUpper = ekavachId.toUpperCase();
      const cleanedFailed = (data.failedIds || []).filter((f) => {
        const fp = String(f?.patientId || "").trim().toUpperCase();
        const fe = String(f?.ekavachId || "").trim().toUpperCase();
        if (fp === completedPidUpper) return false;
        if (completedEkUpper && fe && fe === completedEkUpper) return false;
        return true;
      });
      const cleanedNeedsAttention = (data.needsAttentionIds || []).filter((n) => {
        const np = String(n?.patientId || "").trim().toUpperCase();
        const ne = String(n?.ekavachId || "").trim().toUpperCase();
        if (np === completedPidUpper) return false;
        if (completedEkUpper && ne && ne === completedEkUpper) return false;
        return true;
      });

      await chrome.storage.local.set({
        nandCompletedIds: nextCompleted,
        nandFailed: cleanedFailed,
        nandNeedsAttention: cleanedNeedsAttention
      });

      const prevRemainingEligible = Number(data.state.remainingEligibleCount) || 0;
      const nextRemainingEligible = prevRemainingEligible > 0 ? Math.max(0, prevRemainingEligible - 1) : 0;

      const nextCompletedSectionsMap =
        data.state.completedSectionsByPatient && typeof data.state.completedSectionsByPatient === "object"
          ? { ...data.state.completedSectionsByPatient }
          : {};
      delete nextCompletedSectionsMap[patientId];

      const nextSectionTrackersMap =
        data.state.sectionTrackersByPatient && typeof data.state.sectionTrackersByPatient === "object"
          ? { ...data.state.sectionTrackersByPatient }
          : {};
      delete nextSectionTrackersMap[patientId];

      const skippedTag =
        skippedDisabledSections.length > 0
          ? ` | Skipped – Completed: ${skippedDisabledSections.join(", ")}`
          : "";

      const nextState = await saveState({
        completedCount: newCount,
        failedCount: cleanedFailed.length,
        needsAttentionCount: cleanedNeedsAttention.length,
        disabledSectionsPatientCount: cleanedNeedsAttention.filter((n) => n?.category === "disabled_sections").length,
        remainingEligibleCount: nextRemainingEligible,
        currentSeqIndex: nextSeq,
        currentPatientLabel: finishedAll ? "" : nextExcelRowObj ? nextExcelRowObj.patientLabel : `Patient ${nextSeq}`,
        activeSequentialSlot: null,
        completedSectionsByPatient: nextCompletedSectionsMap,
        sectionTrackersByPatient: nextSectionTrackersMap,
        pausedSnapshot: null,
        activeResumeCheckpoint: null,
        currentPatientId: null,
        currentEkavachId: null,
        currentPatientName: "",
        currentField: "",
        currentExcelRow: finishedAll ? null : nextExcelRowObj ? nextExcelRowObj.rowNumber : null,
        currentStage: finishedAll
          ? "Batch Completed — Ready for Review"
          : "Returning to NCD Members Tab",
        currentAction: finishedAll
          ? `Batch complete: ${newCount}/${effectiveTarget} screened sequentially. Review report below.`
          : `Verified ${patientLabel}${rowNumber ? ` (Row #${rowNumber})` : ""} completed (${newCount}/${effectiveTarget})${skippedTag} — advancing to Patient ${nextSeq}`,
        status: finishedAll ? "completed" : "running",
        connectionMessage: finishedAll ? "" : "Automation Running...",
        pendingOperatorTask: null
      });

      await appendLog({
        level: "success",
        stage: "Verification",
        patientId: patientLabel,
        message: finishedAll
          ? `${patientLabel} (${ekavachId || patientId}) completed (${sectionsProcessed.join(", ")}${skippedTag}). Sequential batch target reached (${newCount}/${effectiveTarget}).`
          : `${patientLabel} (${ekavachId || patientId}) completed (${newCount}/${effectiveTarget}${skippedTag}). Advancing sequentially to Patient ${nextSeq}.`
      });

      return { state: nextState, completedIds: nextCompleted, finishedAll, completedStored: true };
    }

    case "CLEAR_LOGS": {
      await chrome.storage.local.set({ nandLogs: [] });
      return { logs: [] };
    }

    case "CLEAR_CONFIRMATION_LOGS": {
      await chrome.storage.local.set({ nandConfirmationLogs: [] });
      const nextState = await saveState({ lastConfirmation: null });
      return { confirmationLogs: [], state: nextState };
    }

    case "CLEAR_ERRORS": {
      await chrome.storage.local.set({ nandErrors: [] });
      const nextState = await saveState({ lastError: null, lastErrorDiagnostics: null });
      return { errors: [], state: nextState };
    }

    case "CLEAR_COMPLETED": {
      await chrome.storage.local.set({ nandCompletedIds: [] });
      const nextState = await saveState({ completedCount: 0 });
      return { completedIds: [], state: nextState };
    }

    case "CLEAR_NEEDS_ATTENTION":
    case "CLEAR_EXCEL_ISSUES": {
      await chrome.storage.local.set({
        nandNeedsAttention: [],
        nandFailed: [],
        nandUnmatched: [],
        nandInvalid: [],
        nandDiscrepancies: []
      });
      const nextState = await saveState({
        needsAttentionCount: 0,
        disabledSectionsPatientCount: 0,
        failedCount: 0,
        unmatchedCount: 0,
        invalidDataCount: 0,
        discrepancyCount: 0
      });
      return {
        needsAttentionIds: [],
        failedIds: [],
        unmatchedIds: [],
        invalidIds: [],
        discrepancies: [],
        state: nextState
      };
    }

    default:
      throw new Error(`Unknown message type: ${msg.type}`);
  }
}

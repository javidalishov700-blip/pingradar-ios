import "./style.css";
import { Capacitor } from "@capacitor/core";
import { AdMob } from "@capacitor-community/admob";
import {
  Bluetooth,
  Wifi,
  Magnet,
  Eye,
  Crown,
  Settings,
  Search,
  Star,
  Headphones,
  Watch,
  Tag,
  Smartphone,
  Tv,
  Speaker,
  Printer,
  Camera,
  Home,
  Laptop,
  Globe,
  Router,
  Volume2,
  VolumeX,
  Vibrate,
  Flashlight,
  Radar,
  RefreshCw,
  ShieldCheck,
  Pencil,
  ChevronRight,
  Activity,
  ExternalLink,
  AlertTriangle,
  CheckCircle2,
  RotateCcw,
  ShieldAlert,
  createElement,
} from "lucide";
import { t, setLang } from "./i18n";
import {
  sensors,
  isNative,
  rssiToProximity,
  estimateMeters,
  proximityZone,
  decodeBleServices,
  decodePort,
} from "./sensors";
import {
  createRadarScope,
  createProximityDial,
  createEmfWaveCanvas,
} from "./radar-canvas";
import { createAds } from "./ads";
import { createMembership } from "./store";
import { playSonarPing, playSpikeTick } from "./audio";

const $ = (sel, root = document) => root.querySelector(sel);
const iconEl = (def) => createElement(def);

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore
  }
}

// Persistent preferences, Watchlist, Known Wi-Fi & Quick Guide flag
let savedDevices = loadJSON("pr_saved_devices", {});
let knownWifiHosts = loadJSON("pr_known_wifi", {});
let guideDismissed = loadJSON("pr_guide_seen", false);
let soundEnabled = loadJSON("pr_sound", true);
let hapticsEnabled = loadJSON("pr_haptics", true);

// Free daily Pro sessions (2/day so first launch & Apple Review work smoothly)
function freeUsesLeftToday() {
  const day = new Date().toDateString();
  const data = loadJSON("pr_free_uses", { day, used: 0 });
  if (data.day !== day) return 2;
  return Math.max(0, 2 - (Number(data.used) || 0));
}

function consumeFreeUse() {
  const day = new Date().toDateString();
  const data = loadJSON("pr_free_uses", { day, used: 0 });
  const used = data.day === day ? (Number(data.used) || 0) + 1 : 1;
  saveJSON("pr_free_uses", { day, used });
}

function recordHelpfulSession() {
  const count = (Number(loadJSON("pr_sessions", 0)) || 0) + 1;
  saveJSON("pr_sessions", count);
  if (count === 3 && !loadJSON("pr_review_asked", false)) {
    saveJSON("pr_review_asked", true);
    void sensors.requestReview?.().catch(() => {});
  }
}

const state = {
  tab: "ble",
  bleState: "unknown",
  bleScanning: false,
  bleMap: new Map(),
  bleFilter: "all",
  bleQuery: "",
  showUnknownBle: false,
  wifiScanning: false,
  wifiScanDone: false,
  wifiOn: true,
  wifiLocalIp: "",
  wifiSubnet: "",
  wifiProgress: 0,
  wifiFilter: "all",
  wifiDevices: [],
  emfRunning: false,
  emfAvailable: true,
  emfCurrent: {
    total: 0,
    baseline: 46,
    anomaly: 0,
    level: 0,
    accuracy: "high",
    calibrating: false,
    movingFast: false,
  },
  emfBaseline: 46,
  emfAnomalyPeak: 0,
  emfLevelSamples: [],
  opticRunning: false,
  opticPreviewBackdrop: false,
  opticFilter: "red",
  opticZoom: 1,
  opticTorchMode: "off", // off | low | high | strobe
  opticGlints: [],
  opticError: "",
  opticDenied: false,
  privacyRequired: false,
  trackingId: null,
};

let stopRadarAnim = null;
let stopEmfAnim = null;
let stopTrackerAnim = null;
let trackerPulseTimer = null;
let opticStream = null;
let lastEmfTickAt = 0;

// Anti-jump BLE list state
let bleOrderIds = [];
let lastBleSortAt = 0;
let blePointerDown = false;
let bleLastFilterKey = "";

// Native iOS AdMob & StoreKit 2
const ads =
  Capacitor.getPlatform() === "ios"
    ? createAds(
        AdMob,
        () => !document.hidden && !$("dialog[open]") && !state.opticRunning,
        (required) => {
          state.privacyRequired = required;
          const btn = $("#ad-privacy-btn");
          if (btn) btn.hidden = !required;
        },
      )
    : null;

const membership = createMembership(ads, () => {
  updateTopBar();
  syncBanner();
  syncNativeOpticLayout();
});

function syncBanner() {
  if (!ads) return;
  const shouldShow =
    !document.hidden &&
    !$("dialog[open]") &&
    !state.opticRunning &&
    window.innerHeight >= 560 &&
    (state.tab === "ble" || state.tab === "wifi" || state.tab === "emf");
  ads.banner(shouldShow);
}

function getOpticVisibleRect() {
  const frame = $("#optic-frame");
  const stage = $("#stage");
  if (!frame || !stage) return null;
  const fr = frame.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  const top = Math.max(fr.top, sr.top);
  const bottom = Math.min(fr.bottom, sr.bottom);
  const left = Math.max(fr.left, sr.left);
  const right = Math.min(fr.right, sr.right);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { x: left, y: top, width, height };
}

function syncNativeOpticLayout() {
  if (!isNative || !state.opticRunning) return;
  const modalOpen = !!$("dialog[open]");
  const visible = !document.hidden && !modalOpen && state.tab === "optic";
  if (!visible) {
    void sensors.updateOpticLayout?.({ x: 0, y: 0, width: 0, height: 0, visible: false }).catch(() => {});
    return;
  }
  const rect = getOpticVisibleRect();
  if (!rect || rect.width < 12 || rect.height < 12) {
    void sensors.updateOpticLayout?.({ x: 0, y: 0, width: 0, height: 0, visible: false }).catch(() => {});
    return;
  }
  void sensors.updateOpticLayout?.({ ...rect, visible: true }).catch(() => {});
}

function ensureProFeature(contextTitle, onGranted) {
  if (membership.hasFullAccess()) {
    onGranted();
    return;
  }
  if (freeUsesLeftToday() > 0) {
    consumeFreeUse();
    onGranted();
    return;
  }
  membership.open({ contextTitle, onUnlocked: onGranted });
}

// Helpers
function inferBleCategory(d) {
  const lower = `${d.name || ""} ${d.brand || ""} ${d.modelHint || ""}`.toLowerCase();
  if (d.hint === "audio" || /airpods|buds|beats|headphone|wh-|wf-|bose|jbl|sony|earbud|speaker|sennheiser|jabra|soundcore|sonos|marshall|homepod|le audio/.test(lower)) {
    return "audio";
  }
  if (d.hint === "tracker" || /airtag|find my|tile|smarttag|chipolo|pebblebee|tracker/.test(lower)) {
    return "tracker";
  }
  if (d.hint === "watch" || /watch|band|garmin|fitbit|ring|oura|whoop|polar|suunto|amazfit|heart rate/.test(lower)) {
    return "watch";
  }
  if (d.hint === "camera" || /gopro|dji|insta360|canon|nikon|fujifilm|camera|cam\b/.test(lower)) {
    return "camera";
  }
  if (d.hint === "media" || /apple tv|airplay|smart tv|webos|bravia|roku|chromecast|cast|xbox|nintendo|steam deck|echo|fire tv/.test(lower)) {
    return "media";
  }
  if (d.hint === "computer" || /windows|macbook|imac|linux|surface|laptop|keyboard|mouse|logitech|razer|corsair|dell|intel pc|wacom/.test(lower)) {
    return "computer";
  }
  if (d.hint === "smart" || /hue|tuya|matter|homekit|switchbot|shelly|aqara|govee|nanoleaf|dyson|tapo|nuki|bthome|espressif|nordic|oral-b|scale|sensor|beacon/.test(lower)) {
    return "smart";
  }
  return "device";
}

function bleIcon(cat) {
  switch (cat) {
    case "audio": return Headphones;
    case "watch": return Watch;
    case "tracker": return Tag;
    case "camera": return Camera;
    case "media": return Tv;
    case "computer": return Laptop;
    case "smart": return Home;
    default: return Smartphone;
  }
}

function wifiIcon(cat) {
  switch (cat) {
    case "self": return Smartphone;
    case "router": return Router;
    case "camera": return Camera;
    case "media": return Tv;
    case "speaker": return Speaker;
    case "printer": return Printer;
    case "smart": return Home;
    case "computer": return Laptop;
    case "apple": return Smartphone;
    default: return Globe;
  }
}

function categoryLabel(cat) {
  const map = {
    self: "catSelf",
    router: "catRouter",
    camera: "catCamera",
    media: "catMedia",
    speaker: "catSpeaker",
    printer: "catPrinter",
    smart: "catSmart",
    computer: "catComputer",
    apple: "catApple",
    web: "catWeb",
    audio: "catAudio",
    watch: "catWatch",
    tracker: "catTracker",
    device: "catDevice",
  };
  return t(map[cat] || "catDevice");
}

function shortDeviceCode(id) {
  const clean = String(id || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return clean.slice(-4) || "0000";
}

function displayBleName(d) {
  if (savedDevices[d.id]?.label) return savedDevices[d.id].label;
  if (d.name) return d.name;
  if (d.modelHint) return d.modelHint;
  const svcs = decodeBleServices(d.services);
  if (svcs.length) return d.brand ? `${d.brand} · ${svcs[0]}` : svcs[0];
  if (d.brand) return `${d.brand} ${categoryLabel(inferBleCategory(d))}`;
  const base = d.connectable ? t("unknownAccessory") : t("passiveSignal");
  return `${base} #${shortDeviceCode(d.id)}`;
}

function isNamedBleDevice(d) {
  if (savedDevices[d.id]?.label || d.name || d.modelHint || d.brand) return true;
  return decodeBleServices(d.services).length > 0;
}

function formatAge(seenAt) {
  if (!seenAt) return t("outOfRange");
  const sec = Math.floor((Date.now() - seenAt) / 1000);
  if (sec <= 4) return t("lastSeenNow");
  if (sec < 60) return t("lastSeenSec", { n: sec });
  return t("lastSeenMin", { n: Math.floor(sec / 60) });
}

function computeProximityTrend(history = []) {
  if (history.length < 6) return { key: "trendSteady", cls: "steady" };
  const recent = history.slice(-3);
  const earlier = history.slice(-7, -3);
  const avgA = recent.reduce((s, v) => s + v, 0) / recent.length;
  const avgB = earlier.reduce((s, v) => s + v, 0) / earlier.length;
  const diff = avgA - avgB;
  if (diff >= 3.5) return { key: "trendCloser", cls: "closer" };
  if (diff <= -3.5) return { key: "trendFarther", cls: "farther" };
  return { key: "trendSteady", cls: "steady" };
}

function getFilteredBleDevices(forceSort = false) {
  const now = Date.now();
  const q = state.bleQuery.trim().toLowerCase();
  const byId = new Map();

  for (const d of state.bleMap.values()) {
    const isSaved = !!savedDevices[d.id];
    if (now - d.seenAt > 45_000 && !isSaved) continue;
    const cat = inferBleCategory(d);
    if (state.bleFilter === "saved" && !isSaved) continue;
    if (state.bleFilter === "named" && !isNamedBleDevice(d)) continue;
    if (state.bleFilter === "audio" && cat !== "audio") continue;
    if (state.bleFilter === "apple" && d.brand !== "Apple") continue;
    if (state.bleFilter === "trackers" && cat !== "tracker") continue;
    if (q) {
      const svcs = decodeBleServices(d.services).join(" ");
      const hay = `${displayBleName(d)} ${d.brand || ""} ${d.modelHint || ""} ${d.companyHex || ""} ${svcs}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    byId.set(d.id, { ...d, stale: now - d.seenAt > 20_000 });
  }

  // Include saved devices that are currently out of range when viewing My Devices
  if (state.bleFilter === "saved") {
    for (const [id, meta] of Object.entries(savedDevices)) {
      if (byId.has(id)) continue;
      if (q && !`${meta.label} ${meta.brand || ""}`.toLowerCase().includes(q)) continue;
      byId.set(id, {
        id,
        name: meta.label,
        brand: meta.brand || "",
        hint: meta.hint || "",
        companyHex: meta.companyHex || "",
        connectable: false,
        connected: false,
        packets: 0,
        rssi: -99,
        smoothRssi: -99,
        proximity: 0,
        peakRssi: meta.lastRssi || -99,
        seenAt: meta.lastSeenAt || 0,
        history: [],
        services: [],
        stale: true,
      });
    }
  }

  const filterKey = `${state.bleFilter}|${q}`;
  const shouldResort =
    forceSort ||
    filterKey !== bleLastFilterKey ||
    (!blePointerDown && now - lastBleSortAt >= 1200) ||
    bleOrderIds.length === 0;

  if (shouldResort) {
    const sorted = Array.from(byId.values()).sort((a, b) => {
      if (a.stale !== b.stale) return a.stale ? 1 : -1;
      const aPrimary = isNamedBleDevice(a) || a.proximity >= 72;
      const bPrimary = isNamedBleDevice(b) || b.proximity >= 72;
      if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
      return b.proximity - a.proximity || displayBleName(a).localeCompare(displayBleName(b));
    });
    bleOrderIds = sorted.map((d) => d.id);
    lastBleSortAt = now;
    bleLastFilterKey = filterKey;
    return sorted;
  }

  // Keep existing visual order stable while pointer is down or between 1.2s sort ticks
  const out = [];
  const placed = new Set();
  for (const id of bleOrderIds) {
    const item = byId.get(id);
    if (item) {
      out.push(item);
      placed.add(id);
    }
  }
  for (const item of byId.values()) {
    if (!placed.has(item.id)) {
      out.push(item);
      bleOrderIds.push(item.id);
    }
  }
  return out;
}

function signalBarsHtml(pct, tone) {
  const lit = pct >= 78 ? 4 : pct >= 55 ? 3 : pct >= 30 ? 2 : pct > 0 ? 1 : 0;
  const cls = tone === "hot" ? "" : tone === "warm" ? "warm" : "cold";
  return `<span class="sig-bars ${cls}">${[1, 2, 3, 4]
    .map((n) => `<span class="${n <= lit ? "lit" : ""}"></span>`)
    .join("")}</span>`;
}

// ---------------------------------------------------------
// App Shell & Top Bar
// ---------------------------------------------------------
function mountShell() {
  const root = $("#app");
  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <img class="brand-mark" src="./icon-512.png" alt="PingRadar" />
        <h1>${t("appTitle")}</h1>
        ${!isNative ? `<span class="preview-tag">${t("previewBadge")}</span>` : ""}
      </div>
      <div class="top-actions">
        <button class="top-pill" id="top-audit-btn"></button>
        <button class="top-pill" id="top-pro-btn"></button>
        <button class="icon-btn" id="top-settings-btn" aria-label="${t("settingsTitle")}"></button>
      </div>
    </header>
    <main class="stage" id="stage"></main>
    <nav class="bottom-nav" aria-label="Primary">
      <button class="tab-btn" data-tab="ble"></button>
      <button class="tab-btn" data-tab="wifi"></button>
      <button class="tab-btn" data-tab="emf"></button>
      <button class="tab-btn" data-tab="optic"></button>
    </nav>
  `;

  const auditBtn = $("#top-audit-btn");
  auditBtn.append(iconEl(ShieldCheck), Object.assign(document.createElement("span"), { textContent: t("roomAuditBtn") }));
  auditBtn.onclick = () => ensureProFeature(t("auditTitle"), openRoomAudit);

  $("#top-settings-btn").append(iconEl(Settings));
  $("#top-settings-btn").onclick = openSettings;
  $("#top-pro-btn").onclick = () => membership.open();

  $("#stage").addEventListener("scroll", () => {
    if (isNative && state.opticRunning) requestAnimationFrame(syncNativeOpticLayout);
  }, { passive: true });

  const tabDefs = [
    ["ble", Bluetooth, "tabBluetooth"],
    ["wifi", Wifi, "tabWifi"],
    ["emf", Magnet, "tabEmf"],
    ["optic", Eye, "tabOptic"],
  ];
  for (const [id, ic, key] of tabDefs) {
    const btn = $(`.tab-btn[data-tab="${id}"]`);
    btn.append(iconEl(ic), Object.assign(document.createElement("span"), { textContent: t(key) }));
    btn.onclick = () => switchTab(id);
  }

  updateTopBar();
  renderTab();
}

function updateTopBar() {
  const chip = $("#top-pro-btn");
  if (!chip) return;
  chip.innerHTML = "";
  chip.append(iconEl(Crown));
  const label = document.createElement("span");
  chip.className = "top-pill";
  if (membership.isPro()) {
    chip.classList.add("active");
    label.textContent = t("proActive");
  } else if (ads?.hasPass()) {
    chip.classList.add("pass");
    const mins = Math.max(1, Math.ceil((ads.passUntil() - Date.now()) / 60_000));
    label.textContent = t("passChip", { n: mins });
  } else {
    label.textContent = t("proChip");
  }
  chip.append(label);
}

function cleanupTabResources(nextTab) {
  if (stopRadarAnim) {
    stopRadarAnim();
    stopRadarAnim = null;
  }
  if (stopEmfAnim) {
    stopEmfAnim();
    stopEmfAnim = null;
  }
  if (nextTab !== "optic" && state.opticRunning) stopOpticCamera();
  if (nextTab !== "emf" && state.emfRunning) void stopEmfSensor();
  if (nextTab !== "wifi" && state.wifiScanning) void stopWifiScan();
}

function switchTab(nextTab) {
  if (state.tab === nextTab) return;
  cleanupTabResources(nextTab);
  state.tab = nextTab;
  renderTab();
  syncBanner();
}

function renderTab() {
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.classList.toggle("active", btn.dataset.tab === state.tab);
  }
  if (state.tab === "ble") renderBleTab();
  else if (state.tab === "wifi") renderWifiTab();
  else if (state.tab === "emf") renderEmfTab();
  else renderOpticTab();
}

// ---------------------------------------------------------
// TAB 1: BLUETOOTH RADAR (Quick Guide + Tracker Alert + Clear Rows)
// ---------------------------------------------------------
function countNearbyTrackers() {
  const now = Date.now();
  let count = 0;
  for (const d of state.bleMap.values()) {
    if (now - d.seenAt > 20_000) continue;
    if (inferBleCategory(d) === "tracker") count++;
  }
  return count;
}

function dismissQuickGuide() {
  guideDismissed = true;
  saveJSON("pr_guide_seen", true);
  const card = $("#quick-guide-card");
  if (card) card.remove();
}

function renderBleTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    ${
      !guideDismissed
        ? `
      <section class="guide-card" id="quick-guide-card">
        <div class="guide-head">
          <strong>${t("guideTitle")}</strong>
          <button class="icon-btn" id="guide-close-x" aria-label="${t("close")}">✕</button>
        </div>
        <div class="guide-grid">
          <div class="guide-item" data-gi="ble"><span>${t("guideBle")}</span></div>
          <div class="guide-item" data-gi="wifi"><span>${t("guideWifi")}</span></div>
          <div class="guide-item" data-gi="emf"><span>${t("guideEmf")}</span></div>
          <div class="guide-item" data-gi="optic"><span>${t("guideOptic")}</span></div>
        </div>
        <div class="guide-actions">
          <button class="btn btn-emerald btn-sm" id="guide-start-audit"></button>
          <button class="btn btn-secondary btn-sm" id="guide-dismiss-btn">${t("guideDismiss")}</button>
        </div>
      </section>
    `
        : ""
    }

    <section class="instrument-panel">
      <div class="radar-stage">
        <canvas class="radar-canvas" id="ble-radar-canvas" aria-hidden="true"></canvas>
        <div class="radar-meta">
          <div class="status-row">
            <span class="live-dot ${state.bleScanning ? "on" : ""}" id="ble-live-dot"></span>
            <span id="ble-status-text">${state.bleScanning ? t("scanActive") : t("scanPaused")}</span>
          </div>
          <div class="count-big" id="ble-count-text">${t("devicesFound", { n: getFilteredBleDevices(true).length })}</div>
          <button class="btn ${state.bleScanning ? "btn-secondary" : "btn-emerald"}" id="ble-toggle-btn"></button>
        </div>
      </div>
    </section>

    <button class="alert-strip warn" id="ble-tracker-alert" hidden></button>

    <div class="controls-bar">
      <div class="search-wrap" id="ble-search-wrap">
        <input class="search-input" id="ble-search" type="search" value="${escapeHtml(state.bleQuery)}" placeholder="${t("searchPlaceholder")}" />
      </div>
      <div class="filter-pills" id="ble-filters">
        ${[
          ["all", "filterAll"],
          ["named", "filterNamed"],
          ["saved", "savedOnly"],
          ["audio", "filterAudio"],
          ["apple", "filterApple"],
          ["trackers", "filterTrackers"],
        ]
          .map(
            ([k, key]) =>
              `<button class="pill ${state.bleFilter === k ? "active" : ""}" data-filter="${k}">${t(key)}</button>`,
          )
          .join("")}
      </div>
    </div>

    <p class="list-hint" id="ble-tap-hint" hidden>${t("tapToLocate")}</p>
    <div class="device-list" id="ble-list"></div>
  `;

  if (!guideDismissed) {
    const iconMap = { ble: Bluetooth, wifi: Wifi, emf: Magnet, optic: Eye };
    for (const [k, ic] of Object.entries(iconMap)) {
      const cell = $(`.guide-item[data-gi="${k}"]`);
      if (cell) cell.prepend(iconEl(ic));
    }
    const startBtn = $("#guide-start-audit");
    startBtn.append(iconEl(ShieldCheck), document.createTextNode(t("guideStartCheck")));
    startBtn.onclick = () => {
      dismissQuickGuide();
      ensureProFeature(t("auditTitle"), openRoomAudit);
    };
    $("#guide-dismiss-btn").onclick = dismissQuickGuide;
    $("#guide-close-x").onclick = dismissQuickGuide;
  }

  $("#ble-tracker-alert").onclick = () => {
    state.bleFilter = "trackers";
    for (const p of document.querySelectorAll("#ble-filters .pill")) {
      p.classList.toggle("active", p.dataset.filter === "trackers");
    }
    updateBleListDom(true);
  };

  $("#ble-search-wrap").prepend(iconEl(Search));
  const toggleBtn = $("#ble-toggle-btn");
  toggleBtn.append(iconEl(Radar), document.createTextNode(state.bleScanning ? t("scanStop") : t("scanStart")));
  toggleBtn.onclick = () => {
    if (state.bleScanning) void stopBleScan();
    else void startBleScan();
  };

  $("#ble-search").oninput = (e) => {
    state.bleQuery = e.target.value;
    updateBleListDom(true);
  };

  $("#ble-filters").onclick = (e) => {
    const pill = e.target.closest(".pill");
    if (!pill) return;
    state.bleFilter = pill.dataset.filter;
    for (const p of document.querySelectorAll("#ble-filters .pill")) {
      p.classList.toggle("active", p.dataset.filter === state.bleFilter);
    }
    updateBleListDom(true);
  };

  const listEl = $("#ble-list");
  listEl.addEventListener("pointerdown", () => { blePointerDown = true; });
  listEl.addEventListener("pointerup", () => { blePointerDown = false; });
  listEl.addEventListener("pointercancel", () => { blePointerDown = false; });

  stopRadarAnim = createRadarScope($("#ble-radar-canvas"), () => ({
    scanning: state.bleScanning,
    devices: getFilteredBleDevices(false).filter((d) => !d.stale),
    savedIds: new Set(Object.keys(savedDevices)),
  }));

  updateBleListDom(true);
}

function buildBleRow(d) {
  const row = document.createElement("div");
  row.className = "device-row";
  row.dataset.id = d.id;

  const icBox = document.createElement("div");
  icBox.className = "dev-icon";

  const info = document.createElement("div");
  info.className = "dev-info";
  info.innerHTML = `<div class="dev-name"></div><div class="dev-sub"></div>`;

  const right = document.createElement("div");
  right.className = "dev-right";

  const barsWrap = document.createElement("div");
  barsWrap.className = "bars-wrap";

  const rssiCol = document.createElement("div");
  rssiCol.className = "rssi-col";

  const starBtn = document.createElement("button");
  starBtn.className = "star-btn";
  starBtn.setAttribute("aria-label", t("saveDevice"));
  starBtn.append(iconEl(Star));
  starBtn.onclick = (ev) => {
    ev.stopPropagation();
    const cur = state.bleMap.get(d.id) || d;
    toggleSavedDevice(cur);
  };

  const chev = iconEl(ChevronRight);
  chev.classList.add("row-chevron");

  right.append(barsWrap, rssiCol, starBtn, chev);
  row.append(icBox, info, right);
  row.onclick = () => {
    ensureProFeature(t("trackerTitle"), () => openProximityTracker(d.id));
  };
  patchBleRow(row, d);
  return row;
}

function patchBleRow(row, d) {
  const cat = inferBleCategory(d);
  const zone = proximityZone(d.proximity);
  const isSaved = !!savedDevices[d.id];
  const distStr = d.stale ? t("outOfRange") : estimateMeters(d.smoothRssi, d.txPower);
  const zoneStr = d.stale ? t("outOfRange") : t(zone.key);

  row.className = `device-row ${d.stale ? "stale" : ""}`;

  const icBox = row.querySelector(".dev-icon");
  const iconSig = `${cat}|${isSaved ? 1 : 0}`;
  if (icBox.dataset.sig !== iconSig) {
    icBox.dataset.sig = iconSig;
    icBox.className = `dev-icon ${isSaved ? "saved" : cat === "tracker" ? "warn" : ""}`;
    icBox.innerHTML = "";
    icBox.append(iconEl(bleIcon(cat)));
  }

  const nameEl = row.querySelector(".dev-name");
  if (d.connected && !d.stale) {
    nameEl.innerHTML = `<span class="dev-name-txt">${escapeHtml(displayBleName(d))}</span><span class="tag known">${escapeHtml(t("connectedTag"))}</span>`;
  } else {
    nameEl.textContent = displayBleName(d);
  }
  row.querySelector(".dev-sub").innerHTML = `
    <span class="tag ${cat === "tracker" ? "camera" : ""}">${escapeHtml(d.brand || categoryLabel(cat))}</span>
    <span>${escapeHtml(zoneStr)}</span>
  `;

  row.querySelector(".bars-wrap").innerHTML = signalBarsHtml(d.stale ? 0 : d.proximity, zone.tone);

  const pctCls = zone.tone === "hot" ? "" : zone.tone === "warm" ? "warm" : "cold";
  row.querySelector(".rssi-col").innerHTML = d.stale
    ? `<div class="rssi-dbm">—</div>`
    : `<div class="rssi-pct ${pctCls}">${d.proximity}%</div><div class="rssi-dbm">${escapeHtml(distStr)}</div>`;

  const starBtn = row.querySelector(".star-btn");
  starBtn.className = `star-btn ${isSaved ? "on" : ""}`;
}

function updateBleListDom(forceSort = false) {
  if (state.tab !== "ble") return;
  const listEl = $("#ble-list");
  if (!listEl) return;

  const dot = $("#ble-live-dot");
  const st = $("#ble-status-text");
  const cnt = $("#ble-count-text");
  const btn = $("#ble-toggle-btn");
  const trackerAlert = $("#ble-tracker-alert");
  const tapHint = $("#ble-tap-hint");

  if (dot) dot.className = `live-dot ${state.bleScanning ? "on" : ""}`;
  if (st) st.textContent = state.bleScanning ? t("scanActive") : t("scanPaused");
  if (btn) {
    btn.className = `btn ${state.bleScanning ? "btn-secondary" : "btn-emerald"}`;
    btn.innerHTML = "";
    btn.append(iconEl(Radar), document.createTextNode(state.bleScanning ? t("scanStop") : t("scanStart")));
  }

  const nearbyTrackers = countNearbyTrackers();
  if (trackerAlert) {
    if (nearbyTrackers > 0 && state.bleFilter !== "trackers") {
      trackerAlert.hidden = false;
      trackerAlert.innerHTML = "";
      const left = document.createElement("span");
      left.className = "alert-strip-left";
      left.append(iconEl(AlertTriangle), Object.assign(document.createElement("span"), { textContent: t("trackerAlert", { n: nearbyTrackers }) }));
      trackerAlert.append(left, iconEl(ChevronRight));
    } else {
      trackerAlert.hidden = true;
    }
  }

  if (state.bleState === "poweredOff") {
    if (tapHint) tapHint.hidden = true;
    listEl.innerHTML = `<div class="empty-box"><h3>${t("bleOffTitle")}</h3><p>${t("bleOffBody")}</p><button class="btn btn-secondary btn-sm" id="ble-open-set">${t("openSettings")}</button></div>`;
    $("#ble-open-set").onclick = () => void sensors.openSettings();
    return;
  }
  if (state.bleState === "unauthorized") {
    if (tapHint) tapHint.hidden = true;
    listEl.innerHTML = `<div class="empty-box"><h3>${t("bleDeniedTitle")}</h3><p>${t("bleDeniedBody")}</p><button class="btn btn-emerald btn-sm" id="ble-open-set">${t("openSettings")}</button></div>`;
    $("#ble-open-set").onclick = () => void sensors.openSettings();
    return;
  }

  const devices = getFilteredBleDevices(forceSort);
  if (cnt) cnt.textContent = t("devicesFound", { n: devices.filter((d) => !d.stale).length });
  if (tapHint) tapHint.hidden = devices.length === 0;

  if (!devices.length) {
    listEl.innerHTML = `<div class="empty-box"><p>${t("emptyBle")}</p></div>`;
    return;
  }

  // Clear empty-box if previously empty
  if (listEl.querySelector(".empty-box")) {
    listEl.innerHTML = "";
  }

  // In default All view (no search), fold distant unidentified signals so real devices stay front and center
  let primary = devices;
  let folded = [];
  if (state.bleFilter === "all" && !state.bleQuery.trim()) {
    const p = [];
    const f = [];
    for (const d of devices) {
      if (isNamedBleDevice(d) || d.proximity >= 72 || !!savedDevices[d.id]) p.push(d);
      else f.push(d);
    }
    if (p.length > 0 && f.length > 0) {
      primary = p;
      folded = f;
    }
  }

  const visibleDevices = state.showUnknownBle ? [...primary, ...folded] : primary;

  const existingRows = new Map();
  let toggleEl = null;
  for (const child of Array.from(listEl.children)) {
    if (child.id === "ble-unknown-toggle") toggleEl = child;
    else if (child.dataset?.id) existingRows.set(child.dataset.id, child);
  }

  const keepIds = new Set(visibleDevices.map((d) => d.id));
  for (const [id, el] of existingRows) {
    if (!keepIds.has(id)) el.remove();
  }

  const desiredNodes = [];
  for (const d of primary) {
    let row = existingRows.get(d.id);
    if (!row) row = buildBleRow(d);
    else patchBleRow(row, d);
    desiredNodes.push(row);
  }

  if (folded.length > 0) {
    if (!toggleEl) {
      toggleEl = document.createElement("button");
      toggleEl.id = "ble-unknown-toggle";
      toggleEl.className = "unknown-group-toggle";
      toggleEl.type = "button";
      toggleEl.onclick = () => {
        state.showUnknownBle = !state.showUnknownBle;
        updateBleListDom(false);
      };
    }
    const label = state.showUnknownBle
      ? t("unknownGroupHide", { n: folded.length })
      : t("unknownGroupShow", { n: folded.length });
    if (toggleEl.dataset.lbl !== label) {
      toggleEl.dataset.lbl = label;
      toggleEl.textContent = label;
    }
    desiredNodes.push(toggleEl);

    if (state.showUnknownBle) {
      for (const d of folded) {
        let row = existingRows.get(d.id);
        if (!row) row = buildBleRow(d);
        else patchBleRow(row, d);
        desiredNodes.push(row);
      }
    }
  } else if (toggleEl) {
    toggleEl.remove();
  }

  desiredNodes.forEach((node, idx) => {
    const atPos = listEl.children[idx];
    if (atPos !== node) {
      listEl.insertBefore(node, atPos || null);
    }
  });
}

function toggleSavedDevice(d) {
  if (savedDevices[d.id]) {
    delete savedDevices[d.id];
  } else {
    savedDevices[d.id] = {
      id: d.id,
      label: displayBleName(d),
      brand: d.brand || "",
      hint: d.hint || "",
      companyHex: d.companyHex || "",
      lastSeenAt: d.seenAt || Date.now(),
      lastRssi: Math.round(d.smoothRssi || d.rssi || -99),
    };
  }
  saveJSON("pr_saved_devices", savedDevices);
  updateBleListDom(true);
}

async function startBleScan() {
  try {
    const res = await sensors.startBluetoothScan();
    state.bleState = res?.state || "poweredOn";
    state.bleScanning = res?.scanning ?? true;
  } catch {
    state.bleScanning = false;
  }
  updateBleListDom(true);
}

async function stopBleScan() {
  try {
    await sensors.stopBluetoothScan();
  } catch {
    // ignore
  }
  state.bleScanning = false;
  updateBleListDom(false);
}

// ---------------------------------------------------------
// DEVICE FINDER SHEET (Hot/Cold Radar + Trend + Collapsible Details)
// ---------------------------------------------------------
function openProximityTracker(deviceId) {
  if (!state.bleScanning) void startBleScan();
  state.trackingId = deviceId;

  const dev = state.bleMap.get(deviceId) || {
    id: deviceId,
    name: savedDevices[deviceId]?.label || "",
    companyHex: savedDevices[deviceId]?.companyHex || "",
    connectable: false,
    packets: 0,
    services: [],
  };
  const canIdentify = !!dev.connectable && !dev.name && !savedDevices[deviceId]?.label;
  const decodedServices = decodeBleServices(dev.services);

  const box = document.createElement("dialog");
  box.className = "sheet tracker-sheet";
  box.innerHTML = `
    <div class="sheet-grabber" aria-hidden="true"></div>
    <div class="sheet-head">
      <h2 id="trk-title">${escapeHtml(displayBleName(dev))}</h2>
      <div class="sheet-head-actions">
        <button class="icon-btn" id="trk-rename-toggle" aria-label="${t("renameDevice")}"></button>
        <button class="icon-btn" id="trk-close" aria-label="${t("close")}">✕</button>
      </div>
    </div>
    <div class="rename-bar" id="trk-rename-bar" hidden>
      <input type="text" id="trk-rename-input" maxlength="32" placeholder="${t("renamePlaceholder")}" />
      <button class="btn btn-emerald btn-sm" id="trk-rename-save">${t("renameSave")}</button>
    </div>
    <canvas class="tracker-dial" id="trk-dial"></canvas>
    <div class="tracker-zone">
      <strong id="trk-zone-label">—</strong>
      <div class="tracker-meta-line">
        <span id="trk-dist-label">—</span>
        <span class="trend-pill" id="trk-trend">${t("trendSteady")}</span>
      </div>
    </div>
    <div class="tracker-stats">
      <div class="stat-tile"><small>${t("estDistance")}</small><strong id="trk-meters">—</strong></div>
      <div class="stat-tile"><small>${t("signalDbm")}</small><strong id="trk-rssi">—</strong></div>
      <div class="stat-tile"><small>${t("peakSignal")}</small><strong id="trk-peak">—</strong></div>
    </div>
    ${canIdentify ? `<button class="btn btn-secondary btn-full identify-btn" id="trk-identify" type="button"></button>` : ""}
    <details class="tech-accordion">
      <summary>${t("techDetails")}</summary>
      <div class="tech-accordion-body">
        <div class="rf-meta-row" style="margin-bottom:${decodedServices.length ? "8px" : "0"}">
          <div class="rf-cell"><small>${t("companyIdLabel")}</small><strong id="trk-vendor">${escapeHtml(dev.companyHex || "—")}</strong></div>
          <div class="rf-cell"><small>${t("connectableLabel")}</small><strong id="trk-mode">${dev.connectable ? t("connectableYes") : t("connectableNo")}</strong></div>
          <div class="rf-cell"><small>${t("packetsLabel")}</small><strong id="trk-pkts">${dev.packets || 0}</strong></div>
        </div>
        <div class="service-chips" id="trk-services" style="margin-bottom:0" ${decodedServices.length ? "" : "hidden"}>
          ${decodedServices.map((s) => `<span class="tag">${escapeHtml(s)}</span>`).join("")}
        </div>
      </div>
    </details>
    <p class="sheet-sub" style="text-align:center">${t("trackerHint")}</p>
    <div class="action-row">
      <button class="btn btn-secondary ${soundEnabled ? "active" : ""}" id="trk-sound"></button>
      <button class="btn btn-secondary ${hapticsEnabled ? "active" : ""}" id="trk-haptic"></button>
    </div>
  `;

  const idBtn = box.querySelector("#trk-identify");
  if (idBtn) {
    idBtn.append(iconEl(Search), document.createTextNode(t("identifyBtn")));
    idBtn.onclick = async () => {
      if (idBtn.disabled) return;
      idBtn.disabled = true;
      idBtn.textContent = t("identifyingBtn");
      try {
        const res = await sensors.identifyBleDevice?.({ id: deviceId });
        const cur = state.bleMap.get(deviceId) || dev;
        const foundName = res?.name || res?.model || res?.manufacturer || "";
        if (res?.found && foundName) {
          box.querySelector("#trk-title").textContent = displayBleName({
            ...cur,
            name: res.name || cur.name || foundName,
            brand: res.manufacturer || cur.brand || "",
            modelHint: res.model || cur.modelHint || "",
          });
          idBtn.textContent = t("identifyFound", { name: foundName });
          idBtn.classList.add("found");
          updateBleListDom(true);
        } else {
          idBtn.textContent = t("identifyNotShared");
        }
      } catch {
        idBtn.textContent = t("identifyNotShared");
      }
    };
  }

  box.querySelector("#trk-rename-toggle").append(iconEl(Pencil));
  const renameBar = box.querySelector("#trk-rename-bar");
  const renameInput = box.querySelector("#trk-rename-input");
  box.querySelector("#trk-rename-toggle").onclick = () => {
    renameBar.hidden = !renameBar.hidden;
    if (!renameBar.hidden) {
      const cur = state.bleMap.get(deviceId) || dev;
      renameInput.value = displayBleName(cur);
      renameInput.focus();
    }
  };
  box.querySelector("#trk-rename-save").onclick = () => {
    const label = renameInput.value.trim();
    if (!label) return;
    const cur = state.bleMap.get(deviceId) || dev;
    savedDevices[deviceId] = {
      id: deviceId,
      label,
      brand: cur.brand || "",
      hint: cur.hint || "",
      companyHex: cur.companyHex || "",
      lastSeenAt: cur.seenAt || Date.now(),
      lastRssi: Math.round(cur.smoothRssi || cur.rssi || -99),
    };
    saveJSON("pr_saved_devices", savedDevices);
    box.querySelector("#trk-title").textContent = label;
    renameBar.hidden = true;
    updateBleListDom(true);
  };

  function syncTrackerControls() {
    const sBtn = box.querySelector("#trk-sound");
    const hBtn = box.querySelector("#trk-haptic");
    sBtn.className = `btn btn-secondary ${soundEnabled ? "active" : ""}`;
    sBtn.innerHTML = "";
    sBtn.append(iconEl(soundEnabled ? Volume2 : VolumeX), document.createTextNode(soundEnabled ? t("soundOn") : t("soundOff")));

    hBtn.className = `btn btn-secondary ${hapticsEnabled ? "active" : ""}`;
    hBtn.innerHTML = "";
    hBtn.append(iconEl(Vibrate), document.createTextNode(hapticsEnabled ? t("hapticsOn") : t("hapticsOff")));
  }

  function updateTrackerReadout() {
    const cur = state.bleMap.get(deviceId);
    const isStale = !cur || Date.now() - cur.seenAt > 20_000;
    const trendEl = box.querySelector("#trk-trend");

    if (isStale) {
      box.querySelector("#trk-zone-label").textContent = t("waitingSignal");
      box.querySelector("#trk-dist-label").textContent = t("outOfRange");
      trendEl.textContent = t("trendSteady");
      trendEl.className = "trend-pill";
      box.querySelector("#trk-rssi").textContent = "—";
      box.querySelector("#trk-peak").textContent = cur ? `${Math.round(cur.peakRssi)} dBm` : "—";
      box.querySelector("#trk-meters").textContent = "—";
      return;
    }

    const z = proximityZone(cur.proximity);
    const meters = estimateMeters(cur.smoothRssi, cur.txPower);
    const tr = computeProximityTrend(cur.history);
    box.querySelector("#trk-zone-label").textContent = t(z.key);
    box.querySelector("#trk-dist-label").textContent = meters;
    trendEl.textContent = t(tr.key);
    trendEl.className = `trend-pill ${tr.cls}`;
    box.querySelector("#trk-rssi").textContent = `${Math.round(cur.smoothRssi)} dBm`;
    box.querySelector("#trk-peak").textContent = `${Math.round(cur.peakRssi)} dBm`;
    box.querySelector("#trk-meters").textContent = meters;
    box.querySelector("#trk-vendor").textContent = cur.companyHex || "—";
    box.querySelector("#trk-mode").textContent = cur.connectable ? t("connectableYes") : t("connectableNo");
    box.querySelector("#trk-pkts").textContent = String(cur.packets || 1);

    const svcs = decodeBleServices(cur.services);
    const svcWrap = box.querySelector("#trk-services");
    if (svcs.length && svcWrap.hidden) {
      svcWrap.hidden = false;
      svcWrap.innerHTML = svcs.map((s) => `<span class="tag">${escapeHtml(s)}</span>`).join("");
    }
  }

  function schedulePulse() {
    clearTimeout(trackerPulseTimer);
    if (!box.open) return;
    const cur = state.bleMap.get(deviceId);
    const live = cur && Date.now() - cur.seenAt <= 20_000;
    const pct = live ? cur.proximity : 0;
    if (live) {
      const p01 = pct / 100;
      if (soundEnabled) playSonarPing(p01);
      if (hapticsEnabled) {
        const style = pct >= 78 ? "heavy" : pct >= 48 ? "medium" : "light";
        void sensors.pulseHaptic({ style }).catch(() => {});
      }
      const interval = Math.round(1120 - p01 * 900);
      trackerPulseTimer = setTimeout(schedulePulse, Math.max(200, interval));
    } else {
      trackerPulseTimer = setTimeout(schedulePulse, 900);
    }
  }

  box.querySelector("#trk-sound").onclick = () => {
    soundEnabled = !soundEnabled;
    saveJSON("pr_sound", soundEnabled);
    syncTrackerControls();
  };
  box.querySelector("#trk-haptic").onclick = () => {
    hapticsEnabled = !hapticsEnabled;
    saveJSON("pr_haptics", hapticsEnabled);
    syncTrackerControls();
  };
  box.querySelector("#trk-close").onclick = () => box.close();

  box.onclose = () => {
    clearTimeout(trackerPulseTimer);
    if (stopTrackerAnim) {
      stopTrackerAnim();
      stopTrackerAnim = null;
    }
    state.trackingId = null;
    box.remove();
    syncBanner();
    syncNativeOpticLayout();
    recordHelpfulSession();
    void ads?.showInterstitialIfReady();
  };

  document.body.append(box);
  syncTrackerControls();
  updateTrackerReadout();
  box.showModal();
  syncBanner();
  syncNativeOpticLayout();

  stopTrackerAnim = createProximityDial(box.querySelector("#trk-dial"), () => {
    const cur = state.bleMap.get(deviceId);
    const live = cur && Date.now() - cur.seenAt <= 20_000;
    updateTrackerReadout();
    return {
      pct: live ? cur.proximity : 0,
      history: cur ? cur.history : [],
    };
  });
  schedulePulse();
}

// ---------------------------------------------------------
// TAB 2: WI-FI DEVICES (Clear Verdict + Known/New Tagging + Device Info)
// ---------------------------------------------------------
function wifiHostKey(d) {
  return d.ip || d.hostname || d.id || d.name;
}

function isKnownWifiHost(d) {
  if (d.category === "self" || d.category === "router") return true;
  return !!knownWifiHosts[wifiHostKey(d)];
}

function toggleKnownWifiHost(d) {
  const key = wifiHostKey(d);
  if (!key) return;
  if (knownWifiHosts[key]) delete knownWifiHosts[key];
  else knownWifiHosts[key] = { name: d.name || key, savedAt: Date.now() };
  saveJSON("pr_known_wifi", knownWifiHosts);
  updateWifiDom();
}

function renderWifiTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="tab-head-row">
      <h2>${t("wifiTitle")}</h2>
      <span class="mono-chip" id="wifi-local-ip" ${state.wifiLocalIp ? "" : "hidden"}>${
        state.wifiLocalIp ? t("wifiLocalIp", { ip: state.wifiLocalIp }) : ""
      }</span>
    </div>
    <section class="instrument-panel">
      <div class="net-meta-bar">
        <div class="status-row">
          <span class="live-dot ${state.wifiScanning ? "on" : ""}" id="wifi-dot"></span>
          <span id="wifi-count">${
            state.wifiScanning && state.wifiProgress < 100
              ? t("wifiScanningPct", { n: state.wifiProgress })
              : t("wifiFound", { n: state.wifiDevices.length })
          }</span>
        </div>
      </div>
      <div class="progress-track" id="wifi-progress-wrap" ${state.wifiScanning || state.wifiProgress > 0 ? "" : "hidden"}>
        <div class="progress-fill" id="wifi-progress-fill" style="width:${state.wifiProgress}%"></div>
      </div>
      <button class="btn ${state.wifiScanning ? "btn-secondary" : "btn-emerald"} btn-block" id="wifi-toggle-btn"></button>
    </section>

    <button class="alert-strip" id="wifi-verdict-strip" hidden></button>

    <div class="controls-bar">
      <div class="filter-pills" id="wifi-filters">
        ${[
          ["all", "wifiFilterAll"],
          ["camera", "wifiFilterCam"],
          ["media", "wifiFilterMedia"],
          ["unknown", "wifiFilterUnknown"],
        ]
          .map(
            ([k, key]) =>
              `<button class="pill ${state.wifiFilter === k ? "active" : ""}" data-wf="${k}">${t(key)}</button>`,
          )
          .join("")}
      </div>
    </div>

    <div class="device-list" id="wifi-list"></div>
  `;

  const btn = $("#wifi-toggle-btn");
  btn.append(iconEl(RefreshCw), document.createTextNode(state.wifiScanning ? t("wifiScanStop") : t("wifiScanStart")));
  btn.onclick = () => {
    if (state.wifiScanning) void stopWifiScan();
    else ensureProFeature(t("wifiTitle"), () => void startWifiScan());
  };

  $("#wifi-verdict-strip").onclick = () => {
    const camCount = state.wifiDevices.filter((d) => d.category === "camera").length;
    if (camCount > 0) {
      state.wifiFilter = "camera";
      for (const p of document.querySelectorAll("#wifi-filters .pill")) {
        p.classList.toggle("active", p.dataset.wf === "camera");
      }
      updateWifiDom();
    }
  };

  $("#wifi-filters").onclick = (e) => {
    const pill = e.target.closest(".pill");
    if (!pill) return;
    state.wifiFilter = pill.dataset.wf;
    for (const p of document.querySelectorAll("#wifi-filters .pill")) {
      p.classList.toggle("active", p.dataset.wf === state.wifiFilter);
    }
    updateWifiDom();
  };

  updateWifiDom();
}

function ipLastOctet(ip) {
  if (!ip) return 999;
  const n = Number(String(ip).split(".").pop());
  return Number.isFinite(n) ? n : 999;
}

function updateWifiDom() {
  if (state.tab !== "wifi") return;
  const list = $("#wifi-list");
  if (!list) return;

  const dot = $("#wifi-dot");
  const cnt = $("#wifi-count");
  const btn = $("#wifi-toggle-btn");
  const ipChip = $("#wifi-local-ip");
  const pWrap = $("#wifi-progress-wrap");
  const pFill = $("#wifi-progress-fill");
  const verdict = $("#wifi-verdict-strip");

  if (dot) dot.className = `live-dot ${state.wifiScanning ? "on" : ""}`;
  if (cnt) {
    cnt.textContent =
      state.wifiScanning && state.wifiProgress < 100
        ? t("wifiScanningPct", { n: state.wifiProgress })
        : t("wifiFound", { n: state.wifiDevices.length });
  }
  if (ipChip) {
    ipChip.hidden = !state.wifiLocalIp;
    ipChip.textContent = state.wifiLocalIp ? t("wifiLocalIp", { ip: state.wifiLocalIp }) : "";
  }
  if (pWrap && pFill) {
    pWrap.hidden = !state.wifiScanning && state.wifiProgress === 0;
    pFill.style.width = `${state.wifiProgress}%`;
  }
  if (btn) {
    btn.className = `btn ${state.wifiScanning ? "btn-secondary" : "btn-emerald"} btn-block`;
    btn.innerHTML = "";
    btn.append(iconEl(RefreshCw), document.createTextNode(state.wifiScanning ? t("wifiScanStop") : t("wifiScanStart")));
  }

  const camCount = state.wifiDevices.filter((d) => d.category === "camera").length;
  if (verdict) {
    if (camCount > 0) {
      verdict.hidden = false;
      verdict.className = "alert-strip danger";
      verdict.innerHTML = "";
      const left = document.createElement("span");
      left.className = "alert-strip-left";
      left.append(iconEl(ShieldAlert), Object.assign(document.createElement("span"), { textContent: t("wifiCamAlert", { n: camCount }) }));
      verdict.append(left, iconEl(ChevronRight));
    } else if (state.wifiScanDone && state.wifiDevices.length > 0 && !state.wifiScanning) {
      verdict.hidden = false;
      verdict.className = "alert-strip safe";
      verdict.innerHTML = "";
      const left = document.createElement("span");
      left.className = "alert-strip-left";
      left.append(iconEl(CheckCircle2), Object.assign(document.createElement("span"), { textContent: t("wifiSafeBanner") }));
      verdict.append(left);
    } else {
      verdict.hidden = true;
    }
  }

  if (!state.wifiOn) {
    list.innerHTML = `<div class="empty-box"><p>${t("wifiOff")}</p></div>`;
    return;
  }

  let items = [...state.wifiDevices];
  if (state.wifiFilter === "camera") items = items.filter((d) => d.category === "camera");
  else if (state.wifiFilter === "media") items = items.filter((d) => d.category === "media" || d.category === "speaker");
  else if (state.wifiFilter === "unknown") items = items.filter((d) => !isKnownWifiHost(d));

  if (!items.length) {
    list.innerHTML = `<div class="empty-box"><p>${t("wifiEmpty")}</p></div>`;
    return;
  }

  const priority = { camera: 6, router: 5, self: 4, media: 3, speaker: 3, computer: 2, apple: 2, printer: 1, smart: 1 };
  items.sort(
    (a, b) =>
      (priority[b.category] || 0) - (priority[a.category] || 0) ||
      ipLastOctet(a.ip) - ipLastOctet(b.ip) ||
      a.name.localeCompare(b.name),
  );

  list.innerHTML = "";
  for (const d of items) {
    const row = document.createElement("div");
    row.className = "device-row";
    const ic = document.createElement("div");
    ic.className = `dev-icon ${d.category === "camera" ? "warn" : ""}`;
    ic.append(iconEl(wifiIcon(d.category)));

    const tagCls =
      d.category === "camera" ? "camera" : d.category === "router" ? "router" : d.category === "self" ? "self" : "";
    const showKnownTag = d.category !== "self" && d.category !== "router";
    const isKnown = isKnownWifiHost(d);
    const subIp = d.ip || d.hostname || "";

    const info = document.createElement("div");
    info.className = "dev-info";
    info.innerHTML = `
      <div class="dev-name">${escapeHtml(d.name)}</div>
      <div class="dev-sub">
        <span class="tag ${tagCls}">${escapeHtml(categoryLabel(d.category))}</span>
        ${showKnownTag ? `<span class="tag ${isKnown ? "known" : "new-dev"}">${escapeHtml(isKnown ? t("knownBadge") : t("newBadge"))}</span>` : ""}
        ${subIp ? `<span style="font-family:var(--mono);font-size:10.5px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(subIp)}</span>` : ""}
      </div>
    `;

    const right = document.createElement("div");
    right.className = "wifi-right";
    if (typeof d.rttMs === "number" && d.rttMs > 0) {
      right.innerHTML = `<span class="rtt-chip">${d.rttMs} ms</span>`;
    }
    const chev = iconEl(ChevronRight);
    chev.classList.add("row-chevron");
    right.append(chev);

    row.append(ic, info, right);
    row.onclick = () => openWifiInspector(d);
    list.append(row);
  }
}

function openWifiInspector(host) {
  const ports = Array.isArray(host.ports) ? host.ports : [];
  const webPort = ports.includes(443)
    ? 443
    : ports.includes(80)
      ? 80
      : ports.includes(8443)
        ? 8443
        : ports.includes(8080)
          ? 8080
          : null;
  const webUrl =
    host.ip && webPort
      ? `${webPort === 443 || webPort === 8443 ? "https" : "http"}://${host.ip}${webPort === 80 || webPort === 443 ? "" : `:${webPort}`}`
      : "";
  const canMarkKnown = host.category !== "self" && host.category !== "router";

  const box = document.createElement("dialog");
  box.className = "sheet";
  box.innerHTML = `
    <div class="sheet-grabber" aria-hidden="true"></div>
    <div class="sheet-head">
      <h2>${escapeHtml(host.name)}</h2>
      <button class="icon-btn" id="wi-close" aria-label="${t("close")}">✕</button>
    </div>
    <p class="sheet-sub">${escapeHtml(categoryLabel(host.category))}</p>
    <div class="inspector-grid">
      <div class="inspector-cell"><small>${t("ipLabel")}</small><strong>${escapeHtml(host.ip || "—")}</strong></div>
      <div class="inspector-cell"><small>${t("hostnameLabel")}</small><strong>${escapeHtml(host.hostname || "—")}</strong></div>
      <div class="inspector-cell"><small>${t("latencyLabel")}</small><strong id="wi-rtt">${typeof host.rttMs === "number" && host.rttMs >= 0 ? `${host.rttMs} ms` : "—"}</strong></div>
      <div class="inspector-cell"><small>${t("bannerLabel")}</small><strong>${escapeHtml(host.banner || "—")}</strong></div>
    </div>
    <p class="inspector-section-label">${t("openPortsLabel")}</p>
    ${
      ports.length
        ? `<div class="port-list">${ports
            .map((p) => {
              const info = decodePort(p);
              return `<span class="port-chip ${info.risk === "normal" ? "" : info.risk}"><code>:${p}</code>${escapeHtml(info.label)}</span>`;
            })
            .join("")}</div>`
        : `<p class="sheet-sub" style="margin-bottom:12px">${t("noOpenPorts")}</p>`
    }
    <div class="ping-output" id="wi-ping-out" hidden></div>
    ${canMarkKnown ? `<button class="btn btn-secondary btn-block ${isKnownWifiHost(host) ? "active" : ""}" id="wi-known-btn" style="margin-bottom:8px"></button>` : ""}
    <div class="${webUrl ? "action-row" : ""}">
      <button class="btn btn-emerald ${webUrl ? "" : "btn-block"}" id="wi-ping-btn" ${host.ip ? "" : "disabled"}></button>
      ${webUrl ? `<button class="btn btn-secondary" id="wi-web-btn"></button>` : ""}
    </div>
  `;

  const knownBtn = box.querySelector("#wi-known-btn");
  function syncKnownBtn() {
    if (!knownBtn) return;
    const known = isKnownWifiHost(host);
    knownBtn.className = `btn btn-secondary btn-block ${known ? "active" : ""}`;
    knownBtn.innerHTML = "";
    knownBtn.append(iconEl(CheckCircle2), document.createTextNode(known ? t("unmarkKnown") : t("markKnown")));
  }
  if (knownBtn) {
    syncKnownBtn();
    knownBtn.onclick = () => {
      toggleKnownWifiHost(host);
      syncKnownBtn();
    };
  }

  const pingBtn = box.querySelector("#wi-ping-btn");
  pingBtn.append(iconEl(Activity), document.createTextNode(t("pingHostBtn")));
  const pingOut = box.querySelector("#wi-ping-out");

  pingBtn.onclick = async () => {
    if (!host.ip) return;
    pingBtn.disabled = true;
    pingBtn.innerHTML = "";
    pingBtn.append(iconEl(Activity), document.createTextNode(t("pingingLabel")));
    pingOut.hidden = true;
    try {
      const res = await sensors.pingHost({ ip: host.ip, port: ports[0] || 80 });
      pingOut.hidden = false;
      if (res && res.received > 0) {
        pingOut.className = "ping-output";
        pingOut.textContent = t("pingResult", {
          rx: res.received,
          tx: res.sent,
          avg: res.avgMs,
          min: res.minMs,
          max: res.maxMs,
        });
        box.querySelector("#wi-rtt").textContent = `${res.avgMs} ms`;
      } else {
        pingOut.className = "ping-output err";
        pingOut.textContent = t("pingNoReply");
      }
    } catch {
      pingOut.hidden = false;
      pingOut.className = "ping-output err";
      pingOut.textContent = t("pingNoReply");
    } finally {
      pingBtn.disabled = false;
      pingBtn.innerHTML = "";
      pingBtn.append(iconEl(Activity), document.createTextNode(t("pingHostBtn")));
    }
  };

  const webBtn = box.querySelector("#wi-web-btn");
  if (webBtn && webUrl) {
    webBtn.append(iconEl(ExternalLink), document.createTextNode(t("openWebBtn")));
    webBtn.onclick = () => window.open(webUrl, "_blank", "noopener");
  }

  box.querySelector("#wi-close").onclick = () => box.close();
  box.onclose = () => {
    box.remove();
    syncBanner();
    syncNativeOpticLayout();
  };

  document.body.append(box);
  box.showModal();
  syncBanner();
  syncNativeOpticLayout();
}

async function startWifiScan() {
  state.wifiDevices = [];
  state.wifiProgress = 5;
  state.wifiScanning = true;
  state.wifiScanDone = false;
  updateWifiDom();
  try {
    const res = await sensors.startWifiScan();
    if (res?.localIp) state.wifiLocalIp = res.localIp;
    if (res?.subnet) state.wifiSubnet = res.subnet;
    updateWifiDom();
  } catch {
    state.wifiScanning = false;
    updateWifiDom();
  }
}

async function stopWifiScan() {
  state.wifiScanning = false;
  try {
    await sensors.stopWifiScan();
  } catch {
    // ignore
  }
  updateWifiDom();
  recordHelpfulSession();
  void ads?.showInterstitialIfReady();
}

// ---------------------------------------------------------
// TAB 3: MAGNETIC SCANNER (Zero-Drift Scalar Physics + Clear 0-100% Meter)
// ---------------------------------------------------------
function renderEmfTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="tab-head-row">
      <h2>${t("emfTitle")}</h2>
      <button class="icon-btn" id="emf-sound-btn" aria-label="${soundEnabled ? t("soundOn") : t("soundOff")}"></button>
    </div>
    <section class="instrument-panel">
      <div class="emf-hero-clean">
        <div class="emf-readout">
          <span class="emf-value" id="emf-level">0%</span>
          <span class="emf-ut-chip" id="emf-anom">+0.0 µT</span>
        </div>
        <span class="emf-badge" id="emf-badge">${t("emfAmbient")}</span>
      </div>
      <div class="emf-meter-track">
        <div class="emf-meter-fill" id="emf-meter-fill"></div>
      </div>
      <p class="emf-cue" id="emf-cue">${t("emfCueClean")}</p>
      <canvas class="emf-wave" id="emf-wave-canvas"></canvas>
      <div class="emf-stats-2">
        <div class="emf-stat-card">
          <small>${t("emfAmbientVal")}</small>
          <strong id="emf-bg">46 µT</strong>
        </div>
        <div class="emf-stat-card">
          <small>${t("emfPeak")}</small>
          <strong id="emf-peak">+0.0 µT</strong>
        </div>
      </div>
      <div class="action-row">
        <button class="btn btn-secondary" id="emf-zero-btn"></button>
        <button class="btn ${state.emfRunning ? "btn-secondary" : "btn-emerald"}" id="emf-toggle-btn"></button>
      </div>
    </section>
  `;

  function syncEmfSoundIcon() {
    const sBtn = $("#emf-sound-btn");
    if (!sBtn) return;
    sBtn.innerHTML = "";
    sBtn.append(iconEl(soundEnabled ? Volume2 : VolumeX));
    sBtn.setAttribute("aria-label", soundEnabled ? t("soundOn") : t("soundOff"));
  }
  syncEmfSoundIcon();
  $("#emf-sound-btn").onclick = () => {
    soundEnabled = !soundEnabled;
    saveJSON("pr_sound", soundEnabled);
    syncEmfSoundIcon();
  };

  const zeroBtn = $("#emf-zero-btn");
  zeroBtn.append(iconEl(RotateCcw), document.createTextNode(t("emfCalibrate")));
  zeroBtn.onclick = async () => {
    await sensors.zeroMagnetometer?.().catch(() => {});
    state.emfAnomalyPeak = 0;
    state.emfLevelSamples = [];
    state.emfCurrent = { ...state.emfCurrent, anomaly: 0, level: 0, calibrating: true };
    updateEmfDom();
  };

  const toggleBtn = $("#emf-toggle-btn");
  toggleBtn.append(iconEl(Magnet), document.createTextNode(state.emfRunning ? t("emfStop") : t("emfStart")));
  toggleBtn.onclick = () => {
    if (state.emfRunning) void stopEmfSensor();
    else void startEmfSensor();
  };

  stopEmfAnim = createEmfWaveCanvas($("#emf-wave-canvas"), () => ({
    samples: state.emfLevelSamples,
    latestLevel: state.emfCurrent.level || 0,
  }));

  if (!state.emfRunning) void startEmfSensor();
  updateEmfDom();
}

function updateEmfDom() {
  if (state.tab !== "emf") return;
  const lvlEl = $("#emf-level");
  if (!lvlEl) return;

  const {
    total = 0,
    baseline = state.emfBaseline,
    anomaly = 0,
    level = 0,
    accuracy = "high",
    calibrating = false,
  } = state.emfCurrent;

  const uncal = accuracy === "uncalibrated" && total < 1;
  lvlEl.textContent = calibrating || uncal ? "—" : `${level}%`;
  $("#emf-anom").textContent = `+${anomaly.toFixed(1)} µT`;
  $("#emf-bg").textContent = baseline > 1 ? `${Math.round(baseline)} µT` : "—";
  $("#emf-peak").textContent = `+${state.emfAnomalyPeak.toFixed(1)} µT`;

  const fill = $("#emf-meter-fill");
  const badge = $("#emf-badge");
  const cue = $("#emf-cue");

  let tier = "clean";
  if (level >= 62) tier = "high";
  else if (level >= 28) tier = "elevated";

  if (fill) {
    fill.style.width = `${calibrating || uncal ? 0 : Math.max(0, Math.min(100, level))}%`;
    fill.className = `emf-meter-fill ${tier === "clean" ? "" : tier}`;
  }

  if (badge) {
    badge.className = "emf-badge";
    if (!state.emfAvailable) {
      badge.textContent = t("emfUnavailable");
    } else if (uncal) {
      badge.classList.add("elevated");
      badge.textContent = t("emfCalibrating");
    } else if (calibrating) {
      badge.textContent = t("emfCalibrating");
    } else if (tier === "high") {
      badge.classList.add("high");
      badge.textContent = t("emfHigh");
    } else if (tier === "elevated") {
      badge.classList.add("elevated");
      badge.textContent = t("emfElevated");
    } else {
      badge.textContent = t("emfAmbient");
    }
  }

  if (cue) {
    cue.className = `emf-cue ${tier === "clean" ? "" : tier}`;
    if (uncal) {
      cue.className = "emf-cue elevated";
      cue.textContent = t("emfMoveFigure8");
    } else if (calibrating) {
      cue.className = "emf-cue";
      cue.textContent = t("emfCalibrating");
    } else if (tier === "high") {
      cue.textContent = t("emfCueStrong");
    } else if (tier === "elevated") {
      cue.textContent = t("emfCueDetected");
    } else {
      cue.textContent = t("emfCueClean");
    }
  }

  const toggleBtn = $("#emf-toggle-btn");
  if (toggleBtn) {
    toggleBtn.className = `btn ${state.emfRunning ? "btn-secondary" : "btn-emerald"}`;
    toggleBtn.innerHTML = "";
    toggleBtn.append(iconEl(Magnet), document.createTextNode(state.emfRunning ? t("emfStop") : t("emfStart")));
  }
}

async function startEmfSensor() {
  state.emfLevelSamples = [];
  state.emfAnomalyPeak = 0;
  state.emfCurrent = { ...state.emfCurrent, anomaly: 0, level: 0, calibrating: true };
  const res = await sensors.startMagnetometer().catch(() => ({ available: false }));
  state.emfAvailable = res?.available !== false;
  state.emfRunning = state.emfAvailable;
  updateEmfDom();
}

async function stopEmfSensor() {
  state.emfRunning = false;
  await sensors.stopMagnetometer().catch(() => {});
  updateEmfDom();
}

// ---------------------------------------------------------
// TAB 4: LENS FINDER (Clean Viewfinder + Filters + Flash)
// ---------------------------------------------------------
function torchLabelForMode(mode) {
  if (mode === "low") return t("opticTorchLow");
  if (mode === "high") return t("opticTorchHigh");
  if (mode === "strobe") return t("opticTorchStrobe");
  return t("opticTorchOff");
}

function renderOpticTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="tab-head-row">
      <h2>${t("opticTitle")}</h2>
    </div>
    <div class="optic-frame" id="optic-frame">
      <div class="optic-preview-backdrop filter-${state.opticFilter}" id="optic-preview-bg" ${!isNative && state.opticRunning && state.opticPreviewBackdrop ? "" : "hidden"}></div>
      <video class="optic-video filter-${state.opticFilter}" id="optic-video" style="transform:scale(${state.opticZoom})" playsinline muted autoplay ${!isNative && state.opticRunning && !state.opticPreviewBackdrop ? "" : "hidden"}></video>
      <div class="optic-hud-top" id="optic-hud-top" ${state.opticRunning ? "" : "hidden"}>
        <span class="glint-pill" id="optic-glint-pill">${t("opticGlintsClear")}</span>
        <span class="focus-hint">${t("opticTapFocus")}</span>
      </div>
      <div class="glint-layer" id="optic-glint-layer" ${state.opticRunning ? "" : "hidden"}></div>
      <div class="optic-reticle" id="optic-reticle" ${state.opticRunning ? "" : "hidden"}></div>
      <div class="zoom-bar" id="optic-zoom-bar" ${state.opticRunning ? "" : "hidden"}>
        ${[1, 2, 3, 5]
          .map(
            (z) =>
              `<button class="zoom-pill ${state.opticZoom === z ? "active" : ""}" data-zoom="${z}">${z}×</button>`,
          )
          .join("")}
      </div>
      <div class="optic-placeholder" id="optic-placeholder" ${state.opticRunning ? "hidden" : ""}></div>
    </div>
    <div class="filter-bar" id="optic-filters">
      ${[
        ["red", "opticFilterRed"],
        ["mono", "opticFilterMono"],
        ["green", "opticFilterGreen"],
        ["thermal", "opticFilterThermal"],
        ["normal", "opticFilterNormal"],
      ]
        .map(
          ([k, key]) =>
            `<button class="pill ${state.opticFilter === k ? "active" : ""}" data-opt="${k}">${t(key)}</button>`,
        )
        .join("")}
    </div>
    <div class="action-row">
      <button class="btn ${state.opticRunning ? "btn-danger" : "btn-emerald"}" id="optic-cam-btn"></button>
      <button class="btn btn-secondary ${state.opticTorchMode === "low" || state.opticTorchMode === "high" ? "active" : state.opticTorchMode === "strobe" ? "amber-active" : ""}" id="optic-torch-btn"></button>
    </div>
  `;

  const ph = $("#optic-placeholder");
  ph.append(iconEl(Eye), Object.assign(document.createElement("p"), { textContent: state.opticError || t("opticPrompt") }));
  if (state.opticDenied) {
    const setBtn = document.createElement("button");
    setBtn.className = "btn btn-secondary btn-sm";
    setBtn.textContent = t("openSettings");
    setBtn.onclick = () => void sensors.openSettings();
    ph.append(setBtn);
  }

  const camBtn = $("#optic-cam-btn");
  camBtn.append(iconEl(Camera), document.createTextNode(state.opticRunning ? t("opticStop") : t("opticStart")));
  camBtn.onclick = () => {
    if (state.opticRunning) stopOpticCamera();
    else void startOpticCamera();
  };

  const torchBtn = $("#optic-torch-btn");
  torchBtn.append(iconEl(Flashlight), document.createTextNode(torchLabelForMode(state.opticTorchMode)));
  torchBtn.onclick = () => void cycleTorchMode();

  $("#optic-filters").onclick = (e) => {
    const btn = e.target.closest(".pill");
    if (!btn) return;
    state.opticFilter = btn.dataset.opt;
    for (const p of document.querySelectorAll("#optic-filters .pill")) {
      p.classList.toggle("active", p.dataset.opt === state.opticFilter);
    }
    if (isNative) {
      void sensors.setOpticFilter?.({ filter: state.opticFilter }).catch(() => {});
    } else {
      const vid = $("#optic-video");
      if (vid) vid.className = `optic-video filter-${state.opticFilter}`;
      const bg = $("#optic-preview-bg");
      if (bg) bg.className = `optic-preview-backdrop filter-${state.opticFilter}`;
    }
  };

  $("#optic-zoom-bar").onclick = (e) => {
    e.stopPropagation();
    const zBtn = e.target.closest(".zoom-pill");
    if (!zBtn) return;
    state.opticZoom = Number(zBtn.dataset.zoom) || 1;
    for (const z of document.querySelectorAll("#optic-zoom-bar .zoom-pill")) {
      z.classList.toggle("active", Number(z.dataset.zoom) === state.opticZoom);
    }
    if (isNative) {
      void sensors.setOpticZoom?.({ zoom: state.opticZoom }).catch(() => {});
    } else {
      const vid = $("#optic-video");
      if (vid) vid.style.transform = `scale(${state.opticZoom})`;
    }
  };

  // Tap viewfinder to focus & expose
  $("#optic-frame").onclick = (e) => {
    if (!state.opticRunning || e.target.closest("#optic-zoom-bar")) return;
    const frame = $("#optic-frame");
    const r = frame.getBoundingClientRect();
    const nx = Math.max(0.05, Math.min(0.95, (e.clientX - r.left) / Math.max(1, r.width)));
    const ny = Math.max(0.05, Math.min(0.95, (e.clientY - r.top) / Math.max(1, r.height)));

    const ring = document.createElement("div");
    ring.className = "focus-ring";
    ring.style.left = `${(nx * 100).toFixed(1)}%`;
    ring.style.top = `${(ny * 100).toFixed(1)}%`;
    frame.append(ring);
    setTimeout(() => ring.remove(), 750);

    void sensors.setOpticFocus?.({ x: nx, y: ny }).catch(() => {});
  };

  renderOpticGlints();
  if (isNative && state.opticRunning) {
    requestAnimationFrame(syncNativeOpticLayout);
  }
}

function renderOpticGlints() {
  if (state.tab !== "optic" || !state.opticRunning) return;
  const layer = $("#optic-glint-layer");
  const pill = $("#optic-glint-pill");
  if (!layer || !pill) return;

  const glints = state.opticGlints || [];
  if (glints.length > 0) {
    pill.className = "glint-pill alert";
    pill.textContent = t("opticGlintsFound", { n: glints.length });
    layer.innerHTML = glints
      .map(
        (g) =>
          `<div class="glint-box" style="left:${(g.x * 100).toFixed(1)}%;top:${(g.y * 100).toFixed(1)}%"><span>${Math.round(g.strength || 80)}%</span></div>`,
      )
      .join("");
  } else {
    pill.className = "glint-pill";
    pill.textContent = t("opticGlintsClear");
    layer.innerHTML = "";
  }
}

async function cycleTorchMode() {
  const order = ["off", "low", "high", "strobe"];
  const next = order[(order.indexOf(state.opticTorchMode) + 1) % order.length];
  state.opticTorchMode = next;

  const res = await sensors.setTorch({ mode: next, on: next !== "off", level: next === "low" ? 0.35 : 1.0 }).catch(() => ({ on: false, mode: "off" }));
  if (next !== "off" && !res?.on) {
    state.opticTorchMode = "off";
  }

  if (state.tab === "optic") {
    const btn = $("#optic-torch-btn");
    if (btn) {
      btn.className = `btn btn-secondary ${state.opticTorchMode === "low" || state.opticTorchMode === "high" ? "active" : state.opticTorchMode === "strobe" ? "amber-active" : ""}`;
      btn.innerHTML = "";
      btn.append(iconEl(Flashlight), document.createTextNode(torchLabelForMode(state.opticTorchMode)));
    }
  }
}

async function startOpticCamera() {
  state.opticError = "";
  state.opticDenied = false;
  state.opticGlints = [];

  if (isNative) {
    const rect = getOpticVisibleRect() || { x: 16, y: 140, width: 350, height: 365 };
    try {
      const res = await sensors.startOpticCamera({
        ...rect,
        filter: state.opticFilter,
        zoom: state.opticZoom,
      });
      if (!res?.started) {
        state.opticRunning = false;
        state.opticDenied = !!res?.denied;
        state.opticError = t("opticNoCam");
        document.documentElement.classList.remove("optic-live");
        renderOpticTab();
        return;
      }
      state.opticRunning = true;
      document.documentElement.classList.add("optic-live");
      syncBanner();
      renderOpticTab();
      requestAnimationFrame(syncNativeOpticLayout);
    } catch {
      state.opticRunning = false;
      state.opticError = t("opticNoCam");
      document.documentElement.classList.remove("optic-live");
      renderOpticTab();
    }
    return;
  }

  // Desktop browser preview: try real webcam, fall back to optical preview canvas if headless/no webcam
  try {
    if (navigator.mediaDevices?.getUserMedia) {
      opticStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      state.opticPreviewBackdrop = false;
    } else {
      state.opticPreviewBackdrop = true;
    }
  } catch {
    state.opticPreviewBackdrop = true;
  }

  await sensors.startOpticCamera?.({ filter: state.opticFilter, zoom: state.opticZoom }).catch(() => {});
  state.opticRunning = true;
  syncBanner();
  renderOpticTab();
  const vid = $("#optic-video");
  if (vid && opticStream) {
    vid.srcObject = opticStream;
    await vid.play().catch(() => {});
  }
}

function stopOpticCamera() {
  document.documentElement.classList.remove("optic-live");
  if (opticStream) {
    for (const track of opticStream.getTracks()) track.stop();
    opticStream = null;
  }
  void sensors.stopOpticCamera?.().catch(() => {});
  if (state.opticTorchMode !== "off") {
    state.opticTorchMode = "off";
    void sensors.setTorch({ mode: "off", on: false }).catch(() => {});
  }
  state.opticRunning = false;
  state.opticPreviewBackdrop = false;
  state.opticGlints = [];
  syncBanner();
  if (state.tab === "optic") renderOpticTab();
}

// ---------------------------------------------------------
// GUIDED ROOM CHECK SHEET (Instant Verdict + Tap-to-Inspect Rows)
// ---------------------------------------------------------
function openRoomAudit() {
  const box = document.createElement("dialog");
  box.className = "sheet";
  box.innerHTML = `
    <div class="sheet-grabber" aria-hidden="true"></div>
    <div class="sheet-head">
      <h2>${t("auditTitle")}</h2>
      <button class="icon-btn" id="aud-close" aria-label="${t("close")}">✕</button>
    </div>
    <div class="audit-verdict" id="aud-verdict">
      <span id="aud-verdict-text">${t("auditScanningTitle")}</span>
    </div>
    <div class="audit-list">
      <button class="audit-row clickable" id="aud-row-rtsp">
        <span>${t("auditRtspRow")}</span>
        <span class="audit-row-right"><strong id="aud-rtsp">—</strong></span>
      </button>
      <button class="audit-row clickable" id="aud-row-trackers">
        <span>${t("auditTrackersRow")}</span>
        <span class="audit-row-right"><strong id="aud-trackers">—</strong></span>
      </button>
      <button class="audit-row clickable" id="aud-row-emf">
        <span>${t("auditEmfRow")}</span>
        <span class="audit-row-right"><strong id="aud-emf">—</strong></span>
      </button>
      <button class="audit-row clickable" id="aud-row-wifi">
        <span>${t("auditWifiRow")}</span>
        <span class="audit-row-right"><strong id="aud-wifi">—</strong></span>
      </button>
      <button class="audit-row clickable" id="aud-row-ble">
        <span>${t("auditBleRow")}</span>
        <span class="audit-row-right"><strong id="aud-ble">—</strong></span>
      </button>
    </div>
    <p class="list-hint" style="text-align:center;margin-bottom:10px">${t("auditTapHint")}</p>
    <div class="action-row">
      <button class="btn btn-secondary" id="aud-run">${t("auditRun")}</button>
      <button class="btn btn-emerald" id="aud-optic">${t("auditOpenOptic")}</button>
    </div>
  `;

  for (const right of box.querySelectorAll(".audit-row-right")) {
    const chev = iconEl(ChevronRight);
    chev.classList.add("row-chevron");
    right.append(chev);
  }

  let auditTimer = null;
  let scanningAudit = true;

  function refreshAudit() {
    const wifiCount = state.wifiDevices.length;
    const rtspCount = state.wifiDevices.filter((d) => d.category === "camera").length;
    const bleCount = getFilteredBleDevices(false).filter((d) => !d.stale).length;
    const trackerCount = countNearbyTrackers();
    const anomPeak = state.emfAnomalyPeak;
    const emfHigh = anomPeak >= 30;

    box.querySelector("#aud-wifi").textContent = String(wifiCount);
    const rtspEl = box.querySelector("#aud-rtsp");
    rtspEl.textContent = String(rtspCount);
    rtspEl.className = rtspCount > 0 ? "alert" : "ok";

    const trkEl = box.querySelector("#aud-trackers");
    trkEl.textContent = String(trackerCount);
    trkEl.className = trackerCount > 0 ? "alert" : "ok";

    box.querySelector("#aud-ble").textContent = String(bleCount);

    const emfEl = box.querySelector("#aud-emf");
    emfEl.textContent = state.emfLevelSamples.length > 0 ? `+${anomPeak.toFixed(1)} µT` : "—";
    emfEl.className = emfHigh ? "alert" : "ok";

    const verdictEl = box.querySelector("#aud-verdict");
    if (verdictEl) {
      const flagged = (rtspCount > 0 ? 1 : 0) + (trackerCount > 0 ? 1 : 0) + (emfHigh ? 1 : 0);
      verdictEl.innerHTML = "";
      if (scanningAudit && flagged === 0) {
        verdictEl.className = "audit-verdict";
        verdictEl.append(iconEl(Radar), Object.assign(document.createElement("span"), { textContent: t("auditScanningTitle") }));
      } else if (flagged > 0) {
        verdictEl.className = "audit-verdict warn";
        verdictEl.append(iconEl(ShieldAlert), Object.assign(document.createElement("span"), { textContent: t("auditWarnTitle", { n: flagged }) }));
      } else {
        verdictEl.className = "audit-verdict safe";
        verdictEl.append(iconEl(ShieldCheck), Object.assign(document.createElement("span"), { textContent: t("auditSafeTitle") }));
      }
    }
  }

  async function runQuickCheck() {
    scanningAudit = true;
    const btn = box.querySelector("#aud-run");
    btn.disabled = true;
    btn.textContent = t("auditRunning");
    refreshAudit();
    if (!state.bleScanning) void startBleScan();
    void startWifiScan();
    void startEmfSensor();
    auditTimer = setInterval(refreshAudit, 320);
    setTimeout(() => {
      clearInterval(auditTimer);
      auditTimer = null;
      scanningAudit = false;
      refreshAudit();
      if (state.tab !== "wifi") void sensors.stopWifiScan().catch(() => {});
      if (state.tab !== "emf") void sensors.stopMagnetometer().catch(() => {});
      state.wifiScanning = false;
      state.emfRunning = false;
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = t("auditRun");
      }
    }, 3600);
  }

  function goTab(target) {
    box.close();
    if (state.tab === target) renderTab();
    else switchTab(target);
  }

  box.querySelector("#aud-row-rtsp").onclick = () => {
    state.wifiFilter = "camera";
    goTab("wifi");
  };
  box.querySelector("#aud-row-wifi").onclick = () => {
    state.wifiFilter = "all";
    goTab("wifi");
  };
  box.querySelector("#aud-row-trackers").onclick = () => {
    state.bleFilter = "trackers";
    goTab("ble");
  };
  box.querySelector("#aud-row-ble").onclick = () => {
    state.bleFilter = "all";
    goTab("ble");
  };
  box.querySelector("#aud-row-emf").onclick = () => {
    goTab("emf");
  };
  box.querySelector("#aud-run").onclick = () => void runQuickCheck();
  box.querySelector("#aud-optic").onclick = () => {
    goTab("optic");
    requestAnimationFrame(() => {
      if (!state.opticRunning) void startOpticCamera();
    });
  };
  box.querySelector("#aud-close").onclick = () => box.close();
  box.onclose = () => {
    clearInterval(auditTimer);
    box.remove();
    syncBanner();
    syncNativeOpticLayout();
  };

  document.body.append(box);
  refreshAudit();
  box.showModal();
  syncBanner();
  syncNativeOpticLayout();
  void runQuickCheck();
}

// ---------------------------------------------------------
// SETTINGS SHEET
// ---------------------------------------------------------
function openSettings() {
  const box = document.createElement("dialog");
  box.className = "sheet";
  const savedLang = (() => {
    try {
      return localStorage.getItem("pr_lang") || "";
    } catch {
      return "";
    }
  })();

  box.innerHTML = `
    <div class="sheet-grabber" aria-hidden="true"></div>
    <div class="sheet-head">
      <h2>${t("settingsTitle")}</h2>
      <button class="icon-btn" id="set-close" aria-label="${t("close")}">✕</button>
    </div>
    <div class="settings-group">
      <label class="setting-row">
        <span>${t("languageLabel")}</span>
        <select id="set-lang">
          <option value="">${t("deviceLang")}</option>
          <option value="en">English</option>
          <option value="tr">Türkçe</option>
          <option value="de">Deutsch</option>
          <option value="es">Español</option>
          <option value="ja">日本語</option>
          <option value="ru">Русский</option>
        </select>
      </label>
      <label class="setting-row">
        <span>${t("soundDefaultLabel")}</span>
        <input type="checkbox" id="set-sound" ${soundEnabled ? "checked" : ""} />
      </label>
      <label class="setting-row">
        <span>${t("hapticsDefaultLabel")}</span>
        <input type="checkbox" id="set-haptics" ${hapticsEnabled ? "checked" : ""} />
      </label>
      <button class="btn btn-secondary btn-block" id="set-show-guide">${t("showGuideBtn")}</button>
      <button class="btn btn-secondary btn-block" id="set-clear-saved">${t("clearSavedBtn")}</button>
    </div>
    <div class="privacy-block">
      <h3>${t("controlCenterTitle")}</h3>
      <p>${t("controlCenterText")}</p>
    </div>
    <div class="privacy-block">
      <h3>${t("privacyTitle")}</h3>
      <p>${t("privacyText")}</p>
    </div>
    <button class="btn btn-secondary btn-block" id="ad-privacy-btn" ${state.privacyRequired ? "" : "hidden"} style="margin-bottom:10px">
      ${t("adPrivacyBtn")}
    </button>
    <p class="status-line" id="set-status" role="status"></p>
    <div class="sheet-footer-links">
      <a href="https://javidalishov700-blip.github.io/pingradar-ios/" target="_blank" rel="noopener">${t("supportLink")}</a>
      <span>·</span>
      <a href="https://javidalishov700-blip.github.io/pingradar-ios/privacy.html" target="_blank" rel="noopener">${t("privacyLink")}</a>
      <span>·</span>
      <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noopener">${t("termsLink")}</a>
      <span>·</span>
      <span>v1.3</span>
    </div>
  `;

  box.querySelector("#set-lang").value = savedLang;
  box.querySelector("#set-lang").onchange = (e) => {
    setLang(e.target.value);
    box.close();
    mountShell();
  };
  box.querySelector("#set-sound").onchange = (e) => {
    soundEnabled = e.target.checked;
    saveJSON("pr_sound", soundEnabled);
  };
  box.querySelector("#set-haptics").onchange = (e) => {
    hapticsEnabled = e.target.checked;
    saveJSON("pr_haptics", hapticsEnabled);
  };
  box.querySelector("#set-show-guide").onclick = () => {
    guideDismissed = false;
    saveJSON("pr_guide_seen", false);
    box.close();
    if (state.tab !== "ble") switchTab("ble");
    else renderBleTab();
  };
  box.querySelector("#set-clear-saved").onclick = () => {
    savedDevices = {};
    knownWifiHosts = {};
    saveJSON("pr_saved_devices", savedDevices);
    saveJSON("pr_known_wifi", knownWifiHosts);
    box.querySelector("#set-status").textContent = t("clearedSaved");
    updateBleListDom(true);
    updateWifiDom();
  };
  box.querySelector("#ad-privacy-btn").onclick = async () => {
    box.close();
    await ads?.privacy();
  };
  box.querySelector("#set-close").onclick = () => box.close();
  box.onclose = () => {
    box.remove();
    syncBanner();
    syncNativeOpticLayout();
  };

  document.body.append(box);
  box.showModal();
  syncBanner();
  syncNativeOpticLayout();
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function handleDeepRoute(rawRoute) {
  const route = String(rawRoute || "").trim().toLowerCase();
  if (!route) return false;

  // Close any open modal before routing
  for (const dlg of document.querySelectorAll("dialog[open]")) {
    dlg.close();
  }

  if (route === "optic") {
    if (state.tab !== "optic") switchTab("optic");
    if (!state.opticRunning) {
      requestAnimationFrame(() => void startOpticCamera());
    }
    return true;
  }
  if (route === "wifi") {
    if (state.tab !== "wifi") switchTab("wifi");
    if (!state.wifiScanning) {
      ensureProFeature(t("wifiTitle"), () => void startWifiScan());
    }
    return true;
  }
  if (route === "emf") {
    if (state.tab !== "emf") switchTab("emf");
    else if (!state.emfRunning) void startEmfSensor();
    return true;
  }
  if (route === "audit") {
    ensureProFeature(t("auditTitle"), openRoomAudit);
    return true;
  }
  if (route === "ble") {
    if (state.tab !== "ble") switchTab("ble");
    if (!state.bleScanning) void startBleScan();
    return true;
  }
  return false;
}

// ---------------------------------------------------------
// Native Sensor Subscriptions
// ---------------------------------------------------------
async function bindSensors() {
  await sensors.addListener("bleState", (info) => {
    state.bleState = info?.state || "unknown";
    state.bleScanning = !!info?.scanning;
    updateBleListDom(false);
  });

  await sensors.addListener("bleBatch", ({ devices = [] }) => {
    for (const incoming of devices) {
      const prev = state.bleMap.get(incoming.id);
      const smoothRssi = prev ? prev.smoothRssi * 0.64 + incoming.rssi * 0.36 : incoming.rssi;
      const proximity = rssiToProximity(smoothRssi);
      const peakRssi = prev ? Math.max(prev.peakRssi, incoming.rssi) : incoming.rssi;
      const history = prev ? [...prev.history.slice(-29), proximity] : [proximity];
      const inRank = Number(incoming.modelRank) || (incoming.modelHint ? 2 : 0);
      const prevRank = Number(prev?.modelRank) || (prev?.modelHint ? 2 : 0);
      const upgradeModel = inRank > prevRank || (!prev?.modelHint && !!incoming.modelHint);
      const bestName =
        incoming.name && (!prev?.name || incoming.name.length >= prev.name.length)
          ? incoming.name
          : prev?.name || "";
      const mergedServices = Array.from(new Set([...(prev?.services || []), ...(incoming.services || [])]));
      const merged = {
        ...incoming,
        name: bestName,
        brand: (upgradeModel && incoming.brand) ? incoming.brand : (prev?.brand || incoming.brand || ""),
        hint: (upgradeModel && incoming.hint) ? incoming.hint : (prev?.hint || incoming.hint || ""),
        modelHint: upgradeModel ? (incoming.modelHint || prev?.modelHint || "") : (prev?.modelHint || incoming.modelHint || ""),
        modelRank: Math.max(inRank, prevRank),
        companyHex: incoming.companyHex || prev?.companyHex || "",
        connectable: !!(incoming.connectable || prev?.connectable),
        connected: !!(incoming.connected || prev?.connected),
        packets: incoming.packets || (prev ? (prev.packets || 0) + 1 : 1),
        services: mergedServices,
        smoothRssi,
        proximity,
        peakRssi,
        history,
      };
      state.bleMap.set(incoming.id, merged);
      if (savedDevices[incoming.id]) {
        savedDevices[incoming.id].lastSeenAt = incoming.seenAt;
        savedDevices[incoming.id].lastRssi = Math.round(smoothRssi);
      }
    }
    updateBleListDom(false);
  });

  await sensors.addListener("wifiStatus", ({ onWifi, localIp, subnet }) => {
    state.wifiOn = !!onWifi;
    if (localIp) state.wifiLocalIp = localIp;
    if (subnet) state.wifiSubnet = subnet;
    updateWifiDom();
  });

  await sensors.addListener("wifiProgress", ({ progress }) => {
    state.wifiProgress = Math.max(0, Math.min(100, Number(progress) || 0));
    if (state.wifiProgress >= 100) {
      state.wifiScanning = false;
      state.wifiScanDone = true;
    }
    updateWifiDom();
  });

  await sensors.addListener("wifiDevices", ({ devices = [] }) => {
    state.wifiDevices = devices;
    updateWifiDom();
  });

  await sensors.addListener("emfSample", (sample) => {
    const total = Number(sample.total) || 0;
    const baseline = Number(sample.baseline) || state.emfBaseline;
    const anomaly = Math.max(0, Number(sample.anomaly) || 0);
    const calibrating = !!sample.calibrating;
    const movingFast = !!sample.movingFast;
    const level =
      typeof sample.level === "number"
        ? Math.max(0, Math.min(100, Math.round(sample.level)))
        : anomaly < 1
          ? 0
          : Math.min(100, Math.round(100 * (1 - Math.exp(-anomaly / 32))));

    if (baseline > 5) state.emfBaseline = baseline;
    state.emfCurrent = {
      total,
      baseline,
      anomaly,
      level,
      accuracy: sample.accuracy || "high",
      calibrating,
      movingFast,
    };

    if (!calibrating && !movingFast && anomaly > state.emfAnomalyPeak) {
      state.emfAnomalyPeak = anomaly;
    }

    if (!calibrating) {
      state.emfLevelSamples.push(level);
      if (state.emfLevelSamples.length > 90) state.emfLevelSamples.shift();
    }

    const now = Date.now();
    if (!calibrating && !movingFast && level >= 62 && now - lastEmfTickAt > 420) {
      lastEmfTickAt = now;
      if (soundEnabled) playSpikeTick();
      if (hapticsEnabled) void sensors.pulseHaptic({ style: "medium" }).catch(() => {});
    }
    updateEmfDom();
  });

  await sensors.addListener("opticGlints", ({ glints = [] }) => {
    state.opticGlints = Array.isArray(glints) ? glints : [];
    renderOpticGlints();
  });

  await sensors.addListener("deepRoute", ({ route }) => {
    handleDeepRoute(route);
  });
}

// Lifecycle & Bootstrap
document.addEventListener("visibilitychange", () => {
  if (document.hidden && state.opticRunning) stopOpticCamera();
  syncBanner();
});
window.addEventListener("resize", () => {
  requestAnimationFrame(() => {
    syncBanner();
    syncNativeOpticLayout();
  });
});

mountShell();
void bindSensors().then(async () => {
  const pending = await sensors.getPendingRoute?.().catch(() => ({ route: "" }));
  if (!handleDeepRoute(pending?.route)) {
    void startBleScan();
  }
  syncBanner();
});

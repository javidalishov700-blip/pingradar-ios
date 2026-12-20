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

// Persistent preferences & My Devices Watchlist
let savedDevices = loadJSON("pr_saved_devices", {});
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
  wifiScanning: false,
  wifiOn: true,
  wifiLocalIp: "",
  wifiSubnet: "",
  wifiProgress: 0,
  wifiFilter: "all",
  wifiDevices: [],
  emfRunning: false,
  emfAvailable: true,
  emfCurrent: { x: 0, y: 0, z: 0, total: 0 },
  emfBaseline: 45,
  emfPeak: 0,
  emfSamples: [],
  opticRunning: false,
  opticFilter: "red",
  opticZoom: 1,
  opticTorchMode: "off", // off | on | strobe
  opticError: "",
  privacyRequired: false,
  trackingId: null,
};

let stopRadarAnim = null;
let stopEmfAnim = null;
let stopTrackerAnim = null;
let trackerPulseTimer = null;
let strobeTimer = null;
let opticStream = null;
let lastEmfTickAt = 0;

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
  if (d.hint === "audio" || /airpods|buds|beats|headphone|wh-|wf-|bose|jbl|sony|earbud|speaker|sennheiser|jabra/.test(lower)) {
    return "audio";
  }
  if (d.hint === "tracker" || /airtag|find my|tile|smarttag|chipolo|tracker/.test(lower)) {
    return "tracker";
  }
  if (d.hint === "watch" || /watch|band|garmin|fitbit|ring|oura|whoop/.test(lower)) {
    return "watch";
  }
  return "device";
}

function bleIcon(cat) {
  if (cat === "audio") return Headphones;
  if (cat === "watch") return Watch;
  if (cat === "tracker") return Tag;
  return Smartphone;
}

function wifiIcon(cat) {
  switch (cat) {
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

function displayBleName(d) {
  if (savedDevices[d.id]?.label) return savedDevices[d.id].label;
  if (d.name) return d.name;
  if (d.modelHint) return d.modelHint;
  if (d.brand) return `${d.brand} ${categoryLabel(inferBleCategory(d))}`;
  return t("unnamedDevice");
}

function formatAge(seenAt) {
  if (!seenAt) return t("outOfRange");
  const sec = Math.floor((Date.now() - seenAt) / 1000);
  if (sec <= 4) return t("lastSeenNow");
  if (sec < 60) return t("lastSeenSec", { n: sec });
  return t("lastSeenMin", { n: Math.floor(sec / 60) });
}

function getFilteredBleDevices() {
  const now = Date.now();
  const q = state.bleQuery.trim().toLowerCase();
  const out = [];
  const seenIds = new Set();

  for (const d of state.bleMap.values()) {
    const isSaved = !!savedDevices[d.id];
    if (now - d.seenAt > 45_000 && !isSaved) continue;
    seenIds.add(d.id);
    const cat = inferBleCategory(d);
    if (state.bleFilter === "saved" && !isSaved) continue;
    if (state.bleFilter === "audio" && cat !== "audio") continue;
    if (state.bleFilter === "apple" && d.brand !== "Apple") continue;
    if (state.bleFilter === "trackers" && cat !== "tracker") continue;
    if (q) {
      const svcs = decodeBleServices(d.services).join(" ");
      const hay = `${displayBleName(d)} ${d.brand || ""} ${d.modelHint || ""} ${svcs}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push({ ...d, stale: now - d.seenAt > 20_000 });
  }

  // Include saved devices that are currently out of range when viewing My Devices
  if (state.bleFilter === "saved") {
    for (const [id, meta] of Object.entries(savedDevices)) {
      if (seenIds.has(id)) continue;
      if (q && !`${meta.label} ${meta.brand || ""}`.toLowerCase().includes(q)) continue;
      out.push({
        id,
        name: meta.label,
        brand: meta.brand || "",
        hint: meta.hint || "",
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

  out.sort((a, b) => {
    if (a.stale !== b.stale) return a.stale ? 1 : -1;
    return b.proximity - a.proximity;
  });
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
// TAB 1: BLUETOOTH RADAR
// ---------------------------------------------------------
function renderBleTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <section class="instrument-panel">
      <div class="radar-stage">
        <canvas class="radar-canvas" id="ble-radar-canvas" aria-hidden="true"></canvas>
        <div class="radar-meta">
          <div class="status-row">
            <span class="live-dot ${state.bleScanning ? "on" : ""}" id="ble-live-dot"></span>
            <span id="ble-status-text">${state.bleScanning ? t("scanActive") : t("scanPaused")}</span>
          </div>
          <div class="count-big" id="ble-count-text">${t("devicesFound", { n: getFilteredBleDevices().length })}</div>
          <button class="btn ${state.bleScanning ? "btn-secondary" : "btn-emerald"}" id="ble-toggle-btn"></button>
        </div>
      </div>
    </section>

    <div class="controls-bar">
      <div class="search-wrap" id="ble-search-wrap">
        <input class="search-input" id="ble-search" type="search" value="${escapeHtml(state.bleQuery)}" placeholder="${t("searchPlaceholder")}" />
      </div>
      <div class="filter-pills" id="ble-filters">
        ${[
          ["all", "filterAll"],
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

    <div class="device-list" id="ble-list"></div>
  `;

  $("#ble-search-wrap").prepend(iconEl(Search));
  const toggleBtn = $("#ble-toggle-btn");
  toggleBtn.append(iconEl(Radar), document.createTextNode(state.bleScanning ? t("scanStop") : t("scanStart")));
  toggleBtn.onclick = () => {
    if (state.bleScanning) void stopBleScan();
    else void startBleScan();
  };

  $("#ble-search").oninput = (e) => {
    state.bleQuery = e.target.value;
    updateBleListDom();
  };

  $("#ble-filters").onclick = (e) => {
    const pill = e.target.closest(".pill");
    if (!pill) return;
    state.bleFilter = pill.dataset.filter;
    for (const p of document.querySelectorAll("#ble-filters .pill")) {
      p.classList.toggle("active", p.dataset.filter === state.bleFilter);
    }
    updateBleListDom();
  };

  stopRadarAnim = createRadarScope($("#ble-radar-canvas"), () => ({
    scanning: state.bleScanning,
    devices: getFilteredBleDevices().filter((d) => !d.stale),
    savedIds: new Set(Object.keys(savedDevices)),
  }));

  updateBleListDom();
}

function updateBleListDom() {
  if (state.tab !== "ble") return;
  const listEl = $("#ble-list");
  if (!listEl) return;

  const dot = $("#ble-live-dot");
  const st = $("#ble-status-text");
  const cnt = $("#ble-count-text");
  const btn = $("#ble-toggle-btn");

  if (dot) dot.className = `live-dot ${state.bleScanning ? "on" : ""}`;
  if (st) st.textContent = state.bleScanning ? t("scanActive") : t("scanPaused");
  if (btn) {
    btn.className = `btn ${state.bleScanning ? "btn-secondary" : "btn-emerald"}`;
    btn.innerHTML = "";
    btn.append(iconEl(Radar), document.createTextNode(state.bleScanning ? t("scanStop") : t("scanStart")));
  }

  if (state.bleState === "poweredOff") {
    listEl.innerHTML = `<div class="empty-box"><h3>${t("bleOffTitle")}</h3><p>${t("bleOffBody")}</p><button class="btn btn-secondary btn-sm" id="ble-open-set">${t("openSettings")}</button></div>`;
    $("#ble-open-set").onclick = () => void sensors.openSettings();
    return;
  }
  if (state.bleState === "unauthorized") {
    listEl.innerHTML = `<div class="empty-box"><h3>${t("bleDeniedTitle")}</h3><p>${t("bleDeniedBody")}</p><button class="btn btn-emerald btn-sm" id="ble-open-set">${t("openSettings")}</button></div>`;
    $("#ble-open-set").onclick = () => void sensors.openSettings();
    return;
  }

  const devices = getFilteredBleDevices();
  if (cnt) cnt.textContent = t("devicesFound", { n: devices.filter((d) => !d.stale).length });

  if (!devices.length) {
    listEl.innerHTML = `<div class="empty-box"><p>${t("emptyBle")}</p></div>`;
    return;
  }

  listEl.innerHTML = "";
  for (const d of devices) {
    const cat = inferBleCategory(d);
    const zone = proximityZone(d.proximity);
    const isSaved = !!savedDevices[d.id];
    const distStr = d.stale ? t("outOfRange") : estimateMeters(d.smoothRssi, d.txPower);
    const ageStr = formatAge(d.seenAt);

    const row = document.createElement("div");
    row.className = `device-row ${d.stale ? "stale" : ""}`;

    const icBox = document.createElement("div");
    icBox.className = `dev-icon ${isSaved ? "saved" : ""}`;
    icBox.append(iconEl(bleIcon(cat)));

    const info = document.createElement("div");
    info.className = "dev-info";
    info.innerHTML = `
      <div class="dev-name">${escapeHtml(displayBleName(d))}</div>
      <div class="dev-sub">
        <span class="tag">${escapeHtml(d.brand || categoryLabel(cat))}</span>
        <span>${distStr}</span>
        <span>·</span>
        <span>${ageStr}</span>
      </div>
    `;

    const right = document.createElement("div");
    right.className = "dev-right";

    const rssiCol = document.createElement("div");
    rssiCol.className = "rssi-col";
    const pctCls = zone.tone === "hot" ? "" : zone.tone === "warm" ? "warm" : "cold";
    rssiCol.innerHTML = d.stale
      ? `<div class="rssi-dbm">—</div>`
      : `<div class="rssi-pct ${pctCls}">${d.proximity}%</div><div class="rssi-dbm">${Math.round(d.smoothRssi)} dBm</div>`;

    const barsWrap = document.createElement("div");
    barsWrap.innerHTML = signalBarsHtml(d.stale ? 0 : d.proximity, zone.tone);

    const starBtn = document.createElement("button");
    starBtn.className = `star-btn ${isSaved ? "on" : ""}`;
    starBtn.setAttribute("aria-label", t("saveDevice"));
    starBtn.append(iconEl(Star));
    starBtn.onclick = (ev) => {
      ev.stopPropagation();
      toggleSavedDevice(d);
    };

    right.append(barsWrap, rssiCol, starBtn);
    row.append(icBox, info, right);
    row.onclick = () => {
      ensureProFeature(t("trackerTitle"), () => openProximityTracker(d.id));
    };
    listEl.append(row);
  }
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
      lastSeenAt: d.seenAt || Date.now(),
      lastRssi: Math.round(d.smoothRssi || d.rssi || -99),
    };
  }
  saveJSON("pr_saved_devices", savedDevices);
  updateBleListDom();
}

async function startBleScan() {
  try {
    const res = await sensors.startBluetoothScan();
    state.bleState = res?.state || "poweredOn";
    state.bleScanning = res?.scanning ?? true;
  } catch {
    state.bleScanning = false;
  }
  updateBleListDom();
}

async function stopBleScan() {
  try {
    await sensors.stopBluetoothScan();
  } catch {
    // ignore
  }
  state.bleScanning = false;
  updateBleListDom();
}

// ---------------------------------------------------------
// PROXIMITY TRACKER SHEET (Hot/Cold Radar + Rename + Services)
// ---------------------------------------------------------
function openProximityTracker(deviceId) {
  if (!state.bleScanning) void startBleScan();
  state.trackingId = deviceId;

  const dev = state.bleMap.get(deviceId) || { id: deviceId, name: savedDevices[deviceId]?.label || "", services: [] };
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
      <span id="trk-dist-label">—</span>
    </div>
    <div class="tracker-stats">
      <div class="stat-tile"><small>${t("signalDbm")}</small><strong id="trk-rssi">—</strong></div>
      <div class="stat-tile"><small>${t("peakSignal")}</small><strong id="trk-peak">—</strong></div>
      <div class="stat-tile"><small>${t("estDistance")}</small><strong id="trk-meters">—</strong></div>
    </div>
    ${
      decodedServices.length
        ? `<div class="service-chips">${decodedServices
            .map((s) => `<span class="tag">${escapeHtml(s)}</span>`)
            .join("")}</div>`
        : ""
    }
    <p class="sheet-sub" style="text-align:center">${t("trackerHint")}</p>
    <div class="action-row">
      <button class="btn btn-secondary ${soundEnabled ? "active" : ""}" id="trk-sound"></button>
      <button class="btn btn-secondary ${hapticsEnabled ? "active" : ""}" id="trk-haptic"></button>
    </div>
  `;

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
      lastSeenAt: cur.seenAt || Date.now(),
      lastRssi: Math.round(cur.smoothRssi || cur.rssi || -99),
    };
    saveJSON("pr_saved_devices", savedDevices);
    box.querySelector("#trk-title").textContent = label;
    renameBar.hidden = true;
    updateBleListDom();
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
    if (!cur) return;
    const z = proximityZone(cur.proximity);
    const meters = estimateMeters(cur.smoothRssi, cur.txPower);
    box.querySelector("#trk-zone-label").textContent = t(z.key);
    box.querySelector("#trk-dist-label").textContent = meters;
    box.querySelector("#trk-rssi").textContent = `${Math.round(cur.smoothRssi)} dBm`;
    box.querySelector("#trk-peak").textContent = `${Math.round(cur.peakRssi)} dBm`;
    box.querySelector("#trk-meters").textContent = meters;
  }

  function schedulePulse() {
    clearTimeout(trackerPulseTimer);
    if (!box.open) return;
    const cur = state.bleMap.get(deviceId);
    const pct = cur ? cur.proximity : 10;
    const p01 = pct / 100;
    if (soundEnabled) playSonarPing(p01);
    if (hapticsEnabled) {
      const style = pct >= 78 ? "heavy" : pct >= 48 ? "medium" : "light";
      void sensors.pulseHaptic({ style }).catch(() => {});
    }
    const interval = Math.round(1120 - p01 * 900);
    trackerPulseTimer = setTimeout(schedulePulse, Math.max(200, interval));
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
    recordHelpfulSession();
    void ads?.showInterstitialIfReady();
  };

  document.body.append(box);
  syncTrackerControls();
  updateTrackerReadout();
  box.showModal();
  syncBanner();

  stopTrackerAnim = createProximityDial(box.querySelector("#trk-dial"), () => {
    const cur = state.bleMap.get(deviceId);
    updateTrackerReadout();
    return {
      pct: cur ? cur.proximity : 0,
      history: cur ? cur.history : [],
    };
  });
  schedulePulse();
}

// ---------------------------------------------------------
// TAB 2: LOCAL WI-FI / LAN SUBNET + BONJOUR SCANNER
// ---------------------------------------------------------
function renderWifiTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="section-head">
      <h2>${t("wifiTitle")}</h2>
      <p>${t("wifiSubtitle")}</p>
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
        <span class="mono-chip" id="wifi-local-ip" ${state.wifiLocalIp ? "" : "hidden"}>${
          state.wifiLocalIp ? t("wifiLocalIp", { ip: state.wifiLocalIp }) : ""
        }</span>
      </div>
      <div class="progress-track" id="wifi-progress-wrap" ${state.wifiScanning || state.wifiProgress > 0 ? "" : "hidden"}>
        <div class="progress-fill" id="wifi-progress-fill" style="width:${state.wifiProgress}%"></div>
      </div>
      <button class="btn ${state.wifiScanning ? "btn-secondary" : "btn-emerald"} btn-block" id="wifi-toggle-btn"></button>
    </section>

    <div class="controls-bar">
      <div class="filter-pills" id="wifi-filters">
        ${[
          ["all", "wifiFilterAll"],
          ["camera", "wifiFilterCam"],
          ["media", "wifiFilterMedia"],
          ["lan", "wifiFilterLan"],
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

  if (!state.wifiOn) {
    list.innerHTML = `<div class="empty-box"><p>${t("wifiOff")}</p></div>`;
    return;
  }

  let items = [...state.wifiDevices];
  if (state.wifiFilter === "camera") items = items.filter((d) => d.category === "camera");
  else if (state.wifiFilter === "media") items = items.filter((d) => d.category === "media" || d.category === "speaker");
  else if (state.wifiFilter === "lan") items = items.filter((d) => d.source === "lan" || !!d.ip);

  if (!items.length) {
    list.innerHTML = `<div class="empty-box"><p>${t("wifiEmpty")}</p></div>`;
    return;
  }

  const priority = { camera: 4, router: 3, media: 2, speaker: 2, apple: 1 };
  items.sort((a, b) => (priority[b.category] || 0) - (priority[a.category] || 0) || a.name.localeCompare(b.name));

  list.innerHTML = "";
  for (const d of items) {
    const row = document.createElement("div");
    row.className = "device-row";
    const ic = document.createElement("div");
    ic.className = `dev-icon ${d.category === "camera" ? "warn" : ""}`;
    ic.append(iconEl(wifiIcon(d.category)));

    const tagCls = d.category === "camera" ? "camera" : d.category === "router" ? "router" : "";
    const info = document.createElement("div");
    info.className = "dev-info";
    info.innerHTML = `
      <div class="dev-name">${escapeHtml(d.name)}</div>
      <div class="dev-sub">
        <span class="tag ${tagCls}">${escapeHtml(categoryLabel(d.category))}</span>
        <span style="font-family:var(--mono);font-size:10.5px">${escapeHtml(d.serviceType)}</span>
      </div>
    `;
    row.append(ic, info);
    list.append(row);
  }
}

async function startWifiScan() {
  state.wifiDevices = [];
  state.wifiProgress = 5;
  state.wifiScanning = true;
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
// TAB 3: MAGNETIC FIELD (EMF) OSCILLOSCOPE + PEAK HOLD
// ---------------------------------------------------------
function renderEmfTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="section-head">
      <h2>${t("emfTitle")}</h2>
      <p>${t("emfSubtitle")}</p>
    </div>
    <section class="instrument-panel">
      <div class="emf-hero">
        <div>
          <span class="emf-value" id="emf-total">0.0</span>
          <span class="emf-unit">µT</span>
        </div>
        <span class="emf-badge" id="emf-badge">${t("emfAmbient")}</span>
      </div>
      <canvas class="emf-wave" id="emf-wave-canvas"></canvas>
      <div class="axes-grid">
        <div class="axis-cell"><small>X</small><strong id="emf-x">0.0</strong></div>
        <div class="axis-cell"><small>Y</small><strong id="emf-y">0.0</strong></div>
        <div class="axis-cell"><small>Z</small><strong id="emf-z">0.0</strong></div>
        <div class="axis-cell"><small>${t("emfDelta")}</small><strong id="emf-delta">+0.0</strong></div>
        <div class="axis-cell"><small>${t("emfPeak")}</small><strong id="emf-peak">0.0</strong></div>
      </div>
      <div class="action-row-3">
        <button class="btn ${state.emfRunning ? "btn-secondary" : "btn-emerald"} btn-sm" id="emf-toggle-btn"></button>
        <button class="btn btn-secondary btn-sm" id="emf-zero-btn">${t("emfCalibrate")}</button>
        <button class="btn btn-secondary btn-sm" id="emf-peak-btn">${t("emfResetPeak")}</button>
      </div>
    </section>
  `;

  const toggleBtn = $("#emf-toggle-btn");
  toggleBtn.append(iconEl(Magnet), document.createTextNode(state.emfRunning ? t("emfStop") : t("emfStart")));
  toggleBtn.onclick = () => {
    if (state.emfRunning) void stopEmfSensor();
    else void startEmfSensor();
  };
  $("#emf-zero-btn").onclick = () => {
    if (state.emfCurrent.total > 0) {
      state.emfBaseline = state.emfCurrent.total;
      updateEmfDom();
    }
  };
  $("#emf-peak-btn").onclick = () => {
    state.emfPeak = state.emfCurrent.total;
    updateEmfDom();
  };

  stopEmfAnim = createEmfWaveCanvas($("#emf-wave-canvas"), () => ({
    samples: state.emfSamples,
    baseline: state.emfBaseline,
  }));

  if (!state.emfRunning) void startEmfSensor();
  updateEmfDom();
}

function updateEmfDom() {
  if (state.tab !== "emf") return;
  const tot = $("#emf-total");
  if (!tot) return;
  const { x, y, z, total } = state.emfCurrent;
  const delta = total - state.emfBaseline;
  const absDelta = Math.abs(delta);

  tot.textContent = total.toFixed(1);
  $("#emf-x").textContent = x.toFixed(1);
  $("#emf-y").textContent = y.toFixed(1);
  $("#emf-z").textContent = z.toFixed(1);
  $("#emf-delta").textContent = `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}`;
  $("#emf-peak").textContent = state.emfPeak.toFixed(1);

  const badge = $("#emf-badge");
  badge.className = "emf-badge";
  if (absDelta > 35) {
    badge.classList.add("high");
    badge.textContent = t("emfHigh");
  } else if (absDelta > 15) {
    badge.classList.add("elevated");
    badge.textContent = t("emfElevated");
  } else {
    badge.textContent = t("emfAmbient");
  }

  const toggleBtn = $("#emf-toggle-btn");
  toggleBtn.className = `btn ${state.emfRunning ? "btn-secondary" : "btn-emerald"} btn-sm`;
  toggleBtn.innerHTML = "";
  toggleBtn.append(iconEl(Magnet), document.createTextNode(state.emfRunning ? t("emfStop") : t("emfStart")));
}

async function startEmfSensor() {
  state.emfSamples = [];
  state.emfPeak = 0;
  const res = await sensors.startMagnetometer().catch(() => ({ available: false }));
  state.emfAvailable = res?.available !== false;
  state.emfRunning = state.emfAvailable;
  if (!state.emfAvailable && state.tab === "emf") {
    $("#emf-badge").textContent = t("emfUnavailable");
  }
  updateEmfDom();
}

async function stopEmfSensor() {
  state.emfRunning = false;
  await sensors.stopMagnetometer().catch(() => {});
  updateEmfDom();
}

// ---------------------------------------------------------
// TAB 4: OPTICAL CHECK (Camera + 1x/2x/3x Zoom + Pulse Torch)
// ---------------------------------------------------------
function renderOpticTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="section-head">
      <h2>${t("opticTitle")}</h2>
      <p>${t("opticSubtitle")}</p>
    </div>
    <div class="optic-frame">
      <video class="optic-video filter-${state.opticFilter}" id="optic-video" style="transform:scale(${state.opticZoom})" playsinline muted autoplay></video>
      <div class="optic-reticle" id="optic-reticle" ${state.opticRunning ? "" : "hidden"}></div>
      <div class="zoom-bar" id="optic-zoom-bar" ${state.opticRunning ? "" : "hidden"}>
        ${[1, 2, 3]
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
      <button class="btn btn-secondary ${state.opticTorchMode === "on" ? "active" : state.opticTorchMode === "strobe" ? "amber-active" : ""}" id="optic-torch-btn"></button>
    </div>
  `;

  const ph = $("#optic-placeholder");
  ph.append(iconEl(Eye), Object.assign(document.createElement("p"), { textContent: state.opticError || t("opticSubtitle") }));

  const camBtn = $("#optic-cam-btn");
  camBtn.append(iconEl(Camera), document.createTextNode(state.opticRunning ? t("opticStop") : t("opticStart")));
  camBtn.onclick = () => {
    if (state.opticRunning) stopOpticCamera();
    else void startOpticCamera();
  };

  const torchBtn = $("#optic-torch-btn");
  const torchLabel =
    state.opticTorchMode === "on"
      ? t("opticTorchOn")
      : state.opticTorchMode === "strobe"
        ? t("opticTorchStrobe")
        : t("opticTorchOff");
  torchBtn.append(iconEl(Flashlight), document.createTextNode(torchLabel));
  torchBtn.onclick = () => void cycleTorchMode();

  $("#optic-filters").onclick = (e) => {
    const btn = e.target.closest(".pill");
    if (!btn) return;
    state.opticFilter = btn.dataset.opt;
    for (const p of document.querySelectorAll("#optic-filters .pill")) {
      p.classList.toggle("active", p.dataset.opt === state.opticFilter);
    }
    const vid = $("#optic-video");
    if (vid) vid.className = `optic-video filter-${state.opticFilter}`;
  };

  $("#optic-zoom-bar").onclick = (e) => {
    const zBtn = e.target.closest(".zoom-pill");
    if (!zBtn) return;
    state.opticZoom = Number(zBtn.dataset.zoom) || 1;
    for (const z of document.querySelectorAll("#optic-zoom-bar .zoom-pill")) {
      z.classList.toggle("active", Number(z.dataset.zoom) === state.opticZoom);
    }
    const vid = $("#optic-video");
    if (vid) vid.style.transform = `scale(${state.opticZoom})`;
  };
}

async function cycleTorchMode() {
  clearInterval(strobeTimer);
  strobeTimer = null;
  const order = ["off", "on", "strobe"];
  const next = order[(order.indexOf(state.opticTorchMode) + 1) % order.length];
  state.opticTorchMode = next;

  if (next === "off") {
    await sensors.setTorch({ on: false }).catch(() => {});
  } else if (next === "on") {
    const res = await sensors.setTorch({ on: true, level: 0.9 }).catch(() => ({ on: false }));
    if (!res?.on) state.opticTorchMode = "off";
  } else {
    let lit = true;
    await sensors.setTorch({ on: true, level: 1.0 }).catch(() => {});
    strobeTimer = setInterval(() => {
      lit = !lit;
      void sensors.setTorch({ on: lit, level: 1.0 }).catch(() => {});
    }, 180);
  }
  if (state.tab === "optic") {
    const btn = $("#optic-torch-btn");
    if (btn) {
      btn.className = `btn btn-secondary ${state.opticTorchMode === "on" ? "active" : state.opticTorchMode === "strobe" ? "amber-active" : ""}`;
      btn.innerHTML = "";
      const lbl =
        state.opticTorchMode === "on"
          ? t("opticTorchOn")
          : state.opticTorchMode === "strobe"
            ? t("opticTorchStrobe")
            : t("opticTorchOff");
      btn.append(iconEl(Flashlight), document.createTextNode(lbl));
    }
  }
}

async function startOpticCamera() {
  state.opticError = "";
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("unavailable");
    opticStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    state.opticRunning = true;
    syncBanner();
    renderOpticTab();
    const vid = $("#optic-video");
    if (vid && opticStream) {
      vid.srcObject = opticStream;
      await vid.play().catch(() => {});
    }
  } catch {
    state.opticRunning = false;
    state.opticError = t("opticNoCam");
    renderOpticTab();
  }
}

function stopOpticCamera() {
  clearInterval(strobeTimer);
  strobeTimer = null;
  if (opticStream) {
    for (const track of opticStream.getTracks()) track.stop();
    opticStream = null;
  }
  if (state.opticTorchMode !== "off") {
    state.opticTorchMode = "off";
    void sensors.setTorch({ on: false }).catch(() => {});
  }
  state.opticRunning = false;
  syncBanner();
  if (state.tab === "optic") renderOpticTab();
}

// ---------------------------------------------------------
// GUIDED ROOM CHECK SUMMARY SHEET (Real Multi-Sensor Telemetry)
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
    <p class="sheet-sub">${t("auditSubtitle")}</p>
    <div class="audit-list">
      <div class="audit-row"><span>${t("auditWifiRow")}</span><strong id="aud-wifi">—</strong></div>
      <div class="audit-row"><span>${t("auditRtspRow")}</span><strong id="aud-rtsp">—</strong></div>
      <div class="audit-row"><span>${t("auditBleRow")}</span><strong id="aud-ble">—</strong></div>
      <div class="audit-row"><span>${t("auditEmfRow")}</span><strong id="aud-emf">—</strong></div>
    </div>
    <div class="action-row" style="margin-bottom:10px">
      <button class="btn btn-emerald" id="aud-run">${t("auditRun")}</button>
      <button class="btn btn-secondary" id="aud-optic">${t("auditOpenOptic")}</button>
    </div>
    <p class="legal-note">${t("auditNote")}</p>
  `;

  let auditTimer = null;
  function refreshAudit() {
    const wifiCount = state.wifiDevices.length;
    const rtspCount = state.wifiDevices.filter((d) => d.category === "camera").length;
    const bleCount = getFilteredBleDevices().filter((d) => !d.stale).length;
    const delta = Math.abs(state.emfPeak - state.emfBaseline);

    box.querySelector("#aud-wifi").textContent = String(wifiCount);
    const rtspEl = box.querySelector("#aud-rtsp");
    rtspEl.textContent = String(rtspCount);
    rtspEl.className = rtspCount > 0 ? "alert" : "ok";

    box.querySelector("#aud-ble").textContent = String(bleCount);
    const emfEl = box.querySelector("#aud-emf");
    emfEl.textContent = state.emfPeak > 0 ? `${state.emfPeak.toFixed(1)} µT (Δ${delta.toFixed(0)})` : "—";
    emfEl.className = delta > 35 ? "alert" : "ok";
  }

  async function runQuickCheck() {
    const btn = box.querySelector("#aud-run");
    btn.disabled = true;
    btn.textContent = t("auditRunning");
    if (!state.bleScanning) void startBleScan();
    void startWifiScan();
    void startEmfSensor();
    auditTimer = setInterval(refreshAudit, 350);
    setTimeout(() => {
      clearInterval(auditTimer);
      auditTimer = null;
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

  box.querySelector("#aud-run").onclick = () => void runQuickCheck();
  box.querySelector("#aud-optic").onclick = () => {
    box.close();
    switchTab("optic");
  };
  box.querySelector("#aud-close").onclick = () => box.close();
  box.onclose = () => {
    clearInterval(auditTimer);
    box.remove();
    syncBanner();
  };

  document.body.append(box);
  refreshAudit();
  box.showModal();
  syncBanner();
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
      <button class="btn btn-secondary btn-block" id="set-clear-saved">${t("clearSavedBtn")}</button>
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
      <span>v1.0</span>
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
  box.querySelector("#set-clear-saved").onclick = () => {
    savedDevices = {};
    saveJSON("pr_saved_devices", savedDevices);
    box.querySelector("#set-status").textContent = t("clearedSaved");
    updateBleListDom();
  };
  box.querySelector("#ad-privacy-btn").onclick = async () => {
    box.close();
    await ads?.privacy();
  };
  box.querySelector("#set-close").onclick = () => box.close();
  box.onclose = () => {
    box.remove();
    syncBanner();
  };

  document.body.append(box);
  box.showModal();
  syncBanner();
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// ---------------------------------------------------------
// Native Sensor Subscriptions
// ---------------------------------------------------------
async function bindSensors() {
  await sensors.addListener("bleState", (info) => {
    state.bleState = info?.state || "unknown";
    state.bleScanning = !!info?.scanning;
    updateBleListDom();
  });

  await sensors.addListener("bleBatch", ({ devices = [] }) => {
    for (const incoming of devices) {
      const prev = state.bleMap.get(incoming.id);
      const smoothRssi = prev ? prev.smoothRssi * 0.64 + incoming.rssi * 0.36 : incoming.rssi;
      const proximity = rssiToProximity(smoothRssi);
      const peakRssi = prev ? Math.max(prev.peakRssi, incoming.rssi) : incoming.rssi;
      const history = prev ? [...prev.history.slice(-29), proximity] : [proximity];
      const merged = {
        ...incoming,
        name: incoming.name || prev?.name || "",
        brand: incoming.brand || prev?.brand || "",
        hint: incoming.hint || prev?.hint || "",
        modelHint: incoming.modelHint || prev?.modelHint || "",
        services: incoming.services?.length ? incoming.services : prev?.services || [],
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
    updateBleListDom();
  });

  await sensors.addListener("wifiStatus", ({ onWifi, localIp, subnet }) => {
    state.wifiOn = !!onWifi;
    if (localIp) state.wifiLocalIp = localIp;
    if (subnet) state.wifiSubnet = subnet;
    updateWifiDom();
  });

  await sensors.addListener("wifiProgress", ({ progress }) => {
    state.wifiProgress = Math.max(0, Math.min(100, Number(progress) || 0));
    if (state.wifiProgress >= 100) state.wifiScanning = false;
    updateWifiDom();
  });

  await sensors.addListener("wifiDevices", ({ devices = [] }) => {
    state.wifiDevices = devices;
    updateWifiDom();
  });

  await sensors.addListener("emfSample", (sample) => {
    state.emfCurrent = sample;
    if (state.emfSamples.length === 0 && sample.total > 5) {
      state.emfBaseline = sample.total;
    }
    if (sample.total > state.emfPeak) state.emfPeak = sample.total;
    state.emfSamples.push(sample.total);
    if (state.emfSamples.length > 90) state.emfSamples.shift();

    const delta = Math.abs(sample.total - state.emfBaseline);
    const now = Date.now();
    if (delta > 35 && now - lastEmfTickAt > 420) {
      lastEmfTickAt = now;
      if (soundEnabled) playSpikeTick();
      if (hapticsEnabled) void sensors.pulseHaptic({ style: "medium" }).catch(() => {});
    }
    updateEmfDom();
  });
}

// Lifecycle & Bootstrap
document.addEventListener("visibilitychange", () => {
  if (document.hidden && state.opticRunning) stopOpticCamera();
  syncBanner();
});
window.addEventListener("resize", () => requestAnimationFrame(syncBanner));

mountShell();
void bindSensors().then(() => {
  void startBleScan();
  syncBanner();
});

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
  Volume2,
  VolumeX,
  Vibrate,
  Flashlight,
  Radar,
  RefreshCw,
} from "lucide";
import { createElement } from "lucide";
import { t, getLang, setLang } from "./i18n";
import { sensors, isNative, rssiToProximity, proximityZone } from "./sensors";
import { createRadarScope, createProximityDial, createEmfWaveCanvas } from "./radar-canvas";
import { createAds } from "./ads";
import { createMembership } from "./store";
import { playSonarPing, playSpikeTick } from "./audio";

const $ = (sel, root = document) => root.querySelector(sel);

function iconEl(iconDef) {
  return createElement(iconDef);
}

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

// Persistent preferences & Saved Devices ("My Devices")
let savedDevices = loadJSON("pr_saved_devices", {});
let soundEnabled = loadJSON("pr_sound", true);
let hapticsEnabled = loadJSON("pr_haptics", true);
let introDismissed = loadJSON("pr_intro_seen", false);

// Free daily Pro-tool allowance (2 free Tracking/Wi-Fi sessions per day so users
// and App Store reviewers experience full capabilities immediately before
// seeing the Rewarded Video 20-min Pass / Pro unlock option)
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

// Application state
const state = {
  tab: "ble", // ble | wifi | emf | optic
  bleState: "unknown",
  bleScanning: false,
  bleMap: new Map(), // id -> { id, name, brand, hint, rssi, smoothRssi, proximity, peakRssi, seenAt, history[] }
  bleFilter: "all",
  bleQuery: "",
  wifiScanning: false,
  wifiOn: true,
  wifiDevices: [],
  emfRunning: false,
  emfAvailable: true,
  emfCurrent: { x: 0, y: 0, z: 0, total: 0 },
  emfBaseline: 45,
  emfSamples: [],
  opticRunning: false,
  opticFilter: "red",
  opticTorch: false,
  opticError: "",
  privacyRequired: false,
  trackingId: null,
};

let stopRadarAnim = null;
let stopEmfAnim = null;
let stopTrackerAnim = null;
let trackerPulseTimer = null;
let opticStream = null;
let lastEmfTickAt = 0;

// Ads & Membership (native iOS AdMob + StoreKit 2)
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

// Require Pro, active 20-min Reward Pass, or free daily allowance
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
  membership.open({
    contextTitle,
    onUnlocked: onGranted,
  });
}

// Categorization helpers
function inferBleCategory(d) {
  const lower = `${d.name || ""} ${d.brand || ""}`.toLowerCase();
  if (d.hint === "audio" || /airpods|buds|beats|headphone|wh-|wf-|bose|jbl|sony|earbud|speaker/.test(lower)) {
    return "audio";
  }
  if (d.hint === "tracker" || /airtag|tile|smarttag|chipolo|tracker/.test(lower)) {
    return "tracker";
  }
  if (d.hint === "watch" || /watch|band|garmin|fitbit|ring|whoop/.test(lower)) {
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
  if (d.brand) {
    const cat = inferBleCategory(d);
    return `${d.brand} ${categoryLabel(cat)}`;
  }
  return t("unnamedDevice");
}

function getFilteredBleDevices() {
  const now = Date.now();
  const q = state.bleQuery.trim().toLowerCase();
  const out = [];
  for (const d of state.bleMap.values()) {
    if (now - d.seenAt > 45_000 && !savedDevices[d.id]) continue;
    const cat = inferBleCategory(d);
    if (state.bleFilter === "saved" && !savedDevices[d.id]) continue;
    if (state.bleFilter === "audio" && cat !== "audio") continue;
    if (state.bleFilter === "apple" && d.brand !== "Apple") continue;
    if (state.bleFilter === "trackers" && cat !== "tracker") continue;
    if (q) {
      const hay = `${displayBleName(d)} ${d.brand || ""} ${d.id}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(d);
  }
  out.sort((a, b) => {
    const aSaved = savedDevices[a.id] ? 1 : 0;
    const bSaved = savedDevices[b.id] ? 1 : 0;
    if (state.bleFilter === "saved" && aSaved !== bSaved) return bSaved - aSaved;
    return b.proximity - a.proximity;
  });
  return out;
}

// Signal bars HTML
function signalBarsHtml(pct, tone) {
  const lit = pct >= 78 ? 4 : pct >= 55 ? 3 : pct >= 30 ? 2 : 1;
  const cls = tone === "hot" ? "" : tone === "warm" ? "warm" : "cold";
  return `<span class="sig-bars ${cls}">${[1, 2, 3, 4]
    .map((n) => `<span class="${n <= lit ? "lit" : ""}"></span>`)
    .join("")}</span>`;
}

// ---------------------------------------------------------
// Shell & Top Bar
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
        <button class="pro-chip" id="top-pro-btn"></button>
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
  chip.className = "pro-chip";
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
  if (nextTab !== "optic" && state.opticRunning) {
    stopOpticCamera();
  }
  if (nextTab !== "emf" && state.emfRunning) {
    void stopEmfSensor();
  }
  if (nextTab !== "wifi" && state.wifiScanning) {
    void stopWifiScan();
  }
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
    ${
      !introDismissed
        ? `<aside class="intro-card" id="intro-card">
            <div>
              <strong>${t("introTitle")}</strong>
              <p>${t("introBody")}</p>
            </div>
            <button class="btn btn-secondary btn-sm" id="dismiss-intro">${t("gotIt")}</button>
          </aside>`
        : ""
    }
    <section class="instrument-panel">
      <div class="radar-stage">
        <canvas class="radar-canvas" id="ble-radar-canvas" aria-hidden="true"></canvas>
        <div class="radar-meta">
          <div class="status-row">
            <span class="live-dot ${state.bleScanning ? "on" : ""}" id="ble-live-dot"></span>
            <span id="ble-status-text">${state.bleScanning ? t("scanStop") : t("scanPaused")}</span>
          </div>
          <div class="count-big" id="ble-count-text">${t("devicesFound", { n: getFilteredBleDevices().length })}</div>
          <button class="btn ${state.bleScanning ? "btn-secondary" : "btn-emerald"}" id="ble-toggle-btn"></button>
        </div>
      </div>
    </section>

    <div class="controls-bar">
      <div class="search-wrap" id="ble-search-wrap">
        <input class="search-input" id="ble-search" type="search" value="${state.bleQuery.replace(/"/g, "&quot;")}" placeholder="${t("searchPlaceholder")}" />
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
  toggleBtn.append(iconEl(Radar), document.createTextNode(state.bleScanning ? t("wifiScanStop") : t("scanStart")));
  toggleBtn.onclick = () => {
    if (state.bleScanning) void stopBleScan();
    else void startBleScan();
  };

  $("#dismiss-intro")?.addEventListener("click", () => {
    introDismissed = true;
    saveJSON("pr_intro_seen", true);
    $("#intro-card")?.remove();
  });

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

  const canvas = $("#ble-radar-canvas");
  stopRadarAnim = createRadarScope(canvas, () => ({
    scanning: state.bleScanning,
    devices: getFilteredBleDevices(),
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
  if (st) st.textContent = state.bleScanning ? t("scanStop") : t("scanPaused");
  if (btn) {
    btn.className = `btn ${state.bleScanning ? "btn-secondary" : "btn-emerald"}`;
    btn.innerHTML = "";
    btn.append(iconEl(Radar), document.createTextNode(state.bleScanning ? t("wifiScanStop") : t("scanStart")));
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
  if (cnt) cnt.textContent = t("devicesFound", { n: devices.length });

  if (!devices.length) {
    listEl.innerHTML = `<div class="empty-box"><p>${t("emptyBle")}</p></div>`;
    return;
  }

  const now = Date.now();
  listEl.innerHTML = "";
  for (const d of devices) {
    const cat = inferBleCategory(d);
    const zone = proximityZone(d.proximity);
    const isSaved = !!savedDevices[d.id];
    const ageSec = Math.floor((now - d.seenAt) / 1000);
    const ageText = ageSec <= 3 ? t("lastSeenNow") : t("lastSeenSec", { n: ageSec });

    const row = document.createElement("div");
    row.className = "device-row";

    const icBox = document.createElement("div");
    icBox.className = `dev-icon ${isSaved ? "saved" : ""}`;
    icBox.append(iconEl(bleIcon(cat)));

    const info = document.createElement("div");
    info.className = "dev-info";
    info.innerHTML = `
      <div class="dev-name">${escapeHtml(displayBleName(d))}</div>
      <div class="dev-sub">
        <span class="tag">${escapeHtml(d.brand || categoryLabel(cat))}</span>
        <span>${t(zone.dist)}</span>
        <span>·</span>
        <span>${ageText}</span>
      </div>
    `;

    const right = document.createElement("div");
    right.className = "dev-right";

    const rssiCol = document.createElement("div");
    rssiCol.className = "rssi-col";
    const pctCls = zone.tone === "hot" ? "" : zone.tone === "warm" ? "warm" : "cold";
    rssiCol.innerHTML = `
      <div class="rssi-pct ${pctCls}">${d.proximity}%</div>
      <div class="rssi-dbm">${Math.round(d.smoothRssi)} dBm</div>
    `;

    const barsWrap = document.createElement("div");
    barsWrap.innerHTML = signalBarsHtml(d.proximity, zone.tone);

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
      label: d.name || `${d.brand || "BLE"} ${categoryLabel(inferBleCategory(d))}`,
      brand: d.brand || "",
      hint: d.hint || "",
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
// PROXIMITY TRACKER SHEET (Hot/Cold Radar + Haptics + Sonar)
// ---------------------------------------------------------
function openProximityTracker(deviceId) {
  if (!state.bleScanning) void startBleScan();
  state.trackingId = deviceId;

  const dev = state.bleMap.get(deviceId);
  const title = dev ? displayBleName(dev) : t("trackerTitle");

  const box = document.createElement("dialog");
  box.className = "sheet tracker-sheet";
  box.innerHTML = `
    <div class="sheet-head">
      <h2>${escapeHtml(title)}</h2>
      <button class="icon-btn" id="trk-close" aria-label="${t("close")}">✕</button>
    </div>
    <canvas class="tracker-dial" id="trk-dial"></canvas>
    <div class="tracker-zone">
      <strong id="trk-zone-label">—</strong>
      <span id="trk-dist-label">—</span>
    </div>
    <div class="tracker-stats">
      <div class="stat-tile"><small>${t("signalDbm")}</small><strong id="trk-rssi">—</strong></div>
      <div class="stat-tile"><small>${t("peakSignal")}</small><strong id="trk-peak">—</strong></div>
    </div>
    <p class="sheet-sub" style="text-align:center">${t("trackerHint")}</p>
    <div class="action-row">
      <button class="btn btn-secondary ${soundEnabled ? "active" : ""}" id="trk-sound"></button>
      <button class="btn btn-secondary ${hapticsEnabled ? "active" : ""}" id="trk-haptic"></button>
    </div>
  `;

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
    box.querySelector("#trk-zone-label").textContent = t(z.key);
    box.querySelector("#trk-dist-label").textContent = t(z.dist);
    box.querySelector("#trk-rssi").textContent = `${Math.round(cur.smoothRssi)} dBm`;
    box.querySelector("#trk-peak").textContent = `${Math.round(cur.peakRssi)} dBm`;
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
    const interval = Math.round(1150 - p01 * 920);
    trackerPulseTimer = setTimeout(schedulePulse, Math.max(210, interval));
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
    // Respectful interstitial opportunity after completing a tracking session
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
// TAB 2: LOCAL WI-FI / LAN NETWORK SCANNER
// ---------------------------------------------------------
function renderWifiTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="section-head">
      <h2>${t("wifiTitle")}</h2>
      <p>${t("wifiSubtitle")}</p>
    </div>
    <section class="instrument-panel">
      <div class="status-row" style="margin-bottom:10px">
        <span class="live-dot ${state.wifiScanning ? "on" : ""}" id="wifi-dot"></span>
        <span id="wifi-count">${t("wifiFound", { n: state.wifiDevices.length })}</span>
      </div>
      <button class="btn ${state.wifiScanning ? "btn-secondary" : "btn-emerald"} btn-block" id="wifi-toggle-btn"></button>
    </section>
    <div class="device-list" id="wifi-list"></div>
  `;

  const btn = $("#wifi-toggle-btn");
  btn.append(iconEl(RefreshCw), document.createTextNode(state.wifiScanning ? t("wifiScanStop") : t("wifiScanStart")));
  btn.onclick = () => {
    if (state.wifiScanning) {
      void stopWifiScan();
    } else {
      ensureProFeature(t("wifiTitle"), () => void startWifiScan());
    }
  };
  updateWifiDom();
}

function updateWifiDom() {
  if (state.tab !== "wifi") return;
  const list = $("#wifi-list");
  const dot = $("#wifi-dot");
  const cnt = $("#wifi-count");
  const btn = $("#wifi-toggle-btn");
  if (!list) return;

  if (dot) dot.className = `live-dot ${state.wifiScanning ? "on" : ""}`;
  if (cnt) cnt.textContent = t("wifiFound", { n: state.wifiDevices.length });
  if (btn) {
    btn.className = `btn ${state.wifiScanning ? "btn-secondary" : "btn-emerald"} btn-block`;
    btn.innerHTML = "";
    btn.append(iconEl(RefreshCw), document.createTextNode(state.wifiScanning ? t("wifiScanStop") : t("wifiScanStart")));
  }

  if (!state.wifiOn) {
    list.innerHTML = `<div class="empty-box"><p>${t("wifiOff")}</p></div>`;
    return;
  }

  if (!state.wifiDevices.length) {
    list.innerHTML = `<div class="empty-box"><p>${t("wifiEmpty")}</p></div>`;
    return;
  }

  // Sort cameras / streaming endpoints to top for immediate visibility
  const sorted = [...state.wifiDevices].sort((a, b) => {
    const score = (c) => (c === "camera" ? 3 : c === "media" ? 2 : 1);
    return score(b.category) - score(a.category) || a.name.localeCompare(b.name);
  });

  list.innerHTML = "";
  for (const d of sorted) {
    const row = document.createElement("div");
    row.className = "device-row";
    const ic = document.createElement("div");
    ic.className = `dev-icon ${d.category === "camera" ? "warn" : ""}`;
    ic.append(iconEl(wifiIcon(d.category)));

    const info = document.createElement("div");
    info.className = "dev-info";
    info.innerHTML = `
      <div class="dev-name">${escapeHtml(d.name)}</div>
      <div class="dev-sub">
        <span class="tag ${d.category === "camera" ? "camera" : ""}">${escapeHtml(categoryLabel(d.category))}</span>
        <span style="font-family:var(--mono);font-size:11px">${escapeHtml(d.serviceType)}</span>
      </div>
    `;
    row.append(ic, info);
    list.append(row);
  }
}

async function startWifiScan() {
  state.wifiDevices = [];
  state.wifiScanning = true;
  updateWifiDom();
  try {
    await sensors.startWifiScan();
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
  void ads?.showInterstitialIfReady();
}

// ---------------------------------------------------------
// TAB 3: MAGNETIC FIELD (EMF) OSCILLOSCOPE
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
      </div>
      <div class="action-row">
        <button class="btn ${state.emfRunning ? "btn-secondary" : "btn-emerald"}" id="emf-toggle-btn"></button>
        <button class="btn btn-secondary" id="emf-zero-btn">${t("emfCalibrate")}</button>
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
  toggleBtn.className = `btn ${state.emfRunning ? "btn-secondary" : "btn-emerald"}`;
  toggleBtn.innerHTML = "";
  toggleBtn.append(iconEl(Magnet), document.createTextNode(state.emfRunning ? t("emfStop") : t("emfStart")));
}

async function startEmfSensor() {
  state.emfSamples = [];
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
// TAB 4: OPTICAL REFLECTION HELPER (Camera + Torch)
// ---------------------------------------------------------
function renderOpticTab() {
  const stage = $("#stage");
  stage.innerHTML = `
    <div class="section-head">
      <h2>${t("opticTitle")}</h2>
      <p>${t("opticSubtitle")}</p>
    </div>
    <div class="optic-frame">
      <video class="optic-video filter-${state.opticFilter}" id="optic-video" playsinline muted autoplay></video>
      <div class="optic-reticle" id="optic-reticle" ${state.opticRunning ? "" : "hidden"}></div>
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
      <button class="btn btn-secondary ${state.opticTorch ? "active" : ""}" id="optic-torch-btn"></button>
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
  torchBtn.append(iconEl(Flashlight), document.createTextNode(t("opticTorch")));
  torchBtn.onclick = async () => {
    const next = !state.opticTorch;
    const res = await sensors.setTorch({ on: next, level: 0.9 }).catch(() => ({ on: false }));
    state.opticTorch = !!res?.on;
    torchBtn.classList.toggle("active", state.opticTorch);
  };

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
  if (opticStream) {
    for (const track of opticStream.getTracks()) track.stop();
    opticStream = null;
  }
  if (state.opticTorch) {
    state.opticTorch = false;
    void sensors.setTorch({ on: false }).catch(() => {});
  }
  state.opticRunning = false;
  syncBanner();
  if (state.tab === "optic") renderOpticTab();
}

// ---------------------------------------------------------
// SETTINGS MODAL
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
// Native Sensor Event Subscriptions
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
      const smoothRssi = prev ? prev.smoothRssi * 0.65 + incoming.rssi * 0.35 : incoming.rssi;
      const proximity = rssiToProximity(smoothRssi);
      const peakRssi = prev ? Math.max(prev.peakRssi, incoming.rssi) : incoming.rssi;
      const history = prev ? [...prev.history.slice(-29), proximity] : [proximity];
      state.bleMap.set(incoming.id, {
        ...incoming,
        name: incoming.name || prev?.name || "",
        brand: incoming.brand || prev?.brand || "",
        hint: incoming.hint || prev?.hint || "",
        smoothRssi,
        proximity,
        peakRssi,
        history,
      });
    }
    updateBleListDom();
  });

  await sensors.addListener("wifiStatus", ({ onWifi }) => {
    state.wifiOn = !!onWifi;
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
  // Auto-start BLE scan on launch for instant utility
  void startBleScan();
  syncBanner();
});

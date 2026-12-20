import { Capacitor, registerPlugin } from "@capacitor/core";

const NativeSensors = registerPlugin("PingRadarSensors");
export const isNative = Capacitor.isNativePlatform();

// Standard Bluetooth SIG 16-bit GATT Service UUID names
const BLE_SERVICE_NAMES = {
  "180F": "Battery",
  "180D": "Heart Rate",
  "180A": "Device Info",
  "1812": "HID Input",
  "1802": "Find Me",
  "1803": "Link Loss",
  "1804": "TX Power",
  "FE9F": "Fast Pair",
  "FEED": "Tile",
  "FD6F": "Beacon",
  "FEAA": "Eddystone",
  "FD5A": "SmartTag",
};

export function decodeBleServices(uuids = []) {
  const names = [];
  for (const raw of uuids) {
    const key = String(raw).toUpperCase().slice(0, 4);
    if (BLE_SERVICE_NAMES[key] && !names.includes(BLE_SERVICE_NAMES[key])) {
      names.push(BLE_SERVICE_NAMES[key]);
    }
  }
  return names;
}

// Human-readable TCP/LAN port decoder for Host Inspector
export const PORT_LABELS = {
  554: { label: "RTSP Video", risk: "camera" },
  8554: { label: "Alt RTSP", risk: "camera" },
  37777: { label: "Dahua Cam / NVR", risk: "camera" },
  8899: { label: "ONVIF Camera", risk: "camera" },
  8000: { label: "Hikvision / HTTP", risk: "warn" },
  62078: { label: "Apple iOS Sync", risk: "normal" },
  7000: { label: "AirPlay", risk: "normal" },
  5000: { label: "NAS / AirPlay", risk: "normal" },
  8008: { label: "Chromecast", risk: "normal" },
  8009: { label: "Cast TLS", risk: "normal" },
  80: { label: "HTTP Web", risk: "normal" },
  443: { label: "HTTPS Web", risk: "normal" },
  8080: { label: "Alt HTTP Panel", risk: "normal" },
  8443: { label: "Alt HTTPS Panel", risk: "normal" },
  9100: { label: "RAW Printer", risk: "normal" },
  631: { label: "IPP / AirPrint", risk: "normal" },
  445: { label: "SMB File Share", risk: "normal" },
  5357: { label: "Windows WSD", risk: "normal" },
  135: { label: "Windows RPC", risk: "normal" },
  22: { label: "SSH Remote", risk: "warn" },
  53: { label: "DNS / Router", risk: "normal" },
  5555: { label: "Android ADB", risk: "warn" },
  6668: { label: "Tuya Smart IoT", risk: "normal" },
  1400: { label: "Sonos Audio", risk: "normal" },
};

export function decodePort(port) {
  const p = Number(port);
  return PORT_LABELS[p] || { label: `TCP ${p}`, risk: "normal" };
}

export function formatBearing(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n) || n < 0) return "—";
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const idx = Math.round((((n % 360) + 360) % 360) / 45) % 8;
  const padded = String(Math.round(((n % 360) + 360) % 360)).padStart(3, "0");
  return `${dirs[idx]} ${padded}°`;
}

// On iOS, ALL readings come strictly from real native hardware APIs.
// In desktop browsers, a realistic simulator supports interactive preview & QA.
function createWebPreviewSensors() {
  const listeners = new Map();
  let bleTimer = null;
  let wifiTimer = null;
  let emfTimer = null;
  let opticGlintTimer = null;
  let tick = 0;
  let emfZeroShift = 0;
  let lastRawAnom = 0;

  const mockBle = [
    { id: "BLE-AIRPODS-01", name: "AirPods Pro", brand: "Apple", hint: "audio", modelHint: "AirPods / Beats", companyHex: "0x004C", rssi: -47, txPower: -58, connectable: true, services: ["180F", "180A"], packets: 12 },
    { id: "BLE-WATCH-02", name: "Apple Watch S10", brand: "Apple", hint: "watch", modelHint: "Apple Device", companyHex: "0x004C", rssi: -61, connectable: true, services: ["180D", "180F"], packets: 9 },
    { id: "BLE-TILE-03", name: "Keys Tracker", brand: "Tile", hint: "tracker", modelHint: "Tile Tracker", companyHex: "0x02D5", rssi: -68, connectable: false, services: ["FEED"], packets: 14 },
    { id: "BLE-SONY-04", name: "WH-1000XM5", brand: "Sony", hint: "audio", modelHint: "Sony Audio", companyHex: "0x012D", rssi: -75, connectable: true, services: ["180F"], packets: 6 },
    { id: "BLE-AIRTAG-05", name: "", brand: "Apple", hint: "tracker", modelHint: "Find My / AirTag", companyHex: "0x004C", rssi: -58, connectable: false, services: [], packets: 19 },
    { id: "BLE-GARMIN-06", name: "Forerunner 265", brand: "Garmin", hint: "watch", modelHint: "Garmin Watch", companyHex: "0x0087", rssi: -83, connectable: true, services: ["180D"], packets: 4 },
    { id: "BLE-MAC-07", name: "MacBook Pro", brand: "Apple", hint: "device", modelHint: "Apple Device", companyHex: "0x004C", rssi: -54, connectable: true, services: [], packets: 11 },
    { id: "BLE-ANON-08", name: "", brand: "", hint: "device", modelHint: "", companyHex: "0x0059", rssi: -88, connectable: false, services: [], packets: 3 },
  ];

  const mockWifi = [
    { id: "lan|192.168.1.42", name: "iPhone 16 Pro", ip: "192.168.1.42", hostname: "iPhone 16 Pro", banner: "iOS 18.4", serviceType: "This Device", ports: [], rttMs: 0, category: "self", source: "local" },
    { id: "lan|192.168.1.1", name: "Wi-Fi Router (192.168.1.1)", ip: "192.168.1.1", hostname: "router.asus", banner: "ASUSWRT-Merlin", serviceType: ":53 :80 :443", ports: [53, 80, 443], rttMs: 2, category: "router", source: "lan" },
    { id: "lan|192.168.1.24", name: "Hallway Cam", ip: "192.168.1.24", hostname: "ipcam-hall", banner: "Hikvision-Webs", serviceType: "_rtsp._tcp · :80 :554 :8000", ports: [80, 554, 8000], rttMs: 6, category: "camera", source: "lan" },
    { id: "lan|192.168.1.15", name: "Living Room Apple TV", ip: "192.168.1.15", hostname: "Apple-TV", banner: "AirTunes/770.8", serviceType: "_airplay._tcp · :5000 :7000", ports: [5000, 7000], rttMs: 4, category: "media", source: "lan" },
    { id: "lan|192.168.1.33", name: "WORKSTATION-PRO", ip: "192.168.1.33", hostname: "WORKSTATION-PRO", banner: "", serviceType: ":445 :5357", ports: [445, 5357], rttMs: 3, category: "computer", source: "lan" },
    { id: "lan|192.168.1.18", name: "iPhone / iPad (192.168.1.18)", ip: "192.168.1.18", hostname: "", banner: "", serviceType: ":62078", ports: [62078], rttMs: 11, category: "apple", source: "lan" },
    { id: "lan|192.168.1.29", name: "Studio HomePod Mini", ip: "192.168.1.29", hostname: "HomePod-Studio", banner: "", serviceType: "_raop._tcp · :7000", ports: [7000], rttMs: 5, category: "speaker", source: "lan" },
    { id: "lan|192.168.1.51", name: "HP LaserJet M404", ip: "192.168.1.51", hostname: "NPI44B2A1", banner: "HP-ChaiSOE/1.0", serviceType: "_ipp._tcp · :80 :631 :9100", ports: [80, 631, 9100], rttMs: 8, category: "printer", source: "lan" },
    { id: "lan|192.168.1.60", name: "Philips Hue Bridge", ip: "192.168.1.60", hostname: "Philips-hue", banner: "nginx", serviceType: "_hap._tcp · :80 :443", ports: [80, 443], rttMs: 4, category: "smart", source: "lan" },
  ];

  function emit(name, data) {
    for (const fn of listeners.get(name) || []) fn(data);
  }

  return {
    async addListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return { remove: () => listeners.get(name)?.delete(fn) };
    },
    async getBluetoothState() {
      return { state: "poweredOn", scanning: !!bleTimer };
    },
    async startBluetoothScan() {
      if (bleTimer) return { state: "poweredOn", scanning: true };
      emit("bleState", { state: "poweredOn", scanning: true });
      const push = () => {
        tick++;
        const now = Date.now();
        const devices = mockBle.map((d, idx) => {
          const wave = Math.round(Math.sin(tick * 0.28 + idx * 1.3) * 8 + (Math.random() - 0.5) * 2);
          return {
            ...d,
            packets: d.packets + tick * 2,
            rssi: Math.max(-99, Math.min(-35, d.rssi + wave)),
            seenAt: now,
          };
        });
        emit("bleBatch", { devices });
      };
      push();
      bleTimer = setInterval(push, 420);
      return { state: "poweredOn", scanning: true };
    },
    async stopBluetoothScan() {
      clearInterval(bleTimer);
      bleTimer = null;
      emit("bleState", { state: "poweredOn", scanning: false });
      return { scanning: false };
    },
    async startWifiScan() {
      clearInterval(wifiTimer);
      emit("wifiStatus", { onWifi: true, localIp: "192.168.1.42", subnet: "192.168.1.0/24" });
      let step = 0;
      const push = () => {
        step++;
        const pct = Math.min(100, step * 14);
        const count = Math.min(mockWifi.length, Math.max(2, step + 1));
        const now = Date.now();
        emit("wifiProgress", { progress: pct });
        emit("wifiDevices", {
          devices: mockWifi.slice(0, count).map((d) => ({ ...d, seenAt: now })),
        });
        if (pct >= 100) {
          clearInterval(wifiTimer);
          wifiTimer = null;
        }
      };
      push();
      wifiTimer = setInterval(push, 220);
      return { scanning: true, localIp: "192.168.1.42", subnet: "192.168.1.0/24" };
    },
    async stopWifiScan() {
      clearInterval(wifiTimer);
      wifiTimer = null;
      return { scanning: false };
    },
    async pingHost({ ip }) {
      await new Promise((r) => setTimeout(r, 380));
      const base = ip === "192.168.1.1" ? 2 : 5;
      const samples = [base, base + 1, base, base + 2];
      return {
        ip,
        sent: 4,
        received: 4,
        samples,
        minMs: Math.min(...samples),
        avgMs: Math.round(samples.reduce((a, b) => a + b, 0) / samples.length),
        maxMs: Math.max(...samples),
      };
    },
    async startMagnetometer() {
      clearInterval(emfTimer);
      emfZeroShift = 0;
      let phase = 0;
      let bootTicks = 0;
      const baseAmbient = 46.4;
      emfTimer = setInterval(() => {
        bootTicks++;
        if (bootTicks <= 3) {
          emit("emfSample", {
            total: baseAmbient,
            baseline: baseAmbient,
            anomaly: 0,
            level: 0,
            accuracy: "high",
            calibrating: true,
            movingFast: false,
          });
          return;
        }
        phase += 0.14;
        // Realistic clean room (0.0 uT) with occasional localized magnet/electronics sweep
        const spike = Math.sin(phase * 0.24) > 0.72 ? 42 * Math.abs(Math.sin(phase * 1.15)) : 0;
        lastRawAnom = +Math.max(0, spike).toFixed(1);
        const anomaly = +Math.max(0, lastRawAnom - emfZeroShift).toFixed(1);
        const total = +(baseAmbient + anomaly + Math.sin(phase * 0.5) * 0.4).toFixed(1);
        const level = anomaly < 1 ? 0 : Math.min(100, Math.round(100 * (1 - Math.exp(-anomaly / 32))));
        emit("emfSample", {
          total,
          baseline: baseAmbient,
          anomaly,
          level,
          accuracy: "high",
          calibrating: false,
          movingFast: false,
        });
      }, 90);
      return { available: true };
    },
    async zeroMagnetometer() {
      emfZeroShift = lastRawAnom;
      return { zeroed: true };
    },
    async stopMagnetometer() {
      clearInterval(emfTimer);
      emfTimer = null;
      return { running: false };
    },
    async startOpticCamera() {
      clearInterval(opticGlintTimer);
      let gTick = 0;
      opticGlintTimer = setInterval(() => {
        gTick++;
        if (gTick % 2 === 0) {
          emit("opticGlints", {
            glints: [
              { x: +(0.61 + Math.sin(gTick * 0.4) * 0.015).toFixed(3), y: +(0.37 + Math.cos(gTick * 0.3) * 0.012).toFixed(3), strength: 89 },
            ],
          });
        }
      }, 320);
      return { started: true, hasTorch: true };
    },
    async stopOpticCamera() {
      clearInterval(opticGlintTimer);
      opticGlintTimer = null;
      return { stopped: true };
    },
    async updateOpticLayout() {},
    async setOpticFilter({ filter }) {
      return { filter };
    },
    async setOpticZoom({ zoom }) {
      return { zoom };
    },
    async setOpticFocus() {},
    async setTorch({ on, mode }) {
      const m = mode || (on ? "high" : "off");
      return { supported: true, on: m !== "off", mode: m };
    },
    async pulseHaptic() {},
    async openSettings() {},
    async requestReview() {},
    async getPendingRoute() {
      try {
        const params = new URLSearchParams(window.location.search);
        return { route: (params.get("route") || "").trim().toLowerCase() };
      } catch {
        return { route: "" };
      }
    },
  };
}

export const sensors = isNative ? NativeSensors : createWebPreviewSensors();

export function rssiToProximity(rssi) {
  const clamped = Math.max(-98, Math.min(-38, Number(rssi) || -98));
  return Math.round(((clamped + 98) / 60) * 100);
}

// Log-distance path-loss model for human-readable meter estimate
export function estimateMeters(rssi, txPower = null) {
  const ref = typeof txPower === "number" && txPower >= -80 && txPower <= -40 ? txPower : -57;
  const n = 2.4;
  const dist = Math.pow(10, (ref - rssi) / (10 * n));
  if (dist < 0.4) return "< 0.4 m";
  if (dist < 10) return `~${dist.toFixed(1)} m`;
  return "10 m+";
}

export function proximityZone(pct) {
  if (pct >= 80) return { key: "zoneImmediate", tone: "hot" };
  if (pct >= 58) return { key: "zoneNear", tone: "warm" };
  if (pct >= 32) return { key: "zoneMid", tone: "mid" };
  return { key: "zoneFar", tone: "cold" };
}

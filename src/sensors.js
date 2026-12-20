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

// On iOS, ALL readings come strictly from real native hardware APIs.
// In desktop browsers, a realistic simulator supports interactive preview & QA.
function createWebPreviewSensors() {
  const listeners = new Map();
  let bleTimer = null;
  let wifiTimer = null;
  let emfTimer = null;
  let tick = 0;

  const mockBle = [
    { id: "BLE-AIRPODS-01", name: "AirPods Pro", brand: "Apple", hint: "audio", modelHint: "AirPods / Beats", rssi: -49, txPower: -58, connectable: true, services: ["180F", "180A"] },
    { id: "BLE-WATCH-02", name: "Apple Watch S10", brand: "Apple", hint: "watch", modelHint: "Apple Device", rssi: -62, connectable: true, services: ["180D", "180F"] },
    { id: "BLE-TILE-03", name: "Keys Tracker", brand: "Tile", hint: "tracker", modelHint: "Tile Tracker", rssi: -69, connectable: false, services: ["FEED"] },
    { id: "BLE-SONY-04", name: "WH-1000XM5", brand: "Sony", hint: "audio", modelHint: "Sony Audio", rssi: -76, connectable: true, services: ["180F"] },
    { id: "BLE-AIRTAG-05", name: "", brand: "Apple", hint: "tracker", modelHint: "Find My / AirTag", rssi: -59, connectable: false, services: [] },
    { id: "BLE-GARMIN-06", name: "Forerunner 265", brand: "Garmin", hint: "watch", modelHint: "Garmin Watch", rssi: -84, connectable: true, services: ["180D"] },
    { id: "BLE-MAC-07", name: "MacBook Pro", brand: "Apple", hint: "device", modelHint: "Apple Device", rssi: -55, connectable: true, services: [] },
  ];

  const mockWifi = [
    { id: "lan|192.168.1.1", name: "Wi-Fi Router (192.168.1.1)", ip: "192.168.1.1", serviceType: ":80 :443", ports: [80, 443], category: "router", source: "lan" },
    { id: "lan|192.168.1.24", name: "RTSP Stream (192.168.1.24)", ip: "192.168.1.24", serviceType: ":554 :80", ports: [80, 554], category: "camera", source: "lan" },
    { id: "mdns|Living Room TV|_airplay._tcp", name: "Living Room Apple TV", ip: "", serviceType: "_airplay._tcp", ports: [], category: "media", source: "bonjour" },
    { id: "lan|192.168.1.18", name: "iPhone / iPad (192.168.1.18)", ip: "192.168.1.18", serviceType: ":62078", ports: [62078], category: "apple", source: "lan" },
    { id: "mdns|Studio HomePod|_raop._tcp", name: "Studio HomePod Mini", ip: "", serviceType: "_raop._tcp", ports: [], category: "speaker", source: "bonjour" },
    { id: "lan|192.168.1.51", name: "Network Printer (192.168.1.51)", ip: "192.168.1.51", serviceType: ":9100 :80", ports: [80, 9100], category: "printer", source: "lan" },
    { id: "mdns|Hue Bridge|_hap._tcp", name: "Philips Hue Bridge", ip: "", serviceType: "_hap._tcp", ports: [], category: "smart", source: "bonjour" },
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
          const wave = Math.round(Math.sin(tick * 0.25 + idx * 1.3) * 8 + (Math.random() - 0.5) * 3);
          return { ...d, rssi: Math.max(-99, Math.min(-35, d.rssi + wave)), seenAt: now };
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
        const pct = Math.min(100, step * 15);
        const count = Math.min(mockWifi.length, Math.max(2, step));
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
      wifiTimer = setInterval(push, 260);
      return { scanning: true, localIp: "192.168.1.42", subnet: "192.168.1.0/24" };
    },
    async stopWifiScan() {
      clearInterval(wifiTimer);
      wifiTimer = null;
      return { scanning: false };
    },
    async startMagnetometer() {
      clearInterval(emfTimer);
      let phase = 0;
      emfTimer = setInterval(() => {
        phase += 0.18;
        const spike = Math.sin(phase * 0.25) > 0.78 ? 46 * Math.abs(Math.sin(phase * 1.4)) : 0;
        const x = +(18 + Math.sin(phase) * 3.1 + spike * 0.55).toFixed(1);
        const y = +(-26 + Math.cos(phase * 0.8) * 2.7 + spike * 0.45).toFixed(1);
        const z = +(32 + Math.sin(phase * 0.5) * 2.0 + spike * 0.55).toFixed(1);
        const total = +Math.hypot(x, y, z).toFixed(1);
        emit("emfSample", { x, y, z, total });
      }, 90);
      return { available: true };
    },
    async stopMagnetometer() {
      clearInterval(emfTimer);
      emfTimer = null;
      return { running: false };
    },
    async setTorch({ on }) {
      return { supported: true, on: !!on };
    },
    async pulseHaptic() {},
    async openSettings() {},
    async requestReview() {},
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

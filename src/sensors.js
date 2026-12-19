import { Capacitor, registerPlugin } from "@capacitor/core";

const NativeSensors = registerPlugin("PingRadarSensors");
export const isNative = Capacitor.isNativePlatform();

// On iOS, ALL readings come strictly from real native CoreBluetooth, NWBrowser,
// CoreMotion, and AVFoundation hardware APIs. In desktop web browsers, a clean
// preview simulator lets developers test UI flows interactively.
function createWebPreviewSensors() {
  const listeners = new Map();
  let bleTimer = null;
  let wifiTimer = null;
  let emfTimer = null;
  let tick = 0;

  const mockBle = [
    { id: "BLE-AIRPODS-01", name: "AirPods Pro", brand: "Apple", hint: "audio", rssi: -52, connectable: true, services: ["180F"] },
    { id: "BLE-WATCH-02", name: "Apple Watch S10", brand: "Apple", hint: "watch", rssi: -64, connectable: true, services: ["180D"] },
    { id: "BLE-TILE-03", name: "Keys Tracker", brand: "Tile", hint: "tracker", rssi: -71, connectable: false, services: ["FEED"] },
    { id: "BLE-SONY-04", name: "WH-1000XM5", brand: "Sony", hint: "audio", rssi: -78, connectable: true, services: [] },
    { id: "BLE-AIRTAG-05", name: "", brand: "Apple", hint: "tracker", rssi: -61, connectable: false, services: [] },
    { id: "BLE-GARMIN-06", name: "Forerunner 265", brand: "Garmin", hint: "watch", rssi: -85, connectable: true, services: [] },
    { id: "BLE-MAC-07", name: "MacBook Pro", brand: "Apple", hint: "device", rssi: -57, connectable: true, services: [] },
  ];

  const mockWifi = [
    { id: "Living Room TV|_airplay._tcp", name: "Living Room Apple TV", serviceType: "_airplay._tcp", category: "media", domain: "local." },
    { id: "Studio HomePod|_raop._tcp", name: "Studio HomePod Mini", serviceType: "_raop._tcp", category: "speaker", domain: "local." },
    { id: "Front Door Cam|_rtsp._tcp", name: "Porch RTSP Camera", serviceType: "_rtsp._tcp", category: "camera", domain: "local." },
    { id: "Brother Laser|_ipp._tcp", name: "Brother HL-L2350DW", serviceType: "_ipp._tcp", category: "printer", domain: "local." },
    { id: "Hue Bridge|_hap._tcp", name: "Philips Hue Bridge", serviceType: "_hap._tcp", category: "smart", domain: "local." },
    { id: "Mac Studio|_smb._tcp", name: "Studio Workstation", serviceType: "_smb._tcp", category: "computer", domain: "local." },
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
          const wave = Math.round(Math.sin(tick * 0.28 + idx * 1.3) * 9 + (Math.random() - 0.5) * 4);
          return { ...d, rssi: Math.max(-99, Math.min(-34, d.rssi + wave)), seenAt: now };
        });
        emit("bleBatch", { devices });
      };
      push();
      bleTimer = setInterval(push, 450);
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
      emit("wifiStatus", { onWifi: true });
      let count = 2;
      const emitList = () => {
        const now = Date.now();
        emit("wifiDevices", {
          devices: mockWifi.slice(0, count).map((d) => ({ ...d, seenAt: now })),
        });
        if (count < mockWifi.length) count++;
      };
      emitList();
      wifiTimer = setInterval(emitList, 700);
      return { scanning: true };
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
        const spike = Math.sin(phase * 0.25) > 0.78 ? 52 * Math.abs(Math.sin(phase * 1.4)) : 0;
        const x = +(18 + Math.sin(phase) * 3.2 + spike * 0.6).toFixed(1);
        const y = +(-26 + Math.cos(phase * 0.8) * 2.8 + spike * 0.5).toFixed(1);
        const z = +(32 + Math.sin(phase * 0.5) * 2.1 + spike * 0.6).toFixed(1);
        const total = +Math.hypot(x, y, z).toFixed(1);
        emit("emfSample", { x, y, z, total });
      }, 95);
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
  };
}

export const sensors = isNative ? NativeSensors : createWebPreviewSensors();

// RSSI (-98 dBm far -> -38 dBm touching) mapped cleanly to 0..100 proximity score
export function rssiToProximity(rssi) {
  const clamped = Math.max(-98, Math.min(-38, Number(rssi) || -98));
  return Math.round(((clamped + 98) / 60) * 100);
}

export function proximityZone(pct) {
  if (pct >= 80) return { key: "zoneImmediate", dist: "distImmediate", tone: "hot" };
  if (pct >= 58) return { key: "zoneNear", dist: "distNear", tone: "warm" };
  if (pct >= 32) return { key: "zoneMid", dist: "distMid", tone: "mid" };
  return { key: "zoneFar", dist: "distFar", tone: "cold" };
}

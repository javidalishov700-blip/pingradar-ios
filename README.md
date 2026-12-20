# PingRadar — Bluetooth & Device Finder (iOS)

Native-sensor iOS utility built with **Capacitor 9 (SPM) + Swift** (`CoreBluetooth`, `Network` LAN IP + Bonjour `NWBrowser`, `CoreMotion`, `AVFoundation`, `StoreKit 2`) and **Google AdMob** (Rewarded 20-min Pass + Interstitial + Banner + UMP).

## Core Capabilities
- **Bluetooth Proximity Radar (`CoreBluetooth`):** Real-time BLE RSSI scanner with 30+ brand & Apple Continuity decoding (AirPods, AirTag/Find My, Watch, Sony, Bose, JBL, Garmin, Tile, Samsung, Xiaomi), calibrated meter range estimate, GATT service decoder, saved "My Devices" watchlist with inline rename & out-of-range memory, and Hot/Cold Proximity Dial with dynamic haptics & Web Audio sonar.
- **Local Network IP + Bonjour Scanner (`Network` + `Darwin`):** Combines concurrent local `/24` LAN IP/port discovery (Routers, RTSP Cameras `:554`, iPhones `:62078`, Printers `:9100`, Computers/NAS `:445/:22`) with Bonjour mDNS discovery and live scan progress.
- **Magnetic Field / EMF Oscilloscope (`CoreMotion`):** Real-time 3-axis microtesla (µT) gauge, scrolling waveform, Peak Hold, and Zero Baseline calibration.
- **Optical Check (`AVFoundation`):** Rear camera viewfinder with Crimson/Contrast/Night filters, 1×/2×/3× zoom, and steady/pulse flashlight mode.
- **Guided Room Check:** Live multi-sensor telemetry summary across Wi-Fi, RTSP, Bluetooth, and EMF.
- **StoreKit 2 + AdMob Hybrid:** Weekly (`app.pingradar.mobile.pro.weekly`), Monthly (`app.pingradar.mobile.pro.monthly`), and Yearly (`app.pingradar.mobile.pro.yearly`) plans with dynamic 3-day free trial detection & auto-computed savings %, plus a free 20-minute Rewarded Video pass.
- **6 Languages:** English, Turkish, German, Spanish, Japanese, Russian.

See [`APP_STORE_LAUNCH.md`](./APP_STORE_LAUNCH.md) for the complete TestFlight, App Store Connect, ASO, and AdMob checklist.

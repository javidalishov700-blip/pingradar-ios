# PingRadar — Bluetooth & Device Finder (iOS)

Native-sensor iOS utility built with **Capacitor 9 (SPM) + Swift** (`CoreBluetooth`, `Network.NWBrowser`, `CoreMotion`, `AVFoundation`, `StoreKit 2`) and **Google AdMob** (Rewarded 20-min Pass + Interstitial + Banner + UMP).

## Features
- **Bluetooth Proximity Radar (`CoreBluetooth`):** Real-time BLE RSSI scanner with brand/device-type detection (Apple AirPods/AirTag/Watch, Sony, Bose, Garmin, Tile, Samsung, Xiaomi), live radar scope, saved devices, and Hot/Cold Proximity Dial with dynamic haptics & Web Audio sonar pings.
- **Local Network Scanner (`NWBrowser`):** Discovers Bonjour devices on your current Wi-Fi network (AirPlay, Chromecast, Printers, HomeKit, Computers, and RTSP Video/Camera endpoints).
- **Magnetic Field / EMF Oscilloscope (`CoreMotion`):** Real-time 3-axis microtesla (µT) gauge, scrolling waveform, and baseline zeroing.
- **Optical Reflection Helper (`AVFoundation`):** Rear camera preview with high-contrast optical filters and native iOS flashlight toggle.
- **Hybrid Monetization:** Rewarded Video unlocks a free 20-minute Full Radar Pass; StoreKit 2 Weekly (`app.pingradar.mobile.pro.weekly`) & Yearly (`app.pingradar.mobile.pro.yearly`) Pro subscriptions remove all ads.
- **6 Languages:** English, Turkish, German, Spanish, Japanese, Russian.

## Before App Store Submission
1. **App Store Connect:** Create app with Bundle ID `app.pingradar.mobile` and add auto-renewable subscriptions:
   - `app.pingradar.mobile.pro.weekly` (1 Week)
   - `app.pingradar.mobile.pro.yearly` (1 Year)
2. **AdMob:** Add `PingRadar (iOS)` in AdMob, create 1 Banner, 1 Interstitial, and 1 Rewarded unit, then replace test IDs in:
   - `ios/App/App/Info.plist` (`GADApplicationIdentifier`)
   - `src/ad-config.js` (`bannerId`, `interstitialId`, `rewardedId`)
3. **GitHub Pages:** Enable GitHub Pages from branch `main`, folder `/docs` so Support (`/`), Privacy (`/privacy.html`), and `/app-ads.txt` go live.
4. **Codemagic:** Connect `javidalishov700-blip/pingradar-ios` and run `ios-check` or `ios-testflight`.

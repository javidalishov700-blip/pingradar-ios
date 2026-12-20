# PingRadar — TestFlight & App Store Launch Kit

## 1. Bundle ID & Subscriptions (App Store Connect)
- **Bundle ID:** `app.pingradar.mobile`
- **Category:** Utilities (Secondary: Productivity)
- **Support URL:** `https://javidalishov700-blip.github.io/pingradar-ios/`
- **Privacy Policy URL:** `https://javidalishov700-blip.github.io/pingradar-ios/privacy.html`

Create one Subscription Group (e.g. **PingRadar Pro**) with these 3 Auto-Renewable Subscriptions:

| Plan | Product ID | Duration | Suggested US Price | Introductory Offer |
|---|---|---|---|---|
| **Yearly** | `app.pingradar.mobile.pro.yearly` | 1 Year | `$24.99` | **3-Day Free Trial** |
| **Monthly** | `app.pingradar.mobile.pro.monthly` | 1 Month | `$6.99` | **3-Day Free Trial** |
| **Weekly** | `app.pingradar.mobile.pro.weekly` | 1 Week | `$2.99` | None (impulse option) |

> **Apple Guideline 3.1.2 Compliance:** PingRadar reads `product.subscription.introductoryOffer` and `isEligibleForIntroOffer` dynamically from StoreKit 2, and calculates `"Save X%"` automatically from live StoreKit prices. You never need to edit code when changing prices or trial duration in App Store Connect.

---

## 2. ASO Store Listing (Copy & Paste)

### English (US — Primary Tier-1 Market)
- **App Name (27/30):** `PingRadar: Bluetooth Finder`
- **Subtitle (25/30):** `Find Earbuds, Wi-Fi & EMF`
- **Keywords (96/100):** `bluetooth,finder,airpods,lost,earbuds,device,tracker,radar,wifi,network,scanner,emf,signal,meter`
- **Description:**
```text
Locate misplaced Bluetooth earbuds, smartwatches, and trackers—and inspect your local Wi-Fi network and magnetic fields—directly on your iPhone with zero cloud uploads.

BLUETOOTH PROXIMITY RADAR
• Live BLE signal scanner with brand detection (Apple AirPods, Watch, AirTag/Find My, Sony, Bose, JBL, Garmin, Tile, Samsung, Xiaomi, and more).
• Hot/Cold Proximity Dial with calibrated meter estimation, live signal sparkline, audio sonar pings, and dynamic haptic pulses that accelerate as you get closer.
• Save and rename your personal gadgets in "My Devices" to track them anytime.

LOCAL WI-FI NETWORK SCANNER
• Combines active local IP subnet discovery and Bonjour mDNS to find routers, Apple devices, smart TVs, printers, computers, and RTSP video endpoints on your current Wi-Fi.

MAGNETIC FIELD (EMF) OSCILLOSCOPE
• Real-time 3-axis magnetometer readout in microtesla (µT) with live waveform graph, Peak Hold, and one-tap Zero Baseline calibration.

OPTICAL REFLECTION CHECK & ROOM CHECK
• Rear camera viewfinder with Crimson, Contrast, and Night filters, 1×/2×/3× zoom, and steady/pulse flashlight toggle.
• Room Check summarizes live Wi-Fi, RTSP, Bluetooth, and EMF measurements in one place.

PRIVACY FIRST
All sensor measurements stay strictly on your device. No accounts or login required.

Optional PingRadar Pro subscriptions remove all ads and unlock unlimited scans, or unlock a free 20-minute full pass by watching a short video.
```

### Turkish (TR)
- **App Name:** `PingRadar: Bluetooth Bulucu`
- **Subtitle:** `Kulaklık, Wi-Fi & EMF Radarı`
- **Keywords:** `bluetooth,bulucu,airpods,kulaklık,kayıp,cihaz,radar,wifi,ağ,tarayıcı,emf,manyetik,sinyal,takip`

---

## 3. Pre-Filled App Review Notes (Prevents Guideline 2.1 Delays)
Paste this directly into **App Store Connect → App Review Information → Notes**:

```text
Hello App Review Team,

Thank you for reviewing PingRadar. Below are full details for testing on a physical iPhone:

1. Core Purpose & Target Audience:
PingRadar is an on-device hardware diagnostic and device-finder utility for everyday iPhone users and travelers. It uses native iOS sensors (CoreBluetooth, Network.NWBrowser + local LAN probe, CoreMotion magnetometer, and AVFoundation camera/torch) to locate misplaced Bluetooth earbuds/watches/accessories, inspect devices connected to the user's current Wi-Fi network, measure 3-axis ambient magnetic fields (µT), and provide a high-contrast optical reflection viewfinder.

2. Setup & Testing Instructions:
- No login or account is required.
- Launch on a physical iPhone (iOS 16+) with Bluetooth enabled: nearby BLE devices appear immediately with live RSSI. Tap any device to open the Proximity Radar with haptics and sonar pings.
- Open the Wi-Fi tab (connected to Wi-Fi with Local Network permission allowed) and tap "Scan Network" to discover Bonjour services and active LAN hosts.
- Open the EMF tab to view live 3-axis magnetometer readings (µT) and tap "Zero Baseline".
- Open the Optic tab to test rear camera contrast filters, zoom, and flashlight/pulse control.
- Tap "Room Check" in the top bar for a live multi-sensor summary.
- Tap "Pro" in the top bar to view the Weekly, Monthly, and Yearly auto-renewable subscriptions (with dynamic StoreKit 2 introductory trial display) and Restore Purchases.

3. External Services & Privacy:
- Apple StoreKit 2: Subscription billing, introductory offer eligibility, and restoration.
- Google AdMob with Google UMP: Non-personalized banners, interstitials, and optional rewarded video (unlocks a 20-minute free pass).
- No custom backend servers, no user accounts, no cloud uploads, no AI APIs.

4. Regional Differences:
Identical functionality worldwide; Google UMP ad-consent prompt appears where legally required (EEA/UK/CH).

5. In-App Purchases:
Three auto-renewable plans in one subscription group (app.pingradar.mobile.pro.weekly, .monthly, .yearly) remove all ads and unlock unlimited Proximity Radar, Wi-Fi LAN Scan, and Room Check sessions.
```

---

## 4. Production AdMob Swap (Before App Store Release)
Currently configured with Google's official iOS test ad units so TestFlight immediately displays test ads cleanly. Before App Store release:
1. In AdMob, click **Add app → iOS → PingRadar** and create 3 ad units (Banner, Interstitial, Rewarded).
2. Replace the test App ID in `ios/App/App/Info.plist` (`GADApplicationIdentifier`).
3. Replace the 3 test unit IDs in `src/ad-config.js`.
4. Commit & run Codemagic `ios-testflight`.
5. Once live on the App Store, click **Add store** in AdMob (`docs/app-ads.txt` is already published on GitHub Pages).

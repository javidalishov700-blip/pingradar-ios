import AppIntents

/// Exposes PingRadar's 5 instant actions automatically in Spotlight search,
/// the Apple Shortcuts app, Siri, and iPhone Action Button on iOS 17+.
@available(iOS 17.0, *)
struct PingRadarShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenRoomCheckIntent(),
            phrases: [
                "Run Room Check in \(.applicationName)",
                "Room Check with \(.applicationName)"
            ],
            shortTitle: "Room Check",
            systemImageName: "checkmark.shield.fill"
        )
        AppShortcut(
            intent: OpenOpticCheckIntent(),
            phrases: [
                "Open Optical Check in \(.applicationName)",
                "Start Camera Check in \(.applicationName)"
            ],
            shortTitle: "Optical Check",
            systemImageName: "camera.viewfinder"
        )
        AppShortcut(
            intent: OpenWifiScanIntent(),
            phrases: [
                "Scan Wi-Fi in \(.applicationName)",
                "Check Wi-Fi devices with \(.applicationName)"
            ],
            shortTitle: "Wi-Fi Scan",
            systemImageName: "wifi"
        )
        AppShortcut(
            intent: OpenBluetoothRadarIntent(),
            phrases: [
                "Scan Bluetooth in \(.applicationName)",
                "Find lost device with \(.applicationName)"
            ],
            shortTitle: "Bluetooth Radar",
            systemImageName: "dot.radiowaves.left.and.right"
        )
        AppShortcut(
            intent: OpenEmfDetectorIntent(),
            phrases: [
                "Open EMF Detector in \(.applicationName)",
                "Check magnetic field in \(.applicationName)"
            ],
            shortTitle: "EMF Detector",
            systemImageName: "waveform.path.ecg"
        )
    }
}

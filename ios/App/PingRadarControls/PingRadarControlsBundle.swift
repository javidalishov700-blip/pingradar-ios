import WidgetKit
import SwiftUI
import AppIntents

private let radarEmerald = Color(red: 16.0 / 255.0, green: 217.0 / 255.0, blue: 139.0 / 255.0)

@main
struct PingRadarControlsBundle: WidgetBundle {
    var body: some Widget {
        PingRadarRoomCheckControl()
        PingRadarOpticControl()
        PingRadarWifiControl()
        PingRadarBluetoothControl()
        PingRadarEmfControl()
    }
}

struct PingRadarRoomCheckControl: ControlWidget {
    static let kind: String = "app.pingradar.mobile.control.audit"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenRoomCheckIntent()) {
                Label("Room Check", systemImage: "checkmark.shield.fill")
            }
            .tint(radarEmerald)
        }
        .displayName("Room Check")
        .description("Run a quick Wi-Fi, Bluetooth, and EMF room sweep.")
    }
}

struct PingRadarOpticControl: ControlWidget {
    static let kind: String = "app.pingradar.mobile.control.optic"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenOpticCheckIntent()) {
                Label("Optical Check", systemImage: "camera.viewfinder")
            }
            .tint(radarEmerald)
        }
        .displayName("Optical Check")
        .description("Launch the high-contrast optical camera & glare detector.")
    }
}

struct PingRadarWifiControl: ControlWidget {
    static let kind: String = "app.pingradar.mobile.control.wifi"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenWifiScanIntent()) {
                Label("Wi-Fi Scan", systemImage: "wifi")
            }
            .tint(radarEmerald)
        }
        .displayName("Wi-Fi Scanner")
        .description("Scan all active devices connected to your Wi-Fi network.")
    }
}

struct PingRadarBluetoothControl: ControlWidget {
    static let kind: String = "app.pingradar.mobile.control.ble"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenBluetoothRadarIntent()) {
                Label("Bluetooth Radar", systemImage: "dot.radiowaves.left.and.right")
            }
            .tint(radarEmerald)
        }
        .displayName("Bluetooth Radar")
        .description("Locate nearby earbuds, watches, trackers, and BLE signals.")
    }
}

struct PingRadarEmfControl: ControlWidget {
    static let kind: String = "app.pingradar.mobile.control.emf"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenEmfDetectorIntent()) {
                Label("EMF Detector", systemImage: "waveform.path.ecg")
            }
            .tint(radarEmerald)
        }
        .displayName("EMF Detector")
        .description("Measure magnetic anomalies with tilt-stabilized EMF radar.")
    }
}

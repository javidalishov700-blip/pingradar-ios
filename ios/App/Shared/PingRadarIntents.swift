import Foundation
import AppIntents

/// Thread-safe launch router bridging Control Center controls, App Shortcuts,
/// Home Screen quick actions, and URL schemes into the Capacitor WebView.
public final class PingRadarLaunchRouter: @unchecked Sendable {
    public static let shared = PingRadarLaunchRouter()
    public static let routeNotification = Notification.Name("app.pingradar.openRoute")

    private let lock = NSLock()
    private var pendingRoute: String?

    private init() {}

    public func enqueue(route: String) {
        let clean = route.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !clean.isEmpty else { return }
        lock.lock()
        pendingRoute = clean
        lock.unlock()
        NotificationCenter.default.post(
            name: Self.routeNotification,
            object: nil,
            userInfo: ["route": clean]
        )
    }

    public func consumePendingRoute() -> String? {
        lock.lock()
        let current = pendingRoute
        pendingRoute = nil
        lock.unlock()
        return current
    }
}

// MARK: - Shared App Intents (Compiled into BOTH App & PingRadarControls targets)

public struct OpenRoomCheckIntent: AppIntent {
    public static let title: LocalizedStringResource = "Room Check"
    public static let description = IntentDescription("Run a live Wi-Fi, Bluetooth, and EMF check in PingRadar.")
    public static let openAppWhenRun: Bool = true
    public static let isDiscoverable: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        PingRadarLaunchRouter.shared.enqueue(route: "audit")
        return .result()
    }
}

public struct OpenOpticCheckIntent: AppIntent {
    public static let title: LocalizedStringResource = "Optical Check"
    public static let description = IntentDescription("Open PingRadar's high-contrast optical camera and flashlight.")
    public static let openAppWhenRun: Bool = true
    public static let isDiscoverable: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        PingRadarLaunchRouter.shared.enqueue(route: "optic")
        return .result()
    }
}

public struct OpenWifiScanIntent: AppIntent {
    public static let title: LocalizedStringResource = "Wi-Fi Scanner"
    public static let description = IntentDescription("Scan all devices connected to your local Wi-Fi network.")
    public static let openAppWhenRun: Bool = true
    public static let isDiscoverable: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        PingRadarLaunchRouter.shared.enqueue(route: "wifi")
        return .result()
    }
}

public struct OpenBluetoothRadarIntent: AppIntent {
    public static let title: LocalizedStringResource = "Bluetooth Radar"
    public static let description = IntentDescription("Locate nearby earbuds, watches, trackers, and Bluetooth devices.")
    public static let openAppWhenRun: Bool = true
    public static let isDiscoverable: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        PingRadarLaunchRouter.shared.enqueue(route: "ble")
        return .result()
    }
}

public struct OpenEmfDetectorIntent: AppIntent {
    public static let title: LocalizedStringResource = "EMF Detector"
    public static let description = IntentDescription("Open the tilt-stabilized magnetic field detector in PingRadar.")
    public static let openAppWhenRun: Bool = true
    public static let isDiscoverable: Bool = true

    public init() {}

    @MainActor
    public func perform() async throws -> some IntentResult {
        PingRadarLaunchRouter.shared.enqueue(route: "emf")
        return .result()
    }
}

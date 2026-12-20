import UIKit
import Capacitor

class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        if let item = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem {
            Self.handleShortcut(item)
        }
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        if let item = options.shortcutItem {
            Self.handleShortcut(item)
        }
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        ApplicationDelegateProxy.shared.application(application, supportedInterfaceOrientationsFor: window)
    }

    static func handleShortcut(_ item: UIApplicationShortcutItem) {
        let route: String
        switch item.type {
        case "app.pingradar.shortcut.audit": route = "audit"
        case "app.pingradar.shortcut.optic": route = "optic"
        case "app.pingradar.shortcut.wifi": route = "wifi"
        case "app.pingradar.shortcut.emf": route = "emf"
        case "app.pingradar.shortcut.ble": route = "ble"
        default: return
        }
        PingRadarLaunchRouter.shared.enqueue(route: route)
    }
}

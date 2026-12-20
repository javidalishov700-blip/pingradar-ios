import UIKit

// SwiftUI owns the window and URL delivery (.onOpenURL).
// SceneDelegate handles UIKit-only Home Screen Quick Action callbacks.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        AppDelegate.handleShortcut(shortcutItem)
        completionHandler(true)
    }
}

import SwiftUI
import Capacitor
import AppIntents

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    init() {
        if #available(iOS 17.0, *) {
            PingRadarShortcuts.updateAppShortcutParameters()
        }
    }

    var body: some Scene {
        WindowGroup {
            ZStack {
                Color(red: 11/255, green: 15/255, blue: 20/255)
                    .ignoresSafeArea()
                CapacitorView()
                    .ignoresSafeArea()
            }
            .preferredColorScheme(.dark)
            .onOpenURL { url in
                if url.scheme?.lowercased() == "pingradar" {
                    let target = (url.host ?? url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))).lowercased()
                    if !target.isEmpty {
                        PingRadarLaunchRouter.shared.enqueue(route: target)
                    }
                }
                SceneDelegateProxy.shared.handle(openURL: url)
            }
            .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                SceneDelegateProxy.shared.handle(userActivity: activity)
            }
        }
    }
}

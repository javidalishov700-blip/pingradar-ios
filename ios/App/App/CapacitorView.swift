import SwiftUI
import UIKit
import Capacitor
import CoreBluetooth
import CoreMotion
import Network
import AVFoundation
import StoreKit

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        PingRadarController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

final class PingRadarController: CAPBridgeViewController {
    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        let bg = UIColor(red: 11/255, green: 15/255, blue: 20/255, alpha: 1)
        view.backgroundColor = bg
        webView?.isOpaque = false
        webView?.backgroundColor = bg
        webView?.scrollView.backgroundColor = bg
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(PingRadarSensorsPlugin())
        bridge?.registerPluginInstance(PingRadarStorePlugin())
    }
}

// MARK: - Native Hardware Sensors Plugin (CoreBluetooth, NWBrowser, CoreMotion, Torch, Haptics)

@objc(PingRadarSensorsPlugin)
public final class PingRadarSensorsPlugin: CAPPlugin, CAPBridgedPlugin, CBCentralManagerDelegate {
    public let identifier = "PingRadarSensorsPlugin"
    public let jsName = "PingRadarSensors"
    public let pluginMethods: [CAPPluginMethod] = [
        "getBluetoothState",
        "startBluetoothScan",
        "stopBluetoothScan",
        "startWifiScan",
        "stopWifiScan",
        "startMagnetometer",
        "stopMagnetometer",
        "setTorch",
        "pulseHaptic",
        "openSettings"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    // Bluetooth
    private let bleQueue = DispatchQueue(label: "app.pingradar.ble", qos: .userInitiated)
    private var centralManager: CBCentralManager?
    private var wantsBleScan = false
    private var isBleScanning = false
    private var pendingBleUpdates: [String: [String: Any]] = [:]
    private var bleFlushTimer: DispatchSourceTimer?

    // Local Network / Bonjour Wi-Fi Discovery
    private let netQueue = DispatchQueue(label: "app.pingradar.net", qos: .userInitiated)
    private var browsers: [NWBrowser] = []
    private var pathMonitor: NWPathMonitor?
    private var discoveredWifi: [String: [String: Any]] = [:]

    // Magnetometer (EMF)
    private let motionManager = CMMotionManager()
    private let motionQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "app.pingradar.motion"
        q.maxConcurrentOperationCount = 1
        return q
    }()

    // Haptics
    private var lightHaptic: UIImpactFeedbackGenerator?
    private var mediumHaptic: UIImpactFeedbackGenerator?
    private var heavyHaptic: UIImpactFeedbackGenerator?

    deinit {
        stopBleInternal()
        stopWifiInternal()
        motionManager.stopMagnetometerUpdates()
    }

    // MARK: - Bluetooth LE (CoreBluetooth)

    private func bleStateString(_ state: CBManagerState) -> String {
        switch state {
        case .poweredOn: return "poweredOn"
        case .poweredOff: return "poweredOff"
        case .unauthorized: return "unauthorized"
        case .unsupported: return "unsupported"
        case .resetting: return "resetting"
        default: return "unknown"
        }
    }

    private func ensureCentralManager() -> CBCentralManager {
        if let existing = centralManager { return existing }
        let mgr = CBCentralManager(
            delegate: self,
            queue: bleQueue,
            options: [CBCentralManagerOptionShowPowerAlertKey: true]
        )
        centralManager = mgr
        return mgr
    }

    @objc func getBluetoothState(_ call: CAPPluginCall) {
        bleQueue.async { [weak self] in
            guard let self else { return }
            let state = self.centralManager?.state ?? .unknown
            call.resolve(["state": self.bleStateString(state), "scanning": self.isBleScanning])
        }
    }

    @objc func startBluetoothScan(_ call: CAPPluginCall) {
        bleQueue.async { [weak self] in
            guard let self else { return }
            let mgr = self.ensureCentralManager()
            self.wantsBleScan = true
            let stateStr = self.bleStateString(mgr.state)
            if mgr.state == .poweredOn {
                self.beginBleScan(mgr)
            }
            call.resolve(["state": stateStr, "scanning": self.isBleScanning])
        }
    }

    @objc func stopBluetoothScan(_ call: CAPPluginCall) {
        bleQueue.async { [weak self] in
            self?.stopBleInternal()
            call.resolve(["scanning": false])
        }
    }

    private func beginBleScan(_ mgr: CBCentralManager) {
        if !isBleScanning {
            isBleScanning = true
            mgr.scanForPeripherals(
                withServices: nil,
                options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
            )
            startBleFlushTimer()
            notifyListeners("bleState", data: ["state": "poweredOn", "scanning": true])
        }
    }

    private func stopBleInternal() {
        wantsBleScan = false
        if isBleScanning {
            centralManager?.stopScan()
            isBleScanning = false
        }
        bleFlushTimer?.cancel()
        bleFlushTimer = nil
        pendingBleUpdates.removeAll()
    }

    private func startBleFlushTimer() {
        bleFlushTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: bleQueue)
        timer.schedule(deadline: .now() + 0.18, repeating: 0.18)
        timer.setEventHandler { [weak self] in
            guard let self, !self.pendingBleUpdates.isEmpty else { return }
            let batch = Array(self.pendingBleUpdates.values)
            self.pendingBleUpdates.removeAll()
            self.notifyListeners("bleBatch", data: ["devices": batch])
        }
        timer.resume()
        bleFlushTimer = timer
    }

    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let stateStr = bleStateString(central.state)
        if central.state == .poweredOn && wantsBleScan {
            beginBleScan(central)
        } else {
            if isBleScanning {
                isBleScanning = false
                bleFlushTimer?.cancel()
                bleFlushTimer = nil
            }
            notifyListeners("bleState", data: ["state": stateStr, "scanning": false])
        }
    }

    public func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        let rssiVal = RSSI.intValue
        guard rssiVal < 0, rssiVal >= -115 else { return }

        let id = peripheral.identifier.uuidString
        let advName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let periphName = peripheral.name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = (advName?.isEmpty == false ? advName : (periphName?.isEmpty == false ? periphName : nil)) ?? ""
        let connectable = (advertisementData[CBAdvertisementDataIsConnectable] as? NSNumber)?.boolValue ?? false
        let txPower = (advertisementData[CBAdvertisementDataTxPowerLevelKey] as? NSNumber)?.intValue

        let services = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID])?.map { $0.uuidString } ?? []
        let mfg = parseManufacturer(advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data)

        var payload: [String: Any] = [
            "id": id,
            "name": name,
            "rssi": rssiVal,
            "connectable": connectable,
            "brand": mfg.brand,
            "hint": mfg.hint,
            "services": services,
            "seenAt": Int(Date().timeIntervalSince1970 * 1000)
        ]
        if let txPower { payload["txPower"] = txPower }
        pendingBleUpdates[id] = payload
    }

    private func parseManufacturer(_ data: Data?) -> (brand: String, hint: String) {
        guard let data, data.count >= 2 else { return ("", "") }
        let companyId = UInt16(data[0]) | (UInt16(data[1]) << 8)
        switch companyId {
        case 0x004C: // Apple Continuity payload types
            if data.count >= 3 {
                switch data[2] {
                case 0x07: return ("Apple", "audio")   // AirPods / Beats Proximity Pairing
                case 0x12: return ("Apple", "tracker") // Find My / AirTag
                case 0x09, 0x0A: return ("Apple", "media") // AirPlay
                case 0x0F, 0x10: return ("Apple", "device") // Nearby Action / Info (iPhone, Watch, Mac)
                default: return ("Apple", "device")
                }
            }
            return ("Apple", "device")
        case 0x0075: return ("Samsung", "device")
        case 0x0006: return ("Microsoft", "computer")
        case 0x00E0: return ("Google", "device")
        case 0x0087: return ("Garmin", "watch")
        case 0x0157, 0x038F: return ("Xiaomi", "watch")
        case 0x009E: return ("Bose", "audio")
        case 0x012D: return ("Sony", "audio")
        case 0x0057: return ("JBL / Harman", "audio")
        case 0x0171: return ("Amazon", "speaker")
        case 0x02D5, 0xFEED: return ("Tile", "tracker")
        case 0x0059: return ("Nordic", "tracker")
        case 0x000F: return ("Broadcom", "device")
        case 0x0310: return ("Fitbit", "watch")
        default: return ("", "")
        }
    }

    // MARK: - Local Network / Wi-Fi Bonjour Scanner (Network.framework)

    private static let bonjourTypes: [(type: String, category: String)] = [
        ("_airplay._tcp", "media"),
        ("_raop._tcp", "speaker"),
        ("_googlecast._tcp", "media"),
        ("_hap._tcp", "smart"),
        ("_ipp._tcp", "printer"),
        ("_rtsp._tcp", "camera"),
        ("_http._tcp", "web"),
        ("_smb._tcp", "computer"),
        ("_ssh._tcp", "computer"),
        ("_companion-link._tcp", "apple")
    ]

    @objc func startWifiScan(_ call: CAPPluginCall) {
        netQueue.async { [weak self] in
            guard let self else { return }
            self.stopWifiInternal()

            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] path in
                let onWifi = path.status == .satisfied && path.usesInterfaceType(.wifi)
                self?.notifyListeners("wifiStatus", data: ["onWifi": onWifi])
            }
            monitor.start(queue: self.netQueue)
            self.pathMonitor = monitor

            for entry in Self.bonjourTypes {
                let params = NWParameters()
                params.includePeerToPeer = false
                let browser = NWBrowser(for: .bonjour(type: entry.type, domain: "local."), using: params)
                browser.browseResultsChangedHandler = { [weak self] results, _ in
                    guard let self else { return }
                    let nowMs = Int(Date().timeIntervalSince1970 * 1000)
                    for result in results {
                        if case .service(let name, let type, let domain, _) = result.endpoint {
                            let key = "\(name)|\(type)"
                            self.discoveredWifi[key] = [
                                "id": key,
                                "name": name,
                                "serviceType": type,
                                "category": entry.category,
                                "domain": domain,
                                "seenAt": nowMs
                            ]
                        }
                    }
                    self.notifyListeners("wifiDevices", data: [
                        "devices": Array(self.discoveredWifi.values)
                    ])
                }
                browser.start(queue: self.netQueue)
                self.browsers.append(browser)
            }
            call.resolve(["scanning": true])
        }
    }

    @objc func stopWifiScan(_ call: CAPPluginCall) {
        netQueue.async { [weak self] in
            self?.stopWifiInternal()
            call.resolve(["scanning": false])
        }
    }

    private func stopWifiInternal() {
        for browser in browsers {
            browser.cancel()
        }
        browsers.removeAll()
        pathMonitor?.cancel()
        pathMonitor = nil
        discoveredWifi.removeAll()
    }

    // MARK: - Magnetometer / EMF Sensor (CoreMotion)

    @objc func startMagnetometer(_ call: CAPPluginCall) {
        guard motionManager.isMagnetometerAvailable else {
            call.resolve(["available": false])
            return
        }
        motionManager.magnetometerUpdateInterval = 0.08
        motionManager.startMagnetometerUpdates(to: motionQueue) { [weak self] data, _ in
            guard let self, let field = data?.magneticField else { return }
            let total = sqrt(field.x * field.x + field.y * field.y + field.z * field.z)
            self.notifyListeners("emfSample", data: [
                "x": (field.x * 10).rounded() / 10,
                "y": (field.y * 10).rounded() / 10,
                "z": (field.z * 10).rounded() / 10,
                "total": (total * 10).rounded() / 10
            ])
        }
        call.resolve(["available": true])
    }

    @objc func stopMagnetometer(_ call: CAPPluginCall) {
        motionManager.stopMagnetometerUpdates()
        call.resolve(["running": false])
    }

    // MARK: - Torch, Haptics, Settings

    @objc func setTorch(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        let level = max(0.05, min(1.0, call.getFloat("level") ?? 0.85))
        DispatchQueue.main.async {
            guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else {
                call.resolve(["supported": false, "on": false])
                return
            }
            do {
                try device.lockForConfiguration()
                if on {
                    try device.setTorchModeOn(level: level)
                } else {
                    device.torchMode = .off
                }
                device.unlockForConfiguration()
                call.resolve(["supported": true, "on": on])
            } catch {
                call.resolve(["supported": true, "on": false])
            }
        }
    }

    @objc func pulseHaptic(_ call: CAPPluginCall) {
        let style = call.getString("style") ?? "medium"
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            switch style {
            case "light":
                let gen = self.lightHaptic ?? UIImpactFeedbackGenerator(style: .light)
                self.lightHaptic = gen
                gen.impactOccurred()
            case "heavy":
                let gen = self.heavyHaptic ?? UIImpactFeedbackGenerator(style: .heavy)
                self.heavyHaptic = gen
                gen.impactOccurred()
            default:
                let gen = self.mediumHaptic ?? UIImpactFeedbackGenerator(style: .medium)
                self.mediumHaptic = gen
                gen.impactOccurred()
            }
            call.resolve()
        }
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString) {
                UIApplication.shared.open(url)
            }
            call.resolve()
        }
    }
}

// MARK: - Native StoreKit 2 Subscription Plugin

@objc(PingRadarStorePlugin)
public final class PingRadarStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PingRadarStorePlugin"
    public let jsName = "PingRadarStore"
    public let pluginMethods: [CAPPluginMethod] = ["status", "offer", "subscribe", "restore", "manage"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private let productIDs = [
        "weekly": "app.pingradar.mobile.pro.weekly",
        "yearly": "app.pingradar.mobile.pro.yearly"
    ]
    private var updates: Task<Void, Never>?
    private var displayedProducts: [String: Product] = [:]

    public override func load() {
        updates = Task { [weak self] in
            for await result in StoreKit.Transaction.updates {
                guard let self else { return }
                if case .verified(let transaction) = result, self.productIDs.values.contains(transaction.productID) {
                    self.notifyListeners("changed", data: [:])
                    await transaction.finish()
                }
            }
        }
    }

    deinit { updates?.cancel() }

    @objc func status(_ call: CAPPluginCall) {
        Task {
            for await result in StoreKit.Transaction.currentEntitlements {
                guard case .verified(let transaction) = result,
                      productIDs.values.contains(transaction.productID),
                      transaction.revocationDate == nil,
                      !transaction.isUpgraded else { continue }
                call.resolve(["active": true])
                return
            }
            call.resolve(["active": false])
        }
    }

    @objc func offer(_ call: CAPPluginCall) {
        Task { @MainActor in
            displayedProducts.removeAll()
            do {
                let products = try await Product.products(for: Array(productIDs.values))
                var prices: [String: String] = [:]
                for (plan, id) in productIDs {
                    guard let product = products.first(where: { $0.id == id }),
                          product.type == .autoRenewable,
                          let period = product.subscription?.subscriptionPeriod else { continue }
                    let matchesWeekly = plan == "weekly" && ((period.unit == .week && period.value == 1) || (period.unit == .day && period.value == 7))
                    let matchesYearly = plan == "yearly" && (period.unit == .year && period.value == 1)
                    guard matchesWeekly || matchesYearly else { continue }
                    displayedProducts[plan] = product
                    prices[plan] = product.displayPrice
                }
                call.resolve(["prices": prices])
            } catch {
                call.reject("App Store unavailable")
            }
        }
    }

    @objc func subscribe(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let plan = call.getString("plan"), let product = displayedProducts[plan] else {
                call.reject("Load the offer first")
                return
            }
            do {
                switch try await product.purchase() {
                case .success(.verified(let transaction)):
                    guard transaction.productID == product.id else {
                        call.reject("Unexpected product")
                        return
                    }
                    await transaction.finish()
                    call.resolve(["result": "verified"])
                case .pending:
                    call.resolve(["result": "pending"])
                case .userCancelled:
                    call.resolve(["result": "cancelled"])
                default:
                    call.reject("Purchase not verified")
                }
            } catch {
                call.reject("Purchase failed")
            }
        }
    }

    @objc func restore(_ call: CAPPluginCall) {
        Task {
            do {
                try await AppStore.sync()
                call.resolve()
            } catch {
                call.reject("Restore failed")
            }
        }
    }

    @objc func manage(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let scene = self.bridge?.viewController?.view.window?.windowScene else {
                call.reject("Window unavailable")
                return
            }
            do {
                try await AppStore.showManageSubscriptions(in: scene)
                call.resolve()
            } catch {
                call.reject("Subscriptions unavailable")
            }
        }
    }
}

import SwiftUI
import UIKit
import Capacitor
import CoreBluetooth
import CoreMotion
import Network
import Darwin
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

// MARK: - Thread-safe one-shot probe helper

private final class ProbeCompletion {
    private let lock = NSLock()
    private var done = false
    private let handler: (Bool, Bool) -> Void // (isAlive, isOpen)

    init(_ handler: @escaping (Bool, Bool) -> Void) {
        self.handler = handler
    }

    func finish(alive: Bool, open: Bool) {
        lock.lock()
        let shouldRun = !done
        done = true
        lock.unlock()
        if shouldRun {
            handler(alive, open)
        }
    }
}

// MARK: - Native Hardware Sensors Plugin (CoreBluetooth, LAN + Bonjour, CoreMotion, Torch, Haptics)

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
        "openSettings",
        "requestReview"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    // Bluetooth
    private let bleQueue = DispatchQueue(label: "app.pingradar.ble", qos: .userInitiated)
    private var centralManager: CBCentralManager?
    private var wantsBleScan = false
    private var isBleScanning = false
    private var pendingBleUpdates: [String: [String: Any]] = [:]
    private var bleFlushTimer: DispatchSourceTimer?

    // Local Network: Bonjour + Active LAN Subnet Probe
    private let netQueue = DispatchQueue(label: "app.pingradar.net", qos: .userInitiated)
    private var browsers: [NWBrowser] = []
    private var pathMonitor: NWPathMonitor?
    private var discoveredWifi: [String: [String: Any]] = [:]
    private var wifiScanGeneration: Int = 0
    private var activeConnections: [NWConnection] = []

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
        timer.schedule(deadline: .now() + 0.16, repeating: 0.16)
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
            "modelHint": mfg.modelHint,
            "services": services,
            "seenAt": Int(Date().timeIntervalSince1970 * 1000)
        ]
        if let txPower { payload["txPower"] = txPower }
        pendingBleUpdates[id] = payload
    }

    private func parseManufacturer(_ data: Data?) -> (brand: String, hint: String, modelHint: String) {
        guard let data, data.count >= 2 else { return ("", "", "") }
        let companyId = UInt16(data[0]) | (UInt16(data[1]) << 8)
        switch companyId {
        case 0x004C: // Apple Continuity subtypes
            if data.count >= 3 {
                switch data[2] {
                case 0x07: return ("Apple", "audio", "AirPods / Beats")
                case 0x12: return ("Apple", "tracker", "Find My / AirTag")
                case 0x09, 0x0A: return ("Apple", "media", "AirPlay")
                case 0x06: return ("Apple", "smart", "HomeKit")
                case 0x0C, 0x0F, 0x10: return ("Apple", "device", "Apple Device")
                default: return ("Apple", "device", "")
                }
            }
            return ("Apple", "device", "")
        case 0x0075: return ("Samsung", "device", "")
        case 0x0006: return ("Microsoft", "computer", "")
        case 0x00E0: return ("Google", "device", "")
        case 0x0087: return ("Garmin", "watch", "Garmin Watch")
        case 0x0157, 0x038F: return ("Xiaomi", "watch", "")
        case 0x027D: return ("Huawei", "device", "")
        case 0x009E: return ("Bose", "audio", "Bose Audio")
        case 0x012D: return ("Sony", "audio", "Sony Audio")
        case 0x0057: return ("JBL / Harman", "audio", "JBL Audio")
        case 0x0494: return ("Sennheiser", "audio", "")
        case 0x0067: return ("Jabra", "audio", "")
        case 0x05A7: return ("Sonos", "speaker", "Sonos Speaker")
        case 0x0171: return ("Amazon", "speaker", "")
        case 0x02D5, 0xFEED: return ("Tile", "tracker", "Tile Tracker")
        case 0x0822: return ("Chipolo", "tracker", "Chipolo Tracker")
        case 0x0059: return ("Nordic", "tracker", "")
        case 0x000F: return ("Broadcom", "device", "")
        case 0x0310: return ("Fitbit", "watch", "Fitbit")
        case 0x0781: return ("Oura", "watch", "Oura Ring")
        case 0x02E5: return ("Espressif IoT", "smart", "Smart Module")
        case 0x00DA: return ("Logitech", "device", "Logitech")
        case 0x0969: return ("SwitchBot", "smart", "")
        case 0x02F2: return ("GoPro", "camera", "GoPro")
        case 0x08AA: return ("DJI", "camera", "DJI")
        case 0x00D2: return ("Dialog / Smart", "device", "")
        default: return ("", "", "")
        }
    }

    // MARK: - Local Network Scanner (Bonjour NWBrowser + Active LAN IP Probe)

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

    private func localWifiIPv4() -> (ip: String, prefix: String, hostOctet: Int)? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }
        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let current = ptr {
            let iface = current.pointee
            let flags = Int32(iface.ifa_flags)
            let isUp = (flags & (IFF_UP | IFF_RUNNING)) == (IFF_UP | IFF_RUNNING)
            let isLoopback = (flags & IFF_LOOPBACK) != 0
            if isUp, !isLoopback,
               let addr = iface.ifa_addr,
               addr.pointee.sa_family == UInt8(AF_INET) {
                let name = String(cString: iface.ifa_name)
                if name == "en0" {
                    var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                    if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostname, socklen_t(hostname.count), nil, 0, NI_NUMERICHOST) == 0 {
                        let ip = String(cString: hostname)
                        let parts = ip.split(separator: ".")
                        if parts.count == 4, let last = Int(parts[3]) {
                            return (ip, "\(parts[0]).\(parts[1]).\(parts[2])", last)
                        }
                    }
                }
            }
            ptr = iface.ifa_next
        }
        return nil
    }

    @objc func startWifiScan(_ call: CAPPluginCall) {
        netQueue.async { [weak self] in
            guard let self else { return }
            self.stopWifiInternal()
            self.wifiScanGeneration += 1
            let gen = self.wifiScanGeneration

            let localInfo = self.localWifiIPv4()
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] path in
                let onWifi = path.status == .satisfied && path.usesInterfaceType(.wifi)
                self?.notifyListeners("wifiStatus", data: [
                    "onWifi": onWifi,
                    "localIp": localInfo?.ip ?? "",
                    "subnet": localInfo != nil ? "\(localInfo!.prefix).0/24" : ""
                ])
            }
            monitor.start(queue: self.netQueue)
            self.pathMonitor = monitor

            // 1. Start Bonjour discovery for rich device names & protocols
            for entry in Self.bonjourTypes {
                let params = NWParameters()
                params.includePeerToPeer = false
                let browser = NWBrowser(for: .bonjour(type: entry.type, domain: "local."), using: params)
                browser.browseResultsChangedHandler = { [weak self] results, _ in
                    guard let self, self.wifiScanGeneration == gen else { return }
                    let nowMs = Int(Date().timeIntervalSince1970 * 1000)
                    for result in results {
                        if case .service(let name, let type, let domain, _) = result.endpoint {
                            let key = "mdns|\(name)|\(type)"
                            self.discoveredWifi[key] = [
                                "id": key,
                                "name": name,
                                "ip": "",
                                "serviceType": type,
                                "ports": [],
                                "category": entry.category,
                                "domain": domain,
                                "source": "bonjour",
                                "seenAt": nowMs
                            ]
                        }
                    }
                    self.emitWifiDevices()
                }
                browser.start(queue: self.netQueue)
                self.browsers.append(browser)
            }

            // 2. Start active local /24 IP subnet sweep if on Wi-Fi
            if let local = localInfo {
                self.runSubnetSweep(prefix: local.prefix, myOctet: local.hostOctet, gen: gen)
            } else {
                self.notifyListeners("wifiProgress", data: ["progress": 100])
            }

            call.resolve([
                "scanning": true,
                "localIp": localInfo?.ip ?? "",
                "subnet": localInfo != nil ? "\(localInfo!.prefix).0/24" : ""
            ])
        }
    }

    private func runSubnetSweep(prefix: String, myOctet: Int, gen: Int) {
        let hosts = (1...254).filter { $0 != myOctet }
        let total = hosts.count
        var nextIdx = 0
        var completed = 0
        let concurrency = 22

        func step() {
            guard self.wifiScanGeneration == gen else { return }
            guard nextIdx < total else {
                if completed >= total {
                    self.notifyListeners("wifiProgress", data: ["progress": 100])
                }
                return
            }
            let octet = hosts[nextIdx]
            nextIdx += 1
            let ip = "\(prefix).\(octet)"

            // Fast liveness + primary port probe (port 80 detects alive hosts via .ready OR ECONNREFUSED)
            self.probeTcp(ip: ip, port: 80, timeoutSec: 0.22, gen: gen) { [weak self] alive80, open80 in
                guard let self, self.wifiScanGeneration == gen else { return }
                let finalizeHost = { (alive: Bool, openPorts: [UInt16]) in
                    if alive || !openPorts.isEmpty {
                        self.recordLanHost(ip: ip, octet: octet, openPorts: openPorts)
                    }
                    completed += 1
                    if completed % 8 == 0 || completed == total {
                        let pct = min(100, Int((Double(completed) / Double(total)) * 100.0))
                        self.notifyListeners("wifiProgress", data: ["progress": pct])
                    }
                    step()
                }

                if alive80 || open80 {
                    // Host is alive! Fingerprint key service ports quickly
                    let sigPorts: [UInt16] = [554, 62078, 443, 8080, 9100, 445, 22]
                    var openList: [UInt16] = open80 ? [80] : []
                    var remaining = sigPorts.count
                    for p in sigPorts {
                        self.probeTcp(ip: ip, port: p, timeoutSec: 0.24, gen: gen) { _, isOpen in
                            if isOpen { openList.append(p) }
                            remaining -= 1
                            if remaining == 0 {
                                finalizeHost(true, openList.sorted())
                            }
                        }
                    }
                } else {
                    // Second quick check on Apple lockdownd / RTSP camera port in case port 80 was firewalled
                    self.probeTcp(ip: ip, port: 554, timeoutSec: 0.18, gen: gen) { alive554, open554 in
                        if alive554 || open554 {
                            finalizeHost(true, open554 ? [554] : [])
                        } else {
                            self.probeTcp(ip: ip, port: 62078, timeoutSec: 0.16, gen: gen) { aliveIos, openIos in
                                finalizeHost(aliveIos || openIos, openIos ? [62078] : [])
                            }
                        }
                    }
                }
            }
        }

        for _ in 0..<min(concurrency, total) {
            step()
        }
    }

    private func probeTcp(ip: String, port: UInt16, timeoutSec: Double, gen: Int, completion: @escaping (Bool, Bool) -> Void) {
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            completion(false, false)
            return
        }
        let conn = NWConnection(host: NWEndpoint.Host(ip), port: nwPort, using: .tcp)
        let guardOnce = ProbeCompletion { [weak self] alive, open in
            conn.cancel()
            if let self {
                self.activeConnections.removeAll { $0 === conn }
            }
            completion(alive, open)
        }
        activeConnections.append(conn)

        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                guardOnce.finish(alive: true, open: true)
            case .failed(let error):
                if case .posix(let code) = error, code == .ECONNREFUSED {
                    guardOnce.finish(alive: true, open: false)
                } else {
                    guardOnce.finish(alive: false, open: false)
                }
            case .cancelled:
                guardOnce.finish(alive: false, open: false)
            default:
                break
            }
        }
        conn.start(queue: netQueue)

        netQueue.asyncAfter(deadline: .now() + timeoutSec) { [weak self] in
            if self?.wifiScanGeneration != gen {
                guardOnce.finish(alive: false, open: false)
            } else {
                guardOnce.finish(alive: false, open: false)
            }
        }
    }

    private func recordLanHost(ip: String, octet: Int, openPorts: [UInt16]) {
        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
        let category: String
        let label: String
        if openPorts.contains(554) {
            category = "camera"
            label = "RTSP Stream (\(ip))"
        } else if octet == 1 || octet == 254 {
            category = "router"
            label = "Wi-Fi Router (\(ip))"
        } else if openPorts.contains(62078) {
            category = "apple"
            label = "iPhone / iPad (\(ip))"
        } else if openPorts.contains(9100) {
            category = "printer"
            label = "Network Printer (\(ip))"
        } else if openPorts.contains(445) || openPorts.contains(22) {
            category = "computer"
            label = "Computer / NAS (\(ip))"
        } else if openPorts.contains(80) || openPorts.contains(443) || openPorts.contains(8080) {
            category = "web"
            label = "Smart / Web Host (\(ip))"
        } else {
            category = "device"
            label = "Active LAN Device (\(ip))"
        }

        let portSummary = openPorts.isEmpty ? "LAN Active" : openPorts.map { ":\($0)" }.joined(separator: " ")
        let key = "lan|\(ip)"
        discoveredWifi[key] = [
            "id": key,
            "name": label,
            "ip": ip,
            "serviceType": portSummary,
            "ports": openPorts.map { Int($0) },
            "category": category,
            "domain": "local",
            "source": "lan",
            "seenAt": nowMs
        ]
        emitWifiDevices()
    }

    private func emitWifiDevices() {
        notifyListeners("wifiDevices", data: [
            "devices": Array(discoveredWifi.values)
        ])
    }

    @objc func stopWifiScan(_ call: CAPPluginCall) {
        netQueue.async { [weak self] in
            self?.stopWifiInternal()
            call.resolve(["scanning": false])
        }
    }

    private func stopWifiInternal() {
        wifiScanGeneration += 1
        for browser in browsers { browser.cancel() }
        browsers.removeAll()
        for conn in activeConnections { conn.cancel() }
        activeConnections.removeAll()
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

    // MARK: - Torch, Haptics, Settings & App Review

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

    @objc func requestReview(_ call: CAPPluginCall) {
        Task { @MainActor in
            if let scene = self.bridge?.viewController?.view.window?.windowScene {
                AppStore.requestReview(in: scene)
            }
            call.resolve()
        }
    }
}

// MARK: - Native StoreKit 2 Subscription Plugin (Weekly, Monthly, Yearly + Dynamic Free Trial)

@objc(PingRadarStorePlugin)
public final class PingRadarStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PingRadarStorePlugin"
    public let jsName = "PingRadarStore"
    public let pluginMethods: [CAPPluginMethod] = ["status", "offer", "subscribe", "restore", "manage"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private let productIDs = [
        "weekly": "app.pingradar.mobile.pro.weekly",
        "monthly": "app.pingradar.mobile.pro.monthly",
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
                call.resolve(["active": true, "productId": transaction.productID])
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
                var plans: [String: [String: Any]] = [:]
                for (plan, id) in productIDs {
                    guard let product = products.first(where: { $0.id == id }),
                          product.type == .autoRenewable,
                          let sub = product.subscription else { continue }
                    let period = sub.subscriptionPeriod
                    let okWeekly = plan == "weekly" && ((period.unit == .week && period.value == 1) || (period.unit == .day && period.value == 7))
                    let okMonthly = plan == "monthly" && (period.unit == .month && period.value == 1)
                    let okYearly = plan == "yearly" && (period.unit == .year && period.value == 1)
                    guard okWeekly || okMonthly || okYearly else { continue }

                    var trialDays = 0
                    let eligible = await sub.isEligibleForIntroOffer
                    if eligible, let intro = sub.introductoryOffer, intro.paymentMode == .freeTrial {
                        let ip = intro.period
                        switch ip.unit {
                        case .day: trialDays = ip.value
                        case .week: trialDays = ip.value * 7
                        case .month: trialDays = ip.value * 30
                        case .year: trialDays = ip.value * 365
                        @unknown default: trialDays = 0
                        }
                    }

                    displayedProducts[plan] = product
                    plans[plan] = [
                        "displayPrice": product.displayPrice,
                        "price": NSDecimalNumber(decimal: product.price).doubleValue,
                        "trialDays": trialDays
                    ]
                }
                call.resolve(["plans": plans])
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

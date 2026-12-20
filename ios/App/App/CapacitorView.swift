import SwiftUI
import UIKit
import Capacitor
import CoreBluetooth
import CoreMotion
import Network
import Darwin
import AVFoundation
import CoreImage
import QuartzCore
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
        webView?.backgroundColor = .clear
        webView?.scrollView.backgroundColor = .clear
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        webView?.isOpaque = false
        webView?.backgroundColor = .clear
        webView?.scrollView.backgroundColor = .clear
        bridge?.registerPluginInstance(PingRadarSensorsPlugin())
        bridge?.registerPluginInstance(PingRadarStorePlugin())
    }
}

// MARK: - Low-level POSIX ICMP Ping + Non-Blocking TCP Prober (Zero Entitlements Required)

private enum PosixLanProber {
    static func icmpChecksum(_ data: [UInt8]) -> UInt16 {
        var sum: UInt32 = 0
        var i = 0
        while i + 1 < data.count {
            sum += (UInt32(data[i]) << 8) | UInt32(data[i + 1])
            i += 2
        }
        if i < data.count {
            sum += UInt32(data[i]) << 8
        }
        while (sum >> 16) != 0 {
            sum = (sum & 0xFFFF) + (sum >> 16)
        }
        return ~UInt16(sum & 0xFFFF)
    }

    static func makeEchoPacket(seq: UInt16) -> [UInt8] {
        var pkt: [UInt8] = [
            8, 0,       // Type 8 (Echo Request), Code 0
            0, 0,       // Checksum placeholder
            0x50, 0x52, // Identifier ("PR") — XNU may rewrite for SOCK_DGRAM ICMP
            UInt8((seq >> 8) & 0xFF), UInt8(seq & 0xFF),
            0x50, 0x49, 0x4E, 0x47 // Payload "PING"
        ]
        let csum = icmpChecksum(pkt)
        pkt[2] = UInt8((csum >> 8) & 0xFF)
        pkt[3] = UInt8(csum & 0xFF)
        return pkt
    }

    /// Validates that an incoming SOCK_DGRAM/IPPROTO_ICMP payload is a genuine Echo Reply (Type 0),
    /// handling both Darwin (IPv4 header included) and raw ICMP buffer layouts.
    private static func isEchoReply(_ buf: [UInt8], length n: Int) -> Bool {
        var offset = 0
        if n >= 20 && (buf[0] & 0xF0) == 0x40 {
            let ihl = Int(buf[0] & 0x0F) * 4
            if ihl >= 20 && n >= ihl + 8 {
                offset = ihl
            }
        }
        guard n >= offset + 8 else { return false }
        return buf[offset] == 0 // ICMP Type 0 = Echo Reply
    }

    /// Blasts 3 rapid ICMP echo waves across all target IPs via a single non-privileged
    /// SOCK_DGRAM/IPPROTO_ICMP socket to catch both awake hosts and DTIM-sleeping phones/TVs.
    static func icmpSweep(ips: [String], durationMs: Int, shouldCancel: () -> Bool, onHit: (String, Int) -> Void) {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP)
        guard fd >= 0 else { return }
        defer { close(fd) }

        let flags = fcntl(fd, F_GETFL, 0)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)

        let targetSet = Set(ips)
        var sentAt: [String: Double] = [:]
        var replied = Set<String>()

        func sendWave(seqBase: UInt16) {
            for (idx, ip) in ips.enumerated() {
                if shouldCancel() { return }
                if replied.contains(ip) { continue }
                var addr = sockaddr_in()
                addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                addr.sin_family = sa_family_t(AF_INET)
                addr.sin_port = 0
                guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { continue }
                let pkt = makeEchoPacket(seq: seqBase &+ UInt16(idx & 0xFF))
                sentAt[ip] = CACurrentMediaTime()
                _ = pkt.withUnsafeBytes { raw in
                    withUnsafePointer(to: &addr) { aPtr in
                        aPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                            sendto(fd, raw.baseAddress, pkt.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                        }
                    }
                }
                if idx % 28 == 27 {
                    usleep(4_000) // tiny pacing so Wi-Fi AP buffer never drops bursts
                }
            }
        }

        func drainReplies(forMs waitMs: Int) {
            let deadline = CACurrentMediaTime() + Double(waitMs) / 1000.0
            var buf = [UInt8](repeating: 0, count: 512)
            while !shouldCancel() {
                let leftMs = Int((deadline - CACurrentMediaTime()) * 1000.0)
                if leftMs <= 0 { break }
                var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                let rc = poll(&pfd, 1, Int32(min(leftMs, 50)))
                if rc <= 0 { continue }
                while true {
                    var from = sockaddr_in()
                    var fromLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                    let n = withUnsafeMutablePointer(to: &from) { fPtr in
                        fPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                            recvfrom(fd, &buf, buf.count, 0, sa, &fromLen)
                        }
                    }
                    if n <= 0 { break }
                    guard isEchoReply(buf, length: n) else { continue }
                    var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                    var addrCopy = from.sin_addr
                    if inet_ntop(AF_INET, &addrCopy, &ipBuf, socklen_t(INET_ADDRSTRLEN)) != nil {
                        let ipStr = String(cString: ipBuf)
                        if targetSet.contains(ipStr), !replied.contains(ipStr) {
                            replied.insert(ipStr)
                            let rtt: Int
                            if let t0 = sentAt[ipStr] {
                                rtt = max(1, Int(((CACurrentMediaTime() - t0) * 1000.0).rounded()))
                            } else {
                                rtt = 1
                            }
                            onHit(ipStr, rtt)
                        }
                    }
                }
            }
        }

        let slice = max(420, durationMs / 3)
        sendWave(seqBase: 1)
        drainReplies(forMs: slice)
        if !shouldCancel() {
            // Second wave catches sleeping Wi-Fi phones/tablets after DTIM wakeup
            sendWave(seqBase: 300)
            drainReplies(forMs: slice)
        }
        if !shouldCancel() {
            // Third wave picks up slow IoT/smart-TV radios
            sendWave(seqBase: 600)
            drainReplies(forMs: slice + 120)
        }
    }

    /// Unicast NetBIOS Name Service (UDP port 137 NBSTAT wildcard query) sweep across the subnet.
    /// Requires zero multicast entitlements; discovers Windows PCs, Macs, NAS boxes, and printers
    /// even when Windows Firewall blocks ICMP, and extracts exact computer names.
    static func netbiosSweep(ips: [String], durationMs: Int, shouldCancel: () -> Bool, onHit: (String, String, Int) -> Void) {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return }
        defer { close(fd) }

        let flags = fcntl(fd, F_GETFL, 0)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)

        let query: [UInt8] = [
            0xA2, 0x48, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x20,
            0x43, 0x4B,
            0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41,
            0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41,
            0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41,
            0x00,
            0x00, 0x21, 0x00, 0x01
        ]

        let targetSet = Set(ips)
        var sentAt: [String: Double] = [:]
        var replied = Set<String>()

        for (idx, ip) in ips.enumerated() {
            if shouldCancel() { return }
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = UInt16(137).bigEndian
            guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { continue }
            sentAt[ip] = CACurrentMediaTime()
            _ = query.withUnsafeBytes { raw in
                withUnsafePointer(to: &addr) { aPtr in
                    aPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        sendto(fd, raw.baseAddress, query.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
            if idx % 32 == 31 { usleep(3_000) }
        }

        let deadline = CACurrentMediaTime() + Double(durationMs) / 1000.0
        var buf = [UInt8](repeating: 0, count: 1024)
        while !shouldCancel() {
            let leftMs = Int((deadline - CACurrentMediaTime()) * 1000.0)
            if leftMs <= 0 { break }
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            if poll(&pfd, 1, Int32(min(leftMs, 50))) <= 0 { continue }
            while true {
                var from = sockaddr_in()
                var fromLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let n = withUnsafeMutablePointer(to: &from) { fPtr in
                    fPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        recvfrom(fd, &buf, buf.count, 0, sa, &fromLen)
                    }
                }
                if n <= 0 { break }
                var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var addrCopy = from.sin_addr
                guard inet_ntop(AF_INET, &addrCopy, &ipBuf, socklen_t(INET_ADDRSTRLEN)) != nil else { continue }
                let ipStr = String(cString: ipBuf)
                guard targetSet.contains(ipStr), !replied.contains(ipStr) else { continue }
                replied.insert(ipStr)
                let nbName = parseNetbiosName(buf, length: n)
                let rtt = sentAt[ipStr].map { max(1, Int(((CACurrentMediaTime() - $0) * 1000.0).rounded())) } ?? 2
                onHit(ipStr, nbName, rtt)
            }
        }
    }

    private static func parseNetbiosName(_ buf: [UInt8], length n: Int) -> String {
        // NBSTAT response: 12-byte header + encoded name + 10-byte RR meta + 1-byte NUM_NAMES = offset 56
        guard n > 57 else { return "" }
        let numNames = Int(buf[56])
        var fallback = ""
        for i in 0..<min(numNames, 16) {
            let off = 57 + i * 18
            guard off + 18 <= n else { break }
            let rawBytes = buf[off..<(off + 15)]
            let suffix = buf[off + 15]
            let nameFlags = (UInt16(buf[off + 16]) << 8) | UInt16(buf[off + 17])
            let isGroup = (nameFlags & 0x8000) != 0
            let clean = String(bytes: rawBytes, encoding: .ascii)?
                .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.controlCharacters)) ?? ""
            if clean.isEmpty || clean.hasPrefix("__") { continue }
            if !isGroup && (suffix == 0x00 || suffix == 0x20) {
                return clean
            }
            if fallback.isEmpty && !isGroup {
                fallback = clean
            }
        }
        return fallback
    }

    /// Single-host ICMP + TCP latency ping (for Host Inspector sheet)
    static func pingOnce(ip: String, port: UInt16?, timeoutMs: Int) -> Int? {
        let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP)
        if fd >= 0 {
            defer { close(fd) }
            let flags = fcntl(fd, F_GETFL, 0)
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            if inet_pton(AF_INET, ip, &addr.sin_addr) == 1 {
                let pkt = makeEchoPacket(seq: UInt16.random(in: 1...60000))
                let t0 = CACurrentMediaTime()
                _ = pkt.withUnsafeBytes { raw in
                    withUnsafePointer(to: &addr) { aPtr in
                        aPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                            sendto(fd, raw.baseAddress, pkt.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                        }
                    }
                }
                let deadline = t0 + Double(timeoutMs) / 1000.0
                var buf = [UInt8](repeating: 0, count: 256)
                while true {
                    let left = Int((deadline - CACurrentMediaTime()) * 1000.0)
                    if left <= 0 { break }
                    var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                    if poll(&pfd, 1, Int32(min(left, 50))) <= 0 { continue }
                    var from = sockaddr_in()
                    var fromLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                    let n = withUnsafeMutablePointer(to: &from) { fPtr in
                        fPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                            recvfrom(fd, &buf, buf.count, 0, sa, &fromLen)
                        }
                    }
                    if n > 0 && isEchoReply(buf, length: n) {
                        var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                        var addrCopy = from.sin_addr
                        if inet_ntop(AF_INET, &addrCopy, &ipBuf, socklen_t(INET_ADDRSTRLEN)) != nil,
                           String(cString: ipBuf) == ip {
                            return max(1, Int(((CACurrentMediaTime() - t0) * 1000.0).rounded()))
                        }
                    }
                }
            }
        }
        // Fallback TCP RTT timing
        let p = port ?? 80
        let res = tcpBatchProbe(targets: [(ip, p)], timeoutMs: timeoutMs, shouldCancel: { false })
        return res.first?.rttMs
    }

    struct TcpProbeHit {
        let ip: String
        let port: UInt16
        let open: Bool
        let alive: Bool
        let rttMs: Int
    }

    /// Probes a batch of (ip, port) pairs in parallel via non-blocking POSIX TCP sockets + poll().
    /// Detects BOTH open ports (soErr == 0) AND firewalled-but-alive hosts (soErr == ECONNREFUSED).
    static func tcpBatchProbe(targets: [(String, UInt16)], timeoutMs: Int, shouldCancel: () -> Bool) -> [TcpProbeHit] {
        struct Entry {
            let fd: Int32
            let ip: String
            let port: UInt16
            let startedAt: Double
            var done: Bool
        }

        var entries: [Entry] = []
        entries.reserveCapacity(targets.count)
        var hits: [TcpProbeHit] = []

        for (ip, port) in targets {
            if shouldCancel() { break }
            let fd = socket(AF_INET, SOCK_STREAM, 0)
            if fd < 0 { continue }
            var noSigPipe: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            let fl = fcntl(fd, F_GETFL, 0)
            _ = fcntl(fd, F_SETFL, fl | O_NONBLOCK)

            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = port.bigEndian
            guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else {
                close(fd)
                continue
            }

            let t0 = CACurrentMediaTime()
            let rc = withUnsafePointer(to: &addr) { aPtr in
                aPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    connect(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            if rc == 0 {
                close(fd)
                hits.append(TcpProbeHit(ip: ip, port: port, open: true, alive: true, rttMs: 1))
            } else if errno == EINPROGRESS {
                entries.append(Entry(fd: fd, ip: ip, port: port, startedAt: t0, done: false))
            } else if errno == ECONNREFUSED {
                close(fd)
                hits.append(TcpProbeHit(ip: ip, port: port, open: false, alive: true, rttMs: 1))
            } else {
                close(fd)
            }
        }

        defer {
            for e in entries where !e.done {
                close(e.fd)
            }
        }

        let deadline = CACurrentMediaTime() + Double(timeoutMs) / 1000.0
        var activeCount = entries.count

        while activeCount > 0 && !shouldCancel() {
            let leftMs = Int((deadline - CACurrentMediaTime()) * 1000.0)
            if leftMs <= 0 { break }

            var pfds: [pollfd] = []
            var idxMap: [Int] = []
            pfds.reserveCapacity(activeCount)
            idxMap.reserveCapacity(activeCount)
            for i in 0..<entries.count where !entries[i].done {
                pfds.append(pollfd(fd: entries[i].fd, events: Int16(POLLOUT), revents: 0))
                idxMap.append(i)
            }

            let prc = poll(&pfds, nfds_t(pfds.count), Int32(min(leftMs, 60)))
            if prc <= 0 { continue }

            let now = CACurrentMediaTime()
            for j in 0..<pfds.count {
                if pfds[j].revents == 0 { continue }
                let idx = idxMap[j]
                var soErr: Int32 = 0
                var len = socklen_t(MemoryLayout<Int32>.size)
                getsockopt(entries[idx].fd, SOL_SOCKET, SO_ERROR, &soErr, &len)
                let rtt = max(1, Int(((now - entries[idx].startedAt) * 1000.0).rounded()))
                close(entries[idx].fd)
                entries[idx].done = true
                activeCount -= 1

                if soErr == 0 {
                    hits.append(TcpProbeHit(ip: entries[idx].ip, port: entries[idx].port, open: true, alive: true, rttMs: rtt))
                } else if soErr == ECONNREFUSED {
                    hits.append(TcpProbeHit(ip: entries[idx].ip, port: entries[idx].port, open: false, alive: true, rttMs: rtt))
                }
            }
        }

        return hits
    }

    /// Reverse DNS PTR lookup via router's local DNS resolver (often returns real hostnames like "Javid-iPhone.lan").
    static func reverseDns(ip: String) -> String {
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { return "" }
        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        let res = withUnsafePointer(to: &addr) { aPtr in
            aPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                getnameinfo(sa, socklen_t(MemoryLayout<sockaddr_in>.size), &host, socklen_t(host.count), nil, 0, NI_NAMEREQD)
            }
        }
        guard res == 0 else { return "" }
        let name = String(cString: host).trimmingCharacters(in: .whitespacesAndNewlines)
        if name == ip || name.isEmpty { return "" }
        return name.replacingOccurrences(of: ".local", with: "").replacingOccurrences(of: ".lan", with: "")
    }

    /// Lightweight HTTP HEAD banner grab to identify router/camera/printer vendor from Server header.
    static func grabHttpBanner(ip: String, port: UInt16) -> String {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return "" }
        defer { close(fd) }

        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 0, tv_usec: 320_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { return "" }

        let rc = withUnsafePointer(to: &addr) { aPtr in
            aPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                connect(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard rc == 0 else { return "" }

        let req = "HEAD / HTTP/1.0\r\nHost: \(ip)\r\nConnection: close\r\n\r\n"
        _ = req.withCString { cstr in send(fd, cstr, strlen(cstr), 0) }

        var buf = [UInt8](repeating: 0, count: 1024)
        let n = recv(fd, &buf, buf.count - 1, 0)
        guard n > 0 else { return "" }
        let text = String(decoding: buf.prefix(n), as: UTF8.self)
        for line in text.components(separatedBy: "\r\n") {
            if line.lowercased().hasPrefix("server:") {
                return line.dropFirst(7).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return ""
    }
}

// MARK: - Native Hardware Sensors & Zero-Freeze Camera Plugin

@objc(PingRadarSensorsPlugin)
public final class PingRadarSensorsPlugin: CAPPlugin, CAPBridgedPlugin, CBCentralManagerDelegate, CBPeripheralDelegate, AVCaptureVideoDataOutputSampleBufferDelegate, NetServiceDelegate {
    public let identifier = "PingRadarSensorsPlugin"
    public let jsName = "PingRadarSensors"
    public let pluginMethods: [CAPPluginMethod] = [
        "getBluetoothState",
        "startBluetoothScan",
        "stopBluetoothScan",
        "identifyBleDevice",
        "startWifiScan",
        "stopWifiScan",
        "pingHost",
        "startMagnetometer",
        "stopMagnetometer",
        "zeroMagnetometer",
        "startOpticCamera",
        "stopOpticCamera",
        "updateOpticLayout",
        "setOpticFilter",
        "setOpticZoom",
        "setOpticFocus",
        "setTorch",
        "pulseHaptic",
        "openSettings",
        "requestReview",
        "getPendingRoute"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    // Control Center / App Shortcuts / Quick Actions deep-route bridge
    private var routeObserver: NSObjectProtocol?
    private var jsRouteListenerReady = false

    // Bluetooth
    private struct BleFingerprint {
        var brand: String = ""
        var hint: String = ""
        var modelHint: String = ""
        var rank: Int = 0
        var companyHex: String = ""
    }
    private struct BleDeviceCache {
        var name: String = ""
        var brand: String = ""
        var hint: String = ""
        var modelHint: String = ""
        var rank: Int = 0
        var companyHex: String = ""
        var services: Set<String> = []
        var connectable: Bool = false
        var connected: Bool = false
        var lastRssi: Int = -65
    }
    private let bleQueue = DispatchQueue(label: "app.pingradar.ble", qos: .userInitiated)
    private var centralManager: CBCentralManager?
    private var wantsBleScan = false
    private var isBleScanning = false
    private var pendingBleUpdates: [String: [String: Any]] = [:]
    private var blePacketCounts: [String: Int] = [:]
    private var bleDeviceCache: [String: BleDeviceCache] = [:]
    private var discoveredPeripherals: [String: CBPeripheral] = [:]
    private var bleFlushTimer: DispatchSourceTimer?
    private var bleConnectedPollTimer: DispatchSourceTimer?

    // Safe GATT identification (manual user-triggered + auto-queue for nearby Apple Continuity devices)
    private var gattProbePeripheral: CBPeripheral?
    private var gattProbeCall: CAPPluginCall?
    private var gattProbeIsManual = false
    private var gattProbeTimeout: DispatchWorkItem?
    private var gattProbeName: String = ""
    private var gattProbeManufacturer: String = ""
    private var gattProbeModel: String = ""
    private var gattPendingReads: Int = 0
    private var gattPendingServices: Int = 0
    private var bleAutoProbedIds = Set<String>()
    private var bleAutoProbeQueue: [String] = []
    private var bleAutoProbeCount = 0

    // Local Network: Bonjour (+ NetService IP resolution) + 3-Wave ICMP + NetBIOS 137 + POSIX TCP + Reverse DNS + HTTP Banner
    private struct LanHostRecord {
        var ip: String
        var isSelf: Bool = false
        var hostname: String = ""
        var netbiosName: String = ""
        var bonjourName: String = ""
        var bonjourService: String = ""
        var bonjourCategory: String = ""
        var banner: String = ""
        var ports: Set<UInt16> = []
        var rttMs: Int = -1
        var seenAt: Int = 0
    }
    private let netQueue = DispatchQueue(label: "app.pingradar.net", qos: .userInitiated)
    private var browsers: [NWBrowser] = []
    private var pathMonitor: NWPathMonitor?
    private var lanHosts: [String: LanHostRecord] = [:]
    private var unresolvedBonjour: [String: [String: Any]] = [:]
    private var resolvedBonjourKeys = Set<String>()
    private var startedResolvingKeys = Set<String>()
    private var resolvingServices: [NetService] = [] // Main-thread only
    private var wifiEmitPending = false
    private var wifiScanGeneration: Int = 0
    private let genLock = NSLock()

    // Calibrated Rotation-Invariant Scalar Magnetometer (CMDeviceMotion)
    private let motionManager = CMMotionManager()
    private let motionQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "app.pingradar.motion"
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private var emfRecentMags: [Double] = []
    private var emfCalSamples: [Double] = []
    private var emfBaselineMag: Double?
    private var emfBaselineAccRank: Int = 0
    private var emfManualZeroUntil: TimeInterval = 0
    private var emfSmoothTotal: Double?
    private var emfSmoothAnomaly: Double?

    // Zero-Freeze Native Camera + CoreImage GPU Filters + Specular Glint CV
    private let cameraQueue = DispatchQueue(label: "app.pingradar.camera", qos: .userInteractive)
    private var captureSession: AVCaptureSession?
    private var captureDevice: AVCaptureDevice?
    private var opticContainer: UIView?
    private var opticLayer: CALayer?
    private var opticViewportSize: CGSize = CGSize(width: 360, height: 390)
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private var currentFilterName: String = "red"
    private var lastGlintAnalysisAt: Double = 0
    private var lastRenderAt: Double = 0
    private var torchDesiredOn = false
    private var torchDesiredLevel: Float = 0.9
    private var torchStrobeTimer: DispatchSourceTimer?
    private var torchStrobeLit = false

    // Haptics
    private var lightHaptic: UIImpactFeedbackGenerator?
    private var mediumHaptic: UIImpactFeedbackGenerator?
    private var heavyHaptic: UIImpactFeedbackGenerator?

    public override func load() {
        routeObserver = NotificationCenter.default.addObserver(
            forName: PingRadarLaunchRouter.routeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.jsRouteListenerReady else { return }
            if let route = PingRadarLaunchRouter.shared.consumePendingRoute(), !route.isEmpty {
                self.notifyListeners("deepRoute", data: ["route": route])
            }
        }
    }

    @objc func getPendingRoute(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["route": ""])
                return
            }
            self.jsRouteListenerReady = true
            let route = PingRadarLaunchRouter.shared.consumePendingRoute() ?? ""
            call.resolve(["route": route])
        }
    }

    deinit {
        if let obs = routeObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        stopBleInternal()
        stopWifiInternal()
        motionManager.stopDeviceMotionUpdates()
        motionManager.stopMagnetometerUpdates()
        stopOpticInternal()
    }

    private func currentWifiGen() -> Int {
        genLock.lock()
        let g = wifiScanGeneration
        genLock.unlock()
        return g
    }

    private func bumpWifiGen() -> Int {
        genLock.lock()
        wifiScanGeneration += 1
        let g = wifiScanGeneration
        genLock.unlock()
        return g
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

    private static let connectedLookupUUIDs: [CBUUID] = [
        "1800", "180A", "180F", "180D", "1812", "1802", "184E", "1853",
        "FE2C", "FE95", "FEE0", "FD5A", "FEED",
        "7905F431-B5CE-4E99-A40F-4B1E122D00D0",
        "D0611E78-BBB4-4591-A5F8-487910AE4366"
    ].map { CBUUID(string: $0) }

    private func beginBleScan(_ mgr: CBCentralManager) {
        if !isBleScanning {
            isBleScanning = true
            mgr.scanForPeripherals(
                withServices: nil,
                options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
            )
            startBleFlushTimer()
            startConnectedPollTimer(mgr)
            pollConnectedPeripherals(mgr)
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
        bleConnectedPollTimer?.cancel()
        bleConnectedPollTimer = nil
        cancelGattProbe(resolveResult: false)
        bleAutoProbedIds.removeAll()
        bleAutoProbeQueue.removeAll()
        bleAutoProbeCount = 0
        pendingBleUpdates.removeAll()
        blePacketCounts.removeAll()
        bleDeviceCache.removeAll()
        discoveredPeripherals.removeAll()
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

    private func startConnectedPollTimer(_ mgr: CBCentralManager) {
        bleConnectedPollTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: bleQueue)
        timer.schedule(deadline: .now() + 4.5, repeating: 5.0)
        timer.setEventHandler { [weak self, weak mgr] in
            guard let self, let mgr, self.isBleScanning else { return }
            self.pollConnectedPeripherals(mgr)
        }
        timer.resume()
        bleConnectedPollTimer = timer
    }

    private func pollConnectedPeripherals(_ mgr: CBCentralManager) {
        let connected = mgr.retrieveConnectedPeripherals(withServices: Self.connectedLookupUUIDs)
        var seen = Set<String>()
        var seenNames = Set<String>()
        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
        for p in connected {
            let id = p.identifier.uuidString
            guard !seen.contains(id) else { continue }
            seen.insert(id)
            let clean = sanitizeBleName(p.name)
            guard !clean.isEmpty else { continue }
            seenNames.insert(clean.lowercased())
            discoveredPeripherals[id] = p
            var cache = bleDeviceCache[id] ?? BleDeviceCache()
            cache.name = clean
            cache.connected = true
            cache.connectable = true
            if cache.brand.isEmpty || cache.hint.isEmpty {
                let inferred = inferFromName(clean)
                if cache.brand.isEmpty && !inferred.brand.isEmpty { cache.brand = inferred.brand }
                if cache.hint.isEmpty && !inferred.hint.isEmpty { cache.hint = inferred.hint }
            }
            bleDeviceCache[id] = cache
            if pendingBleUpdates[id] == nil {
                pendingBleUpdates[id] = [
                    "id": id,
                    "name": cache.name,
                    "rssi": cache.lastRssi > -65 ? cache.lastRssi : -46,
                    "connectable": true,
                    "connected": true,
                    "brand": cache.brand,
                    "hint": cache.hint,
                    "modelHint": cache.modelHint,
                    "modelRank": cache.rank,
                    "companyHex": cache.companyHex,
                    "packets": max(1, blePacketCounts[id] ?? 1),
                    "services": Array(cache.services),
                    "seenAt": nowMs
                ]
            }
        }

        // Also include active Bluetooth Classic/LE audio routes (AirPods, speakers, headphones)
        let btTypes: Set<AVAudioSession.Port> = [.bluetoothA2DP, .bluetoothHFP, .bluetoothLE]
        for out in AVAudioSession.sharedInstance().currentRoute.outputs where btTypes.contains(out.portType) {
            let clean = sanitizeBleName(out.portName)
            guard !clean.isEmpty, !seenNames.contains(clean.lowercased()) else { continue }
            // Avoid duplicating an already-discovered BLE peripheral with the same name
            let alreadyByName = bleDeviceCache.values.contains { $0.name.lowercased() == clean.lowercased() }
            guard !alreadyByName else { continue }
            let id = "audio-route-\(out.uid)"
            let inferred = inferFromName(clean)
            pendingBleUpdates[id] = [
                "id": id,
                "name": clean,
                "rssi": -44,
                "connectable": false,
                "connected": true,
                "brand": inferred.brand,
                "hint": inferred.hint.isEmpty ? "audio" : inferred.hint,
                "modelHint": "",
                "modelRank": 4,
                "companyHex": "",
                "packets": 1,
                "services": [],
                "seenAt": nowMs
            ]
        }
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
                bleConnectedPollTimer?.cancel()
                bleConnectedPollTimer = nil
            }
            notifyListeners("bleState", data: ["state": stateStr, "scanning": false])
        }
    }

    private func sanitizeBleName(_ raw: String?) -> String {
        guard let raw else { return "" }
        let cleaned = raw
            .replacingOccurrences(of: "\0", with: "")
            .components(separatedBy: .controlCharacters).joined()
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "(null)" || cleaned.lowercased() == "unknown" {
            return ""
        }
        return cleaned
    }

    private func inferFromName(_ name: String) -> (brand: String, hint: String) {
        let lower = name.lowercased()
        if lower.contains("airpods") || lower.contains("beats") { return ("Apple", "audio") }
        if lower.contains("apple watch") { return ("Apple", "watch") }
        if lower.contains("iphone") || lower.contains("ipad") || lower.contains("macbook") || lower.contains("imac") || lower.contains("mac ") { return ("Apple", "device") }
        if lower.contains("apple tv") || lower.contains("homepod") { return ("Apple", "media") }
        if lower.contains("airtag") { return ("Apple", "tracker") }
        if lower.contains("galaxy buds") { return ("Samsung", "audio") }
        if lower.contains("galaxy watch") { return ("Samsung", "watch") }
        if lower.contains("smarttag") { return ("Samsung", "tracker") }
        if lower.contains("samsung") || lower.contains("galaxy") { return ("Samsung", "device") }
        if lower.contains("jbl") || lower.contains("bose") || lower.contains("sony") || lower.contains("wh-") || lower.contains("wf-") || lower.contains("soundcore") || lower.contains("sennheiser") || lower.contains("jabra") || lower.contains("marshall") {
            return ("", "audio")
        }
        if lower.contains("garmin") || lower.contains("fitbit") || lower.contains("mi band") || lower.contains("amazfit") || lower.contains("watch") || lower.contains("whoop") {
            return ("", "watch")
        }
        if lower.contains("tile") || lower.contains("chipolo") { return ("", "tracker") }
        if lower.contains("tv") || lower.contains("webos") || lower.contains("bravia") || lower.contains("roku") || lower.contains("chromecast") {
            return ("", "media")
        }
        if lower.contains("keyboard") || lower.contains("mouse") || lower.contains("trackpad") || lower.contains("mx ") || lower.contains("logi") {
            return ("", "computer")
        }
        return ("", "")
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
        discoveredPeripherals[id] = peripheral

        let advName = sanitizeBleName(advertisementData[CBAdvertisementDataLocalNameKey] as? String)
        let periphName = sanitizeBleName(peripheral.name)
        let pktName = !advName.isEmpty ? advName : periphName
        let connectable = (advertisementData[CBAdvertisementDataIsConnectable] as? NSNumber)?.boolValue ?? false
        let txPower = (advertisementData[CBAdvertisementDataTxPowerLevelKey] as? NSNumber)?.intValue

        // Collect ALL Service UUID sources: primary, overflow, solicited, and serviceData keys
        var svcSet = Set<String>()
        if let list = advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] {
            for u in list { svcSet.insert(u.uuidString.uppercased()) }
        }
        if let list = advertisementData[CBAdvertisementDataOverflowServiceUUIDsKey] as? [CBUUID] {
            for u in list { svcSet.insert(u.uuidString.uppercased()) }
        }
        if let list = advertisementData[CBAdvertisementDataSolicitedServiceUUIDsKey] as? [CBUUID] {
            for u in list { svcSet.insert(u.uuidString.uppercased()) }
        }
        let serviceData = advertisementData[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data]
        if let serviceData {
            for u in serviceData.keys { svcSet.insert(u.uuidString.uppercased()) }
        }

        let mfgData = advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data
        let mfgFp = parseManufacturer(mfgData)
        let svcFp = parseServices(svcSet, serviceData: serviceData)

        // Pick best fingerprint from this packet (highest specificity rank wins)
        var best = mfgFp
        if svcFp.rank > best.rank {
            best = BleFingerprint(
                brand: !svcFp.brand.isEmpty ? svcFp.brand : mfgFp.brand,
                hint: !svcFp.hint.isEmpty ? svcFp.hint : mfgFp.hint,
                modelHint: !svcFp.modelHint.isEmpty ? svcFp.modelHint : mfgFp.modelHint,
                rank: svcFp.rank,
                companyHex: !mfgFp.companyHex.isEmpty ? mfgFp.companyHex : svcFp.companyHex
            )
        } else {
            if best.brand.isEmpty && !svcFp.brand.isEmpty { best.brand = svcFp.brand }
            if best.hint.isEmpty && !svcFp.hint.isEmpty { best.hint = svcFp.hint }
            if best.modelHint.isEmpty && !svcFp.modelHint.isEmpty { best.modelHint = svcFp.modelHint }
        }

        // On iOS, bluetoothd strips 0x004C ManufacturerData from nearby Apple Continuity devices
        // (iPhone/iPad/Mac/Watch on another Apple Account), leaving only TxPowerLevel (7..15 dBm).
        let isStrippedAppleContinuity = (mfgData == nil && svcSet.isEmpty && txPower != nil && txPower! >= 6 && txPower! <= 20)
        if best.rank == 0 && isStrippedAppleContinuity {
            best = BleFingerprint(brand: "Apple", hint: "device", modelHint: "Apple Device", rank: 1, companyHex: "")
        }

        // Cumulative per-peripheral cache prevents SCAN_RSP / ADV_IND clobbering
        var cache = bleDeviceCache[id] ?? BleDeviceCache()
        if !pktName.isEmpty && (cache.name.isEmpty || pktName.count >= cache.name.count) {
            cache.name = pktName
        }
        if !best.companyHex.isEmpty { cache.companyHex = best.companyHex }
        cache.services.formUnion(svcSet)
        if connectable { cache.connectable = true }

        // Only upgrade modelHint / hint / brand when rank improves or fills empty fields
        if best.rank > cache.rank {
            cache.rank = best.rank
            if !best.brand.isEmpty { cache.brand = best.brand }
            if !best.hint.isEmpty { cache.hint = best.hint }
            if !best.modelHint.isEmpty { cache.modelHint = best.modelHint }
        } else {
            if cache.brand.isEmpty && !best.brand.isEmpty { cache.brand = best.brand }
            if cache.hint.isEmpty && !best.hint.isEmpty { cache.hint = best.hint }
            if cache.modelHint.isEmpty && !best.modelHint.isEmpty { cache.modelHint = best.modelHint }
        }

        // Also enrich brand/hint from local name when available
        if !cache.name.isEmpty && (cache.brand.isEmpty || cache.hint.isEmpty || cache.hint == "device") {
            let inferred = inferFromName(cache.name)
            if cache.brand.isEmpty && !inferred.brand.isEmpty { cache.brand = inferred.brand }
            if (cache.hint.isEmpty || cache.hint == "device") && !inferred.hint.isEmpty { cache.hint = inferred.hint }
        }

        cache.lastRssi = rssiVal
        bleDeviceCache[id] = cache
        blePacketCounts[id, default: 0] += 1

        // Safely auto-identify nearby connectable Apple Continuity or very close empty-ad peripherals
        // (reads ONLY public unencrypted 180A Device Info + 1800 Device Name; never touches HID/ANCS)
        let isAppleCandidate = isStrippedAppleContinuity || (cache.brand == "Apple" && cache.rank < 3)
        let isVeryCloseEmpty = (mfgData == nil && svcSet.isEmpty && rssiVal >= -64)
        if cache.connectable && cache.name.isEmpty && cache.rank < 3 && ((rssiVal >= -75 && isAppleCandidate) || isVeryCloseEmpty) {
            enqueueAutoGattProbe(id: id)
        }

        var payload: [String: Any] = [
            "id": id,
            "name": cache.name,
            "rssi": rssiVal,
            "connectable": cache.connectable,
            "connected": cache.connected,
            "brand": cache.brand,
            "hint": cache.hint,
            "modelHint": cache.modelHint,
            "modelRank": cache.rank,
            "companyHex": cache.companyHex,
            "packets": blePacketCounts[id] ?? 1,
            "services": Array(cache.services),
            "seenAt": Int(Date().timeIntervalSince1970 * 1000)
        ]
        if let txPower { payload["txPower"] = txPower }
        pendingBleUpdates[id] = payload
    }

    // MARK: - Safe GATT Identification (Auto Apple 180A + Manual On-Demand)

    private func decodeAppleHardwareModel(_ raw: String) -> (name: String, hint: String)? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        let table: [String: String] = [
            "iPhone10,1": "iPhone 8", "iPhone10,4": "iPhone 8",
            "iPhone10,2": "iPhone 8 Plus", "iPhone10,5": "iPhone 8 Plus",
            "iPhone10,3": "iPhone X", "iPhone10,6": "iPhone X",
            "iPhone11,2": "iPhone XS", "iPhone11,4": "iPhone XS Max", "iPhone11,6": "iPhone XS Max", "iPhone11,8": "iPhone XR",
            "iPhone12,1": "iPhone 11", "iPhone12,3": "iPhone 11 Pro", "iPhone12,5": "iPhone 11 Pro Max", "iPhone12,8": "iPhone SE",
            "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12", "iPhone13,3": "iPhone 12 Pro", "iPhone13,4": "iPhone 12 Pro Max",
            "iPhone14,2": "iPhone 13 Pro", "iPhone14,3": "iPhone 13 Pro Max", "iPhone14,4": "iPhone 13 mini", "iPhone14,5": "iPhone 13",
            "iPhone14,6": "iPhone SE (3rd Gen)", "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus",
            "iPhone15,2": "iPhone 14 Pro", "iPhone15,3": "iPhone 14 Pro Max", "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus",
            "iPhone16,1": "iPhone 15 Pro", "iPhone16,2": "iPhone 15 Pro Max",
            "iPhone17,1": "iPhone 16 Pro", "iPhone17,2": "iPhone 16 Pro Max", "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,5": "iPhone 16e",
            "iPhone18,1": "iPhone 17 Pro", "iPhone18,2": "iPhone 17 Pro Max", "iPhone18,3": "iPhone 17", "iPhone18,4": "iPhone Air"
        ]
        if let exact = table[s] { return (exact, "device") }
        if s.hasPrefix("iPhone") { return ("iPhone", "device") }
        if s.hasPrefix("iPad") { return ("iPad", "device") }
        if s.hasPrefix("MacBookPro") { return ("MacBook Pro", "computer") }
        if s.hasPrefix("MacBookAir") { return ("MacBook Air", "computer") }
        if s.hasPrefix("Macmini") { return ("Mac mini", "computer") }
        if s.hasPrefix("iMac") { return ("iMac", "computer") }
        if s.hasPrefix("Mac") { return ("Mac", "computer") }
        if s.hasPrefix("Watch") { return ("Apple Watch", "watch") }
        if s.hasPrefix("AppleTV") { return ("Apple TV", "media") }
        if s.hasPrefix("AudioAccessory") { return ("HomePod", "audio") }
        if s.hasPrefix("RealityDevice") { return ("Apple Vision Pro", "device") }
        return nil
    }

    private func enqueueAutoGattProbe(id: String) {
        guard bleAutoProbeCount < 8, !bleAutoProbedIds.contains(id) else { return }
        bleAutoProbedIds.insert(id)
        bleAutoProbeQueue.append(id)
        if gattProbePeripheral == nil {
            bleQueue.asyncAfter(deadline: .now() + 0.45) { [weak self] in
                self?.drainAutoProbeQueue()
            }
        }
    }

    private func drainAutoProbeQueue() {
        guard isBleScanning, gattProbePeripheral == nil, bleAutoProbeCount < 8 else { return }
        guard let mgr = centralManager, mgr.state == .poweredOn else { return }
        while !bleAutoProbeQueue.isEmpty {
            let nextId = bleAutoProbeQueue.removeFirst()
            if let cache = bleDeviceCache[nextId], (!cache.name.isEmpty || cache.rank >= 3) {
                continue
            }
            if let peripheral = discoveredPeripherals[nextId] {
                bleAutoProbeCount += 1
                startGattProbe(peripheral: peripheral, manualCall: nil, timeoutSec: 2.4)
                return
            }
        }
    }

    private func startGattProbe(peripheral: CBPeripheral, manualCall: CAPPluginCall?, timeoutSec: Double) {
        guard let mgr = centralManager, mgr.state == .poweredOn else {
            manualCall?.resolve(["found": false])
            return
        }
        gattProbePeripheral = peripheral
        gattProbeCall = manualCall
        gattProbeIsManual = (manualCall != nil)
        gattProbeName = sanitizeBleName(peripheral.name)
        gattProbeManufacturer = ""
        gattProbeModel = ""
        gattPendingReads = 0
        gattPendingServices = 0
        peripheral.delegate = self

        let timeout = DispatchWorkItem { [weak self] in
            self?.finishGattProbe()
        }
        gattProbeTimeout = timeout
        bleQueue.asyncAfter(deadline: .now() + timeoutSec, execute: timeout)
        mgr.connect(peripheral, options: nil)
    }

    @objc func identifyBleDevice(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty else {
            call.resolve(["found": false])
            return
        }
        bleQueue.async { [weak self] in
            guard let self, let mgr = self.centralManager, mgr.state == .poweredOn else {
                call.resolve(["found": false])
                return
            }
            // User-triggered lookup preempts any in-flight probe cleanly
            self.cancelGattProbe(resolveResult: true)

            var target = self.discoveredPeripherals[id]
            if target == nil, let uuid = UUID(uuidString: id) {
                target = mgr.retrievePeripherals(withIdentifiers: [uuid]).first
            }
            guard let peripheral = target else {
                call.resolve(["found": false])
                return
            }
            self.startGattProbe(peripheral: peripheral, manualCall: call, timeoutSec: 3.5)
        }
    }

    private func cancelGattProbe(resolveResult: Bool) {
        gattProbeTimeout?.cancel()
        gattProbeTimeout = nil
        if let p = gattProbePeripheral {
            p.delegate = nil
            centralManager?.cancelPeripheralConnection(p)
        }
        if resolveResult, let call = gattProbeCall {
            call.resolve(["found": false])
        }
        gattProbePeripheral = nil
        gattProbeCall = nil
        gattProbeIsManual = false
        gattPendingReads = 0
        gattPendingServices = 0
    }

    private func finishGattProbe() {
        gattProbeTimeout?.cancel()
        gattProbeTimeout = nil
        let call = gattProbeCall
        let peripheral = gattProbePeripheral
        gattProbeCall = nil
        gattProbePeripheral = nil
        gattProbeIsManual = false
        gattPendingReads = 0
        gattPendingServices = 0

        if let p = peripheral {
            if gattProbeName.isEmpty {
                gattProbeName = sanitizeBleName(p.name)
            }
            p.delegate = nil
            centralManager?.cancelPeripheralConnection(p)

            let id = p.identifier.uuidString
            var cache = bleDeviceCache[id] ?? BleDeviceCache()

            // Decode Apple internal machine identifiers (e.g. "iPhone16,2" -> "iPhone 15 Pro Max")
            let decodedApple = decodeAppleHardwareModel(gattProbeModel)
            let friendlyModel = decodedApple?.name ?? gattProbeModel
            let cleanMfg: String
            if gattProbeManufacturer.lowercased().contains("apple") || decodedApple != nil {
                cleanMfg = "Apple"
            } else {
                cleanMfg = gattProbeManufacturer
            }

            let bestName: String
            if !gattProbeName.isEmpty {
                bestName = gattProbeName
            } else if !friendlyModel.isEmpty {
                if !cleanMfg.isEmpty && !friendlyModel.lowercased().contains(cleanMfg.lowercased()) && cleanMfg != "Apple" {
                    bestName = "\(cleanMfg) \(friendlyModel)"
                } else {
                    bestName = friendlyModel
                }
            } else {
                bestName = ""
            }

            if !bestName.isEmpty {
                cache.name = bestName
                let inferred = inferFromName(bestName)
                if cache.brand.isEmpty && !inferred.brand.isEmpty { cache.brand = inferred.brand }
                if (cache.hint.isEmpty || cache.hint == "device") && !inferred.hint.isEmpty { cache.hint = inferred.hint }
            }
            if !cleanMfg.isEmpty {
                cache.brand = cleanMfg
            }
            if let appleHint = decodedApple?.hint {
                cache.hint = appleHint
            }
            if !friendlyModel.isEmpty {
                cache.modelHint = friendlyModel
                cache.rank = max(cache.rank, 4)
            }
            bleDeviceCache[id] = cache

            let found = !bestName.isEmpty || !cleanMfg.isEmpty || !friendlyModel.isEmpty
            if found {
                let nowMs = Int(Date().timeIntervalSince1970 * 1000)
                notifyListeners("bleBatch", data: [
                    "devices": [[
                        "id": id,
                        "name": cache.name,
                        "rssi": cache.lastRssi,
                        "connectable": true,
                        "connected": cache.connected,
                        "brand": cache.brand,
                        "hint": cache.hint,
                        "modelHint": cache.modelHint,
                        "modelRank": cache.rank,
                        "companyHex": cache.companyHex,
                        "packets": max(1, blePacketCounts[id] ?? 1),
                        "services": Array(cache.services),
                        "seenAt": nowMs
                    ]]
                ])
            }
            call?.resolve([
                "found": found,
                "name": bestName,
                "manufacturer": cleanMfg,
                "model": friendlyModel
            ])
        } else {
            call?.resolve(["found": false])
        }

        // Advance to next queued nearby Apple peripheral if any
        if !bleAutoProbeQueue.isEmpty {
            bleQueue.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                self?.drainAutoProbeQueue()
            }
        }
    }

    public func peripheralDidUpdateName(_ peripheral: CBPeripheral) {
        let updated = sanitizeBleName(peripheral.name)
        guard !updated.isEmpty else { return }
        let id = peripheral.identifier.uuidString
        if peripheral.identifier == gattProbePeripheral?.identifier {
            gattProbeName = updated
        }
        var cache = bleDeviceCache[id] ?? BleDeviceCache()
        if cache.name.isEmpty || updated.count >= cache.name.count {
            cache.name = updated
            let inferred = inferFromName(updated)
            if cache.brand.isEmpty && !inferred.brand.isEmpty { cache.brand = inferred.brand }
            if (cache.hint.isEmpty || cache.hint == "device") && !inferred.hint.isEmpty { cache.hint = inferred.hint }
            bleDeviceCache[id] = cache
        }
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard peripheral.identifier == gattProbePeripheral?.identifier else { return }
        let pName = sanitizeBleName(peripheral.name)
        if !pName.isEmpty { gattProbeName = pName }
        peripheral.discoverServices([CBUUID(string: "180A"), CBUUID(string: "1800")])
    }

    public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard peripheral.identifier == gattProbePeripheral?.identifier else { return }
        finishGattProbe()
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard peripheral.identifier == gattProbePeripheral?.identifier else { return }
        let services = peripheral.services ?? []
        var discoveredAny = false
        for svc in services {
            let uuid = svc.uuid.uuidString.uppercased()
            if uuid == "180A" {
                discoveredAny = true
                gattPendingServices += 1
                peripheral.discoverCharacteristics([CBUUID(string: "2A29"), CBUUID(string: "2A24")], for: svc)
            } else if uuid == "1800" {
                discoveredAny = true
                gattPendingServices += 1
                peripheral.discoverCharacteristics([CBUUID(string: "2A00")], for: svc)
            }
        }
        if !discoveredAny { finishGattProbe() }
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard peripheral.identifier == gattProbePeripheral?.identifier else { return }
        gattPendingServices = max(0, gattPendingServices - 1)
        let wanted = Set(["2A00", "2A29", "2A24"])
        let chars = (service.characteristics ?? []).filter {
            wanted.contains($0.uuid.uuidString.uppercased()) && $0.properties.contains(.read)
        }
        for ch in chars {
            gattPendingReads += 1
            peripheral.readValue(for: ch)
        }
        if gattPendingServices == 0 && gattPendingReads == 0 {
            finishGattProbe()
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral.identifier == gattProbePeripheral?.identifier else { return }
        gattPendingReads = max(0, gattPendingReads - 1)
        if error == nil, let data = characteristic.value, !data.isEmpty {
            let str = sanitizeBleName(String(data: data, encoding: .utf8))
            if !str.isEmpty {
                switch characteristic.uuid.uuidString.uppercased() {
                case "2A00": gattProbeName = str
                case "2A29": gattProbeManufacturer = str
                case "2A24": gattProbeModel = str
                default: break
                }
            }
        }
        if gattPendingServices == 0 && gattPendingReads == 0 {
            finishGattProbe()
        }
    }

    // MARK: - Passive BLE Manufacturer & Service Fingerprinting

    private func decodeAppleAudioModel(_ modelId: UInt16) -> String {
        switch modelId {
        case 0x0220: return "AirPods"
        case 0x0F20: return "AirPods (2nd Gen)"
        case 0x1320: return "AirPods (3rd Gen)"
        case 0x1920: return "AirPods 4"
        case 0x1B20: return "AirPods 4 (ANC)"
        case 0x0E20: return "AirPods Pro"
        case 0x1420: return "AirPods Pro 2"
        case 0x2420: return "AirPods Pro 2 (USB-C)"
        case 0x2720: return "AirPods Pro 3"
        case 0x0A20: return "AirPods Max"
        case 0x1F20: return "AirPods Max (USB-C)"
        case 0x0320: return "Powerbeats³"
        case 0x0520: return "BeatsX"
        case 0x0620: return "Beats Solo³"
        case 0x0920: return "Beats Studio³"
        case 0x0B20: return "Powerbeats Pro"
        case 0x0C20: return "Beats Solo Pro"
        case 0x1020: return "Beats Flex"
        case 0x1120: return "Beats Studio Buds"
        case 0x1220: return "Beats Fit Pro"
        case 0x1620: return "Beats Studio Buds+"
        case 0x1720: return "Beats Studio Pro"
        case 0x1D20: return "Powerbeats Pro 2"
        case 0x2520: return "Beats Solo 4"
        case 0x2620: return "Beats Solo Buds"
        default: return "AirPods / Beats"
        }
    }

    private func parseAppleContinuity(_ data: Data, hex: String) -> BleFingerprint {
        var best = BleFingerprint(brand: "Apple", hint: "device", modelHint: "Apple Device", rank: 2, companyHex: hex)
        var idx = 2
        while idx + 1 < data.count {
            let tlvType = data[idx]
            let tlvLen = Int(data[idx + 1])
            let payloadStart = idx + 2
            let payloadEnd = min(data.count, payloadStart + tlvLen)
            let pLen = max(0, payloadEnd - payloadStart)
            var cand: BleFingerprint?

            switch tlvType {
            case 0x07:
                // Apple Proximity Pairing (AirPods / Beats / AirTag setup)
                if pLen >= 3 {
                    let sub = data[payloadStart]
                    let modelId = (UInt16(data[payloadStart + 1]) << 8) | UInt16(data[payloadStart + 2])
                    if sub == 0x05 && modelId == 0x0055 {
                        cand = BleFingerprint(brand: "Apple", hint: "tracker", modelHint: "AirTag", rank: 4, companyHex: hex)
                    } else {
                        let name = decodeAppleAudioModel(modelId)
                        cand = BleFingerprint(brand: "Apple", hint: "audio", modelHint: name, rank: name == "AirPods / Beats" ? 3 : 4, companyHex: hex)
                    }
                } else {
                    cand = BleFingerprint(brand: "Apple", hint: "audio", modelHint: "AirPods / Beats", rank: 3, companyHex: hex)
                }
            case 0x12:
                // Apple Find My / Offline Finding:
                // Length 0x19 (25 bytes) = separated tracker/AirTag beacon; length 0x02 = near-owner status
                if tlvLen >= 0x19 {
                    cand = BleFingerprint(brand: "Apple", hint: "tracker", modelHint: "AirTag / Find My", rank: 4, companyHex: hex)
                } else if pLen >= 1 && (data[payloadStart] & 0x30) == 0x10 {
                    cand = BleFingerprint(brand: "Apple", hint: "tracker", modelHint: "AirTag", rank: 4, companyHex: hex)
                } else {
                    cand = BleFingerprint(brand: "Apple", hint: "device", modelHint: "Apple Find My", rank: 2, companyHex: hex)
                }
            case 0x0B:
                cand = BleFingerprint(brand: "Apple", hint: "watch", modelHint: "Apple Watch", rank: 4, companyHex: hex)
            case 0x09:
                cand = BleFingerprint(brand: "Apple", hint: "media", modelHint: "Apple TV / AirPlay", rank: 3, companyHex: hex)
            case 0x0A:
                cand = BleFingerprint(brand: "Apple", hint: "media", modelHint: "Apple AirPlay", rank: 3, companyHex: hex)
            case 0x06:
                cand = BleFingerprint(brand: "Apple", hint: "smart", modelHint: "Apple HomeKit", rank: 3, companyHex: hex)
            case 0x05:
                cand = BleFingerprint(brand: "Apple", hint: "device", modelHint: "Apple AirDrop", rank: 3, companyHex: hex)
            case 0x0C:
                cand = BleFingerprint(brand: "Apple", hint: "device", modelHint: "iPhone / Mac", rank: 3, companyHex: hex)
            case 0x0D:
                cand = BleFingerprint(brand: "Apple", hint: "device", modelHint: "iPhone Hotspot", rank: 3, companyHex: hex)
            case 0x0E:
                cand = BleFingerprint(brand: "Apple", hint: "computer", modelHint: "Mac / iPad", rank: 3, companyHex: hex)
            case 0x0F:
                var label = "iPhone / iPad"
                var hint = "device"
                if pLen >= 2 {
                    switch data[payloadStart + 1] {
                    case 0x01, 0x06, 0x13: label = "Apple TV"; hint = "media"
                    case 0x05: label = "Apple Watch"; hint = "watch"
                    case 0x0B, 0x20: label = "HomePod"; hint = "audio"
                    default: break
                    }
                }
                cand = BleFingerprint(brand: "Apple", hint: hint, modelHint: label, rank: 3, companyHex: hex)
            case 0x10:
                cand = BleFingerprint(brand: "Apple", hint: "device", modelHint: "iPhone / iPad / Mac", rank: 2, companyHex: hex)
            case 0x02:
                cand = BleFingerprint(brand: "Apple", hint: "smart", modelHint: "iBeacon", rank: 3, companyHex: hex)
            default:
                break
            }

            if let cand, cand.rank > best.rank {
                best = cand
            }
            if tlvLen == 0 { break }
            idx = payloadStart + tlvLen
        }
        return best
    }

    private func parseManufacturer(_ data: Data?) -> BleFingerprint {
        guard let data, data.count >= 2 else { return BleFingerprint() }
        let companyId = UInt16(data[0]) | (UInt16(data[1]) << 8)
        let hex = String(format: "0x%04X", companyId)

        switch companyId {
        case 0x004C:
            return parseAppleContinuity(data, hex: hex)

        case 0x0006:
            // Microsoft CDP (Connected Devices Platform) & Swift Pair
            if data.count >= 4 && data[2] == 0x01 {
                switch data[3] & 0x3F {
                case 0x01: return BleFingerprint(brand: "Microsoft", hint: "media", modelHint: "Xbox", rank: 3, companyHex: hex)
                case 0x06: return BleFingerprint(brand: "Apple", hint: "device", modelHint: "iPhone", rank: 3, companyHex: hex)
                case 0x07: return BleFingerprint(brand: "Apple", hint: "device", modelHint: "iPad", rank: 3, companyHex: hex)
                case 0x08: return BleFingerprint(brand: "Android", hint: "device", modelHint: "Android", rank: 3, companyHex: hex)
                case 0x09: return BleFingerprint(brand: "Microsoft", hint: "computer", modelHint: "Windows PC", rank: 3, companyHex: hex)
                case 0x0C: return BleFingerprint(brand: "Linux", hint: "computer", modelHint: "Linux PC", rank: 3, companyHex: hex)
                case 0x0D: return BleFingerprint(brand: "Microsoft", hint: "smart", modelHint: "Windows IoT", rank: 3, companyHex: hex)
                case 0x0E: return BleFingerprint(brand: "Microsoft", hint: "computer", modelHint: "Surface Hub", rank: 3, companyHex: hex)
                case 0x0F: return BleFingerprint(brand: "Microsoft", hint: "computer", modelHint: "Windows Laptop", rank: 3, companyHex: hex)
                case 0x10: return BleFingerprint(brand: "Microsoft", hint: "computer", modelHint: "Windows Tablet", rank: 3, companyHex: hex)
                default: return BleFingerprint(brand: "Microsoft", hint: "computer", modelHint: "Windows PC", rank: 2, companyHex: hex)
                }
            }
            if data.count >= 3 && data[2] == 0x03 {
                return BleFingerprint(brand: "Microsoft", hint: "device", modelHint: "Swift Pair", rank: 2, companyHex: hex)
            }
            return BleFingerprint(brand: "Microsoft", hint: "computer", modelHint: "Windows PC", rank: 2, companyHex: hex)

        case 0x0075:
            // Samsung Electronics
            if data.count >= 4 && data[2] == 0x42 && data[3] == 0x01 {
                return BleFingerprint(brand: "Samsung", hint: "media", modelHint: "Samsung TV", rank: 3, companyHex: hex)
            }
            if data.count >= 5 && data[2] == 0x42 && data[3] == 0x04 {
                switch data[4] {
                case 0x01: return BleFingerprint(brand: "Samsung", hint: "audio", modelHint: "Galaxy Buds", rank: 3, companyHex: hex)
                case 0x02: return BleFingerprint(brand: "Samsung", hint: "watch", modelHint: "Galaxy Watch", rank: 3, companyHex: hex)
                default: return BleFingerprint(brand: "Samsung", hint: "device", modelHint: "Samsung Galaxy", rank: 2, companyHex: hex)
                }
            }
            return BleFingerprint(brand: "Samsung", hint: "device", modelHint: "Samsung", rank: 2, companyHex: hex)

        // Major Consumer Brands (Rank 2-3)
        case 0x00E0: return BleFingerprint(brand: "Google", hint: "device", modelHint: "Google", rank: 2, companyHex: hex)
        case 0x00C4: return BleFingerprint(brand: "LG", hint: "media", modelHint: "LG Smart TV", rank: 2, companyHex: hex)
        case 0x012D: return BleFingerprint(brand: "Sony", hint: "audio", modelHint: "Sony Audio", rank: 3, companyHex: hex)
        case 0x009E: return BleFingerprint(brand: "Bose", hint: "audio", modelHint: "Bose Audio", rank: 3, companyHex: hex)
        case 0x0057: return BleFingerprint(brand: "JBL", hint: "audio", modelHint: "JBL Audio", rank: 3, companyHex: hex)
        case 0x0494: return BleFingerprint(brand: "Sennheiser", hint: "audio", modelHint: "Sennheiser Audio", rank: 3, companyHex: hex)
        case 0x0067: return BleFingerprint(brand: "Jabra", hint: "audio", modelHint: "Jabra Audio", rank: 3, companyHex: hex)
        case 0x05A7: return BleFingerprint(brand: "Sonos", hint: "audio", modelHint: "Sonos", rank: 3, companyHex: hex)
        case 0x054C: return BleFingerprint(brand: "Marshall", hint: "audio", modelHint: "Marshall Audio", rank: 3, companyHex: hex)
        case 0x0103: return BleFingerprint(brand: "Bang & Olufsen", hint: "audio", modelHint: "B&O Audio", rank: 3, companyHex: hex)
        case 0x022B: return BleFingerprint(brand: "Bowers & Wilkins", hint: "audio", modelHint: "B&W Audio", rank: 3, companyHex: hex)
        case 0x0380: return BleFingerprint(brand: "Skullcandy", hint: "audio", modelHint: "Skullcandy", rank: 3, companyHex: hex)
        case 0x0767: return BleFingerprint(brand: "Shokz", hint: "audio", modelHint: "Shokz", rank: 3, companyHex: hex)
        case 0x0760: return BleFingerprint(brand: "Edifier", hint: "audio", modelHint: "Edifier", rank: 3, companyHex: hex)
        case 0x074F: return BleFingerprint(brand: "Soundcore", hint: "audio", modelHint: "Anker Soundcore", rank: 3, companyHex: hex)
        case 0x089A: return BleFingerprint(brand: "Anker / Eufy", hint: "smart", modelHint: "Anker / Eufy", rank: 2, companyHex: hex)
        case 0x0171: return BleFingerprint(brand: "Amazon", hint: "media", modelHint: "Amazon Echo / Fire", rank: 2, companyHex: hex)
        case 0x0087: return BleFingerprint(brand: "Garmin", hint: "watch", modelHint: "Garmin Watch", rank: 3, companyHex: hex)
        case 0x0157: return BleFingerprint(brand: "Amazfit / Xiaomi", hint: "watch", modelHint: "Mi Band / Amazfit", rank: 3, companyHex: hex)
        case 0x038F: return BleFingerprint(brand: "Xiaomi", hint: "smart", modelHint: "Xiaomi", rank: 2, companyHex: hex)
        case 0x027D: return BleFingerprint(brand: "Huawei", hint: "device", modelHint: "Huawei", rank: 2, companyHex: hex)
        case 0x0B28: return BleFingerprint(brand: "Honor", hint: "device", modelHint: "Honor", rank: 2, companyHex: hex)
        case 0x079A, 0x021A: return BleFingerprint(brand: "OPPO / OnePlus", hint: "device", modelHint: "OPPO / OnePlus", rank: 2, companyHex: hex)
        case 0x08A4: return BleFingerprint(brand: "Vivo", hint: "device", modelHint: "Vivo", rank: 2, companyHex: hex)
        case 0x0A12: return BleFingerprint(brand: "Nothing", hint: "audio", modelHint: "Nothing", rank: 2, companyHex: hex)
        case 0x0008, 0x0228: return BleFingerprint(brand: "Motorola / Lenovo", hint: "device", modelHint: "Lenovo / Motorola", rank: 2, companyHex: hex)
        case 0x0310: return BleFingerprint(brand: "Fitbit", hint: "watch", modelHint: "Fitbit", rank: 3, companyHex: hex)
        case 0x0781: return BleFingerprint(brand: "Oura", hint: "watch", modelHint: "Oura Ring", rank: 3, companyHex: hex)
        case 0x07A0: return BleFingerprint(brand: "WHOOP", hint: "watch", modelHint: "WHOOP Band", rank: 3, companyHex: hex)
        case 0x006B: return BleFingerprint(brand: "Polar", hint: "watch", modelHint: "Polar Watch", rank: 3, companyHex: hex)
        case 0x009F: return BleFingerprint(brand: "Suunto", hint: "watch", modelHint: "Suunto Watch", rank: 3, companyHex: hex)
        case 0x03FF: return BleFingerprint(brand: "Withings", hint: "watch", modelHint: "Withings", rank: 3, companyHex: hex)
        case 0x02D5, 0x067C, 0xFEED: return BleFingerprint(brand: "Tile", hint: "tracker", modelHint: "Tile Tracker", rank: 4, companyHex: hex)
        case 0x0822: return BleFingerprint(brand: "Chipolo", hint: "tracker", modelHint: "Chipolo Tracker", rank: 4, companyHex: hex)
        case 0x069A: return BleFingerprint(brand: "Pebblebee", hint: "tracker", modelHint: "Pebblebee Tracker", rank: 4, companyHex: hex)
        case 0x00DA: return BleFingerprint(brand: "Logitech", hint: "computer", modelHint: "Logitech", rank: 3, companyHex: hex)
        case 0x02C5: return BleFingerprint(brand: "Razer", hint: "computer", modelHint: "Razer", rank: 3, companyHex: hex)
        case 0x032B: return BleFingerprint(brand: "Corsair", hint: "computer", modelHint: "Corsair", rank: 3, companyHex: hex)
        case 0x0111: return BleFingerprint(brand: "SteelSeries", hint: "audio", modelHint: "SteelSeries", rank: 3, companyHex: hex)
        case 0x0174: return BleFingerprint(brand: "Wacom", hint: "computer", modelHint: "Wacom", rank: 3, companyHex: hex)
        case 0x0078: return BleFingerprint(brand: "Dell", hint: "computer", modelHint: "Dell PC", rank: 2, companyHex: hex)
        case 0x0065: return BleFingerprint(brand: "HP", hint: "computer", modelHint: "HP", rank: 2, companyHex: hex)
        case 0x0002: return BleFingerprint(brand: "Intel", hint: "computer", modelHint: "Intel PC", rank: 2, companyHex: hex)
        case 0x021D: return BleFingerprint(brand: "ASUS", hint: "computer", modelHint: "ASUS", rank: 2, companyHex: hex)
        case 0x0099: return BleFingerprint(brand: "Acer", hint: "computer", modelHint: "Acer", rank: 2, companyHex: hex)
        case 0x01AB, 0x058E: return BleFingerprint(brand: "Meta", hint: "device", modelHint: "Meta / Quest", rank: 3, companyHex: hex)
        case 0x0553: return BleFingerprint(brand: "Nintendo", hint: "media", modelHint: "Nintendo", rank: 3, companyHex: hex)
        case 0x055D: return BleFingerprint(brand: "Valve", hint: "media", modelHint: "Steam Deck / Valve", rank: 3, companyHex: hex)
        case 0x00DD, 0x01DA: return BleFingerprint(brand: "Philips", hint: "smart", modelHint: "Philips Hue", rank: 3, companyHex: hex)
        case 0x03B5: return BleFingerprint(brand: "Dyson", hint: "smart", modelHint: "Dyson", rank: 3, companyHex: hex)
        case 0x00DC: return BleFingerprint(brand: "Oral-B", hint: "smart", modelHint: "Oral-B", rank: 3, companyHex: hex)
        case 0x02A6: return BleFingerprint(brand: "Bosch", hint: "smart", modelHint: "Bosch", rank: 2, companyHex: hex)
        case 0x01A9: return BleFingerprint(brand: "IKEA", hint: "smart", modelHint: "IKEA Smart", rank: 2, companyHex: hex)
        case 0x003A: return BleFingerprint(brand: "Panasonic", hint: "media", modelHint: "Panasonic", rank: 2, companyHex: hex)
        case 0x0012: return BleFingerprint(brand: "Toshiba", hint: "media", modelHint: "Toshiba", rank: 2, companyHex: hex)
        case 0x013E: return BleFingerprint(brand: "Canon", hint: "camera", modelHint: "Canon", rank: 3, companyHex: hex)
        case 0x0399: return BleFingerprint(brand: "Nikon", hint: "camera", modelHint: "Nikon", rank: 3, companyHex: hex)
        case 0x04D8: return BleFingerprint(brand: "Fujifilm", hint: "camera", modelHint: "Fujifilm", rank: 3, companyHex: hex)
        case 0x02F2: return BleFingerprint(brand: "GoPro", hint: "camera", modelHint: "GoPro", rank: 3, companyHex: hex)
        case 0x08AA: return BleFingerprint(brand: "DJI", hint: "camera", modelHint: "DJI", rank: 3, companyHex: hex)
        case 0x0804: return BleFingerprint(brand: "Insta360", hint: "camera", modelHint: "Insta360", rank: 3, companyHex: hex)
        case 0x0969: return BleFingerprint(brand: "SwitchBot", hint: "smart", modelHint: "SwitchBot", rank: 3, companyHex: hex)
        case 0x07D0: return BleFingerprint(brand: "Tuya", hint: "smart", modelHint: "Tuya Smart", rank: 3, companyHex: hex)
        case 0x0BA9: return BleFingerprint(brand: "Shelly", hint: "smart", modelHint: "Shelly Smart", rank: 3, companyHex: hex)
        case 0x072F: return BleFingerprint(brand: "Aqara", hint: "smart", modelHint: "Aqara Smart", rank: 3, companyHex: hex)
        case 0x0A1C: return BleFingerprint(brand: "Govee", hint: "smart", modelHint: "Govee LED", rank: 3, companyHex: hex)
        case 0x0451: return BleFingerprint(brand: "Nanoleaf", hint: "smart", modelHint: "Nanoleaf", rank: 3, companyHex: hex)
        case 0x082D: return BleFingerprint(brand: "TP-Link", hint: "smart", modelHint: "TP-Link Tapo", rank: 3, companyHex: hex)
        case 0x059F: return BleFingerprint(brand: "Nuki", hint: "smart", modelHint: "Nuki Smart Lock", rank: 3, companyHex: hex)
        case 0x005C: return BleFingerprint(brand: "Belkin", hint: "smart", modelHint: "Belkin", rank: 2, companyHex: hex)
        case 0x0242: return BleFingerprint(brand: "Tesla", hint: "device", modelHint: "Tesla", rank: 3, companyHex: hex)
        case 0x0098: return BleFingerprint(brand: "BMW", hint: "device", modelHint: "BMW", rank: 3, companyHex: hex)
        case 0x019A: return BleFingerprint(brand: "Mercedes-Benz", hint: "device", modelHint: "Mercedes-Benz", rank: 3, companyHex: hex)
        case 0x023F: return BleFingerprint(brand: "Volkswagen", hint: "device", modelHint: "Volkswagen", rank: 3, companyHex: hex)
        case 0x0144: return BleFingerprint(brand: "Ford", hint: "device", modelHint: "Ford", rank: 3, companyHex: hex)
        case 0x04D5: return BleFingerprint(brand: "Segway", hint: "device", modelHint: "Segway / Ninebot", rank: 3, companyHex: hex)

        // BLE Chipsets (Rank 1 — yields to any Service UUID or LocalName)
        case 0x0059: return BleFingerprint(brand: "Nordic", hint: "smart", modelHint: "Nordic", rank: 1, companyHex: hex)
        case 0x02E5: return BleFingerprint(brand: "Espressif", hint: "smart", modelHint: "Espressif IoT", rank: 1, companyHex: hex)
        case 0x005D: return BleFingerprint(brand: "Realtek", hint: "device", modelHint: "Realtek", rank: 1, companyHex: hex)
        case 0x001D, 0x000A, 0x00D7: return BleFingerprint(brand: "Qualcomm", hint: "audio", modelHint: "Qualcomm", rank: 1, companyHex: hex)
        case 0x000F: return BleFingerprint(brand: "Broadcom", hint: "device", modelHint: "Broadcom", rank: 1, companyHex: hex)
        case 0x000D: return BleFingerprint(brand: "Texas Instruments", hint: "smart", modelHint: "TI Sensor", rank: 1, companyHex: hex)
        case 0x0046: return BleFingerprint(brand: "MediaTek", hint: "device", modelHint: "MediaTek", rank: 1, companyHex: hex)
        case 0x02FF: return BleFingerprint(brand: "Silicon Labs", hint: "smart", modelHint: "Silicon Labs", rank: 1, companyHex: hex)
        case 0x0009, 0x0131: return BleFingerprint(brand: "Infineon", hint: "smart", modelHint: "Infineon", rank: 1, companyHex: hex)
        case 0x00D2: return BleFingerprint(brand: "Renesas / Dialog", hint: "smart", modelHint: "Dialog Smart", rank: 1, companyHex: hex)
        case 0x0211: return BleFingerprint(brand: "Telink", hint: "smart", modelHint: "Telink Smart", rank: 1, companyHex: hex)
        case 0x0030: return BleFingerprint(brand: "STMicro", hint: "smart", modelHint: "STMicro Sensor", rank: 1, companyHex: hex)
        case 0x0025: return BleFingerprint(brand: "NXP", hint: "smart", modelHint: "NXP", rank: 1, companyHex: hex)
        case 0x04F7: return BleFingerprint(brand: "Goodix", hint: "watch", modelHint: "Goodix", rank: 1, companyHex: hex)
        case 0x0094: return BleFingerprint(brand: "Airoha", hint: "audio", modelHint: "Airoha Audio", rank: 1, companyHex: hex)
        case 0x02B0: return BleFingerprint(brand: "Bestechnic", hint: "audio", modelHint: "BES Audio", rank: 1, companyHex: hex)
        case 0x05F0: return BleFingerprint(brand: "Beken", hint: "smart", modelHint: "Beken Smart", rank: 1, companyHex: hex)

        default:
            return BleFingerprint(brand: "", hint: "", modelHint: "", rank: 0, companyHex: hex)
        }
    }

    private func parseServices(_ uuids: Set<String>, serviceData: [CBUUID: Data]?) -> BleFingerprint {
        var best = BleFingerprint()
        func consider(_ brand: String, _ hint: String, _ model: String, _ rank: Int) {
            if rank > best.rank {
                best = BleFingerprint(brand: brand, hint: hint, modelHint: model, rank: rank, companyHex: "")
            }
        }

        for raw in uuids {
            let u = raw.uppercased()
            // 128-bit well-known prefixes first
            if u.hasPrefix("7DFC9000") { consider("Apple", "tracker", "AirTag / Find My", 4); continue }
            if u.hasPrefix("7905F431") || u.hasPrefix("D0611E78") { consider("Apple", "device", "Apple Device", 2); continue }
            if u.hasPrefix("ADABFB00") { consider("Fitbit", "watch", "Fitbit", 3); continue }
            if u.hasPrefix("6E400001") { consider("Nordic", "smart", "Nordic Smart", 2); continue }

            // Normalize 16-bit UUID (either "FE2C" or "0000FE2C-0000-1000-8000-00805F9B34FB")
            let short: String
            if u.count == 4 {
                short = u
            } else if u.hasPrefix("0000") && u.count >= 8 {
                let start = u.index(u.startIndex, offsetBy: 4)
                let end = u.index(u.startIndex, offsetBy: 8)
                short = String(u[start..<end])
            } else {
                continue
            }

            switch short {
            case "FD5A": consider("Samsung", "tracker", "Samsung SmartTag", 4)
            case "FEED", "FEEC": consider("Tile", "tracker", "Tile Tracker", 4)
            case "FE33", "FD65": consider("Chipolo", "tracker", "Chipolo Tracker", 4)
            case "FD44": consider("Apple", "tracker", "Find My Accessory", 4)
            case "FDAA": consider("Google", "tracker", "Google Find My", 4)
            case "FE2C": consider("Google", "audio", "Google Fast Pair", 3)
            case "FE9F": consider("Google", "media", "Google Cast", 3)
            case "FCF1": consider("Google", "device", "Google Nearby", 3)
            case "FE95": consider("Xiaomi", "smart", "Xiaomi Smart", 3)
            case "FEE0", "FEE1": consider("Xiaomi / Amazfit", "watch", "Mi Band / Amazfit", 3)
            case "FD59", "FE02": consider("Samsung", "device", "Samsung Galaxy", 3)
            case "FE0F": consider("Philips", "smart", "Philips Hue", 3)
            case "FFF6": consider("Matter", "smart", "Matter Smart", 3)
            case "FD50", "A201", "1910": consider("Tuya", "smart", "Tuya Smart", 3)
            case "FD3D": consider("SwitchBot", "smart", "SwitchBot", 3)
            case "FE03", "FD8D", "FD6C": consider("Amazon", "media", "Amazon Echo / Fire", 3)
            case "FE07": consider("Sonos", "audio", "Sonos", 3)
            case "FEBE": consider("Bose", "audio", "Bose Audio", 3)
            case "FDDF": consider("JBL", "audio", "JBL Audio", 3)
            case "FDCE": consider("Anker", "audio", "Anker Soundcore", 3)
            case "FEA0": consider("Roku", "media", "Roku TV", 3)
            case "FD5F", "FEB8": consider("Meta", "device", "Meta / Ray-Ban", 3)
            case "FDEE", "FE86", "FD49": consider("Huawei", "device", "Huawei", 3)
            case "FE8F": consider("LG", "media", "LG Smart TV", 3)
            case "FD2D": consider("Dyson", "smart", "Dyson", 3)
            case "FCD2": consider("BTHome", "smart", "BTHome Sensor", 3)
            case "FE58": consider("Garmin", "watch", "Garmin", 3)
            case "FD62": consider("Fitbit", "watch", "Fitbit", 3)
            case "FEE7": consider("Polar", "watch", "Polar", 3)
            case "EC88": consider("Govee", "smart", "Govee LED", 3)
            case "FEAA": consider("Google", "smart", "Eddystone Beacon", 2)
            case "FD6F": consider("", "smart", "Proximity Beacon", 2)
            case "180D": consider("", "watch", "Heart Rate Sensor", 3)
            case "1812": consider("", "computer", "Keyboard / Mouse", 3)
            case "184E", "184D", "1853", "184F": consider("", "audio", "LE Audio", 3)
            case "181C", "181D": consider("", "smart", "Smart Scale", 3)
            case "1810": consider("", "smart", "Health Monitor", 3)
            case "1816", "1818": consider("", "watch", "Fitness Sensor", 3)
            case "1802", "1803": consider("", "tracker", "Find Me Tag", 2)
            case "FE59", "FFE0": consider("", "smart", "Smart Sensor", 2)
            case "180F", "180A": consider("", "device", "", 1)
            default: break
            }
        }
        return best
    }

    // MARK: - Deep Local Network Scanner (ICMP Ping + Multi-Port TCP + Reverse DNS + HTTP Banner + Bonjour)

    private static let bonjourTypes: [(type: String, category: String)] = [
        ("_airplay._tcp", "media"),
        ("_raop._tcp", "speaker"),
        ("_googlecast._tcp", "media"),
        ("_hap._tcp", "smart"),
        ("_matter._tcp", "smart"),
        ("_ipp._tcp", "printer"),
        ("_ipps._tcp", "printer"),
        ("_printer._tcp", "printer"),
        ("_rtsp._tcp", "camera"),
        ("_http._tcp", "web"),
        ("_https._tcp", "web"),
        ("_smb._tcp", "computer"),
        ("_ssh._tcp", "computer"),
        ("_companion-link._tcp", "apple"),
        ("_spotify-connect._tcp", "speaker"),
        ("_sonos._tcp", "speaker"),
        ("_esphomelib._tcp", "smart")
    ]

    private func localWifiInterface() -> (ip: String, prefix: String, hostOctet: Int, subnetLabel: String)? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }
        var fallback: (ip: String, prefix: String, hostOctet: Int, subnetLabel: String)?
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
                if name == "en0" || name == "en1" || name == "en2" {
                    var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                    if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &hostname, socklen_t(hostname.count), nil, 0, NI_NUMERICHOST) == 0 {
                        let ip = String(cString: hostname)
                        if !ip.hasPrefix("169.254.") && !ip.hasPrefix("127.") && ip != "0.0.0.0" {
                            let parts = ip.split(separator: ".")
                            if parts.count == 4, let last = Int(parts[3]) {
                                let prefix = "\(parts[0]).\(parts[1]).\(parts[2])"
                                let info = (ip, prefix, last, "\(prefix).0/24")
                                if name == "en0" { return info }
                                if fallback == nil { fallback = info }
                            }
                        }
                    }
                }
            }
            ptr = iface.ifa_next
        }
        return fallback
    }

    @objc func startWifiScan(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let selfName = UIDevice.current.name
            let selfOs = "iOS \(UIDevice.current.systemVersion)"
            for svc in self.resolvingServices {
                svc.stop()
                svc.delegate = nil
            }
            self.resolvingServices.removeAll()

            self.netQueue.async { [weak self] in
                guard let self else { return }
                self.stopWifiInternal()
                let gen = self.bumpWifiGen()
                let local = self.localWifiInterface()

                let monitor = NWPathMonitor()
                monitor.pathUpdateHandler = { [weak self] path in
                    guard let self, self.currentWifiGen() == gen else { return }
                    let onWifi = path.status == .satisfied && path.usesInterfaceType(.wifi)
                    self.notifyListeners("wifiStatus", data: [
                        "onWifi": onWifi,
                        "localIp": local?.ip ?? "",
                        "subnet": local?.subnetLabel ?? ""
                    ])
                }
                monitor.start(queue: self.netQueue)
                self.pathMonitor = monitor

                // Record This iPhone immediately
                if let local {
                    var rec = LanHostRecord(ip: local.ip)
                    rec.isSelf = true
                    rec.hostname = selfName
                    rec.banner = selfOs
                    rec.rttMs = 0
                    rec.seenAt = Int(Date().timeIntervalSince1970 * 1000)
                    self.lanHosts[local.ip] = rec
                    self.scheduleWifiEmit(immediate: true)
                }

                // Layer 1: Extended 17-service Bonjour / mDNS discovery + NetService IPv4 resolution
                for entry in Self.bonjourTypes {
                    let params = NWParameters()
                    params.includePeerToPeer = false
                    let browser = NWBrowser(for: .bonjour(type: entry.type, domain: "local."), using: params)
                    browser.browseResultsChangedHandler = { [weak self] results, _ in
                        guard let self, self.currentWifiGen() == gen else { return }
                        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
                        for result in results {
                            if case .service(let name, let type, let domain, _) = result.endpoint {
                                let key = "mdns|\(name)|\(type)"
                                if !self.resolvedBonjourKeys.contains(key) {
                                    self.unresolvedBonjour[key] = [
                                        "id": key,
                                        "name": name,
                                        "ip": "",
                                        "hostname": name,
                                        "banner": "",
                                        "serviceType": type,
                                        "ports": [],
                                        "rttMs": -1,
                                        "category": entry.category,
                                        "source": "bonjour",
                                        "seenAt": nowMs
                                    ]
                                }
                                if !self.startedResolvingKeys.contains(key) {
                                    self.startedResolvingKeys.insert(key)
                                    let nsType = type.hasSuffix(".") ? type : "\(type)."
                                    let nsDomain = domain.isEmpty ? "local." : (domain.hasSuffix(".") ? domain : "\(domain).")
                                    DispatchQueue.main.async { [weak self] in
                                        guard let self, self.currentWifiGen() == gen else { return }
                                        let svc = NetService(domain: nsDomain, type: nsType, name: name)
                                        svc.delegate = self
                                        svc.schedule(in: .main, forMode: .common)
                                        svc.resolve(withTimeout: 2.5)
                                        self.resolvingServices.append(svc)
                                    }
                                }
                            }
                        }
                        self.scheduleWifiEmit()
                    }
                    browser.start(queue: self.netQueue)
                    self.browsers.append(browser)
                }

                // Layers 2-5: 3-Wave ICMP + Unicast NetBIOS 137 + Multi-Port TCP + Deep 23-Port Fingerprint + Reverse DNS + HTTP Banner
                if let local {
                    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                        self?.runDeepLanSweep(prefix: local.prefix, myOctet: local.hostOctet, gen: gen)
                    }
                } else {
                    self.notifyListeners("wifiProgress", data: ["progress": 100])
                }

                call.resolve([
                    "scanning": true,
                    "localIp": local?.ip ?? "",
                    "subnet": local?.subnetLabel ?? ""
                ])
            }
        }
    }

    public func netServiceDidResolveAddress(_ sender: NetService) {
        guard let addrs = sender.addresses else { return }
        var resolvedIp: String?
        for data in addrs {
            data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress, raw.count >= MemoryLayout<sockaddr>.size else { return }
                let sa = base.assumingMemoryBound(to: sockaddr.self)
                if sa.pointee.sa_family == UInt8(AF_INET), raw.count >= MemoryLayout<sockaddr_in>.size {
                    var sin = base.assumingMemoryBound(to: sockaddr_in.self).pointee
                    var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                    if inet_ntop(AF_INET, &sin.sin_addr, &ipBuf, socklen_t(INET_ADDRSTRLEN)) != nil {
                        let ip = String(cString: ipBuf)
                        if !ip.hasPrefix("127.") && !ip.hasPrefix("169.254.") && ip != "0.0.0.0" {
                            resolvedIp = ip
                        }
                    }
                }
            }
            if resolvedIp != nil { break }
        }
        guard let ip = resolvedIp else { return }

        let rawType = sender.type.hasSuffix(".") ? String(sender.type.dropLast()) : sender.type
        let svcName = sender.name
        let svcHost = (sender.hostName ?? "")
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
            .replacingOccurrences(of: ".local", with: "")
        let svcPort: UInt16? = (sender.port > 0 && sender.port <= 65535) ? UInt16(sender.port) : nil
        let cat = Self.bonjourTypes.first(where: { $0.type == rawType })?.category ?? "device"
        let bKey = "mdns|\(svcName)|\(rawType)"
        sender.stop()
        sender.delegate = nil
        resolvingServices.removeAll { $0 === sender }

        netQueue.async { [weak self] in
            guard let self else { return }
            self.resolvedBonjourKeys.insert(bKey)
            self.unresolvedBonjour.removeValue(forKey: bKey)
            var rec = self.lanHosts[ip] ?? LanHostRecord(ip: ip)
            if rec.bonjourName.isEmpty || cat == "camera" || cat == "media" || cat == "speaker" || cat == "printer" {
                rec.bonjourName = svcName
                rec.bonjourService = rawType
                rec.bonjourCategory = cat
            }
            if rec.hostname.isEmpty && !svcHost.isEmpty {
                rec.hostname = svcHost
            }
            if let p = svcPort {
                rec.ports.insert(p)
            }
            rec.seenAt = Int(Date().timeIntervalSince1970 * 1000)
            self.lanHosts[ip] = rec
            self.scheduleWifiEmit()
        }
    }

    public func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
        sender.stop()
        sender.delegate = nil
        resolvingServices.removeAll { $0 === sender }
    }

    private func runDeepLanSweep(prefix: String, myOctet: Int, gen: Int) {
        let isCancelled = { [weak self] () -> Bool in
            guard let self else { return true }
            return self.currentWifiGen() != gen
        }

        let targetIps = (1...254).filter { $0 != myOctet }.map { "\(prefix).\($0)" }
        var aliveRtt: [String: Int] = [:]
        var hostPorts: [String: Set<UInt16>] = [:]

        // Phase A (0% -> 34%): Fast 3-Wave ICMP Ping Sweep across ALL 254 IPs
        // Wakes sleeping Wi-Fi phones/tablets/TVs across multiple DTIM beacon intervals.
        notifyListeners("wifiProgress", data: ["progress": 10])
        PosixLanProber.icmpSweep(ips: targetIps, durationMs: 1650, shouldCancel: isCancelled) { [weak self] ip, rtt in
            aliveRtt[ip] = rtt
            self?.netQueue.async {
                guard let self, self.currentWifiGen() == gen else { return }
                self.mergeLanHost(ip: ip, ports: [], rttMs: rtt)
            }
        }
        if isCancelled() { return }
        notifyListeners("wifiProgress", data: ["progress": 34])

        // Phase B (34% -> 46%): Unicast NetBIOS Name Service (UDP 137) sweep
        // Catches Windows PCs, Macs, NAS boxes, and printers even when ICMP & TCP are firewalled, and grabs exact names.
        PosixLanProber.netbiosSweep(ips: targetIps, durationMs: 650, shouldCancel: isCancelled) { [weak self] ip, nbName, rtt in
            if aliveRtt[ip] == nil { aliveRtt[ip] = rtt }
            self?.netQueue.async {
                guard let self, self.currentWifiGen() == gen else { return }
                self.mergeLanHost(ip: ip, ports: [], rttMs: rtt, netbiosName: nbName)
            }
        }
        if isCancelled() { return }
        notifyListeners("wifiProgress", data: ["progress": 46])

        // Phase C (46% -> 78%): Concurrent POSIX Non-Blocking TCP Sweep for hosts that silently block ICMP
        // Checks open ports AND RST (ECONNREFUSED) responses across 8 high-yield device ports.
        let remainingIps = targetIps.filter { aliveRtt[$0] == nil }
        let discoveryPorts: [UInt16] = [80, 443, 62078, 5357, 445, 554, 8008, 135]
        let chunkSize = 16 // 16 IPs * 8 ports = 128 sockets per poll batch (well under iOS fd limit)
        var offset = 0
        while offset < remainingIps.count && !isCancelled() {
            let chunk = Array(remainingIps[offset..<min(offset + chunkSize, remainingIps.count)])
            var pairs: [(String, UInt16)] = []
            pairs.reserveCapacity(chunk.count * discoveryPorts.count)
            for ip in chunk {
                for p in discoveryPorts { pairs.append((ip, p)) }
            }
            let hits = PosixLanProber.tcpBatchProbe(targets: pairs, timeoutMs: 440, shouldCancel: isCancelled)
            for hit in hits {
                if aliveRtt[hit.ip] == nil {
                    aliveRtt[hit.ip] = hit.rttMs
                }
                if hit.open {
                    hostPorts[hit.ip, default: []].insert(hit.port)
                }
            }
            let newlyFound = Set(hits.map { $0.ip })
            if !newlyFound.isEmpty {
                netQueue.async { [weak self] in
                    guard let self, self.currentWifiGen() == gen else { return }
                    for ip in newlyFound {
                        self.mergeLanHost(
                            ip: ip,
                            ports: Array(hostPorts[ip] ?? []),
                            rttMs: aliveRtt[ip] ?? 2
                        )
                    }
                }
            }
            offset += chunkSize
            let pct = 46 + Int((Double(min(offset, remainingIps.count)) / Double(max(1, remainingIps.count))) * 32.0)
            notifyListeners("wifiProgress", data: ["progress": min(78, pct)])
        }
        if isCancelled() { return }

        // Phase D (78% -> 100%): Deep 23-Port Fingerprint + Reverse DNS + HTTP Banner Grab on ALL live hosts (incl. Bonjour-resolved!)
        var allLiveSet = Set(aliveRtt.keys)
        netQueue.sync {
            for (ip, rec) in self.lanHosts where !rec.isSelf {
                allLiveSet.insert(ip)
            }
        }
        let liveIps = Array(allLiveSet).sorted()
        let sigPorts: [UInt16] = [
            554, 8554, 8000, 37777, 8899,
            62078, 7000, 5000, 8008, 8009,
            80, 443, 8080, 8443,
            9100, 631, 445, 5357, 22, 53, 5555, 6668, 1400
        ]

        for (idx, ip) in liveIps.enumerated() {
            if isCancelled() { return }
            let pairs = sigPorts.map { (ip, $0) }
            let portHits = PosixLanProber.tcpBatchProbe(targets: pairs, timeoutMs: 320, shouldCancel: isCancelled)
            var ports = hostPorts[ip] ?? []
            for h in portHits where h.open { ports.insert(h.port) }
            let sortedPorts = Array(ports).sorted()

            let rdns = PosixLanProber.reverseDns(ip: ip)
            var banner = ""
            if sortedPorts.contains(80) {
                banner = PosixLanProber.grabHttpBanner(ip: ip, port: 80)
            } else if sortedPorts.contains(8080) {
                banner = PosixLanProber.grabHttpBanner(ip: ip, port: 8080)
            }

            let rtt = aliveRtt[ip] ?? (portHits.first?.rttMs ?? 2)
            netQueue.async { [weak self] in
                guard let self, self.currentWifiGen() == gen else { return }
                self.mergeLanHost(ip: ip, ports: sortedPorts, rttMs: rtt, hostname: rdns, banner: banner)
            }

            let pct = 78 + Int((Double(idx + 1) / Double(max(1, liveIps.count))) * 22.0)
            notifyListeners("wifiProgress", data: ["progress": min(99, pct)])
        }

        if !isCancelled() {
            netQueue.async { [weak self] in
                self?.scheduleWifiEmit(immediate: true)
            }
            notifyListeners("wifiProgress", data: ["progress": 100])
        }
    }

    private func mergeLanHost(
        ip: String,
        ports: [UInt16],
        rttMs: Int,
        hostname: String = "",
        netbiosName: String = "",
        banner: String = ""
    ) {
        var rec = lanHosts[ip] ?? LanHostRecord(ip: ip)
        for p in ports { rec.ports.insert(p) }
        if rttMs >= 0 && (rec.rttMs < 0 || rttMs < rec.rttMs) {
            rec.rttMs = rttMs
        }
        if !hostname.isEmpty { rec.hostname = hostname }
        if !netbiosName.isEmpty { rec.netbiosName = netbiosName }
        if !banner.isEmpty { rec.banner = banner }
        rec.seenAt = Int(Date().timeIntervalSince1970 * 1000)
        lanHosts[ip] = rec
        scheduleWifiEmit()
    }

    private func buildHostPayload(_ rec: LanHostRecord) -> [String: Any] {
        let sortedPorts = Array(rec.ports).sorted()
        let ip = rec.ip
        if rec.isSelf {
            return [
                "id": "lan|\(ip)",
                "name": rec.hostname.isEmpty ? "This iPhone" : rec.hostname,
                "ip": ip,
                "hostname": rec.hostname,
                "banner": rec.banner,
                "serviceType": "This Device",
                "ports": [],
                "rttMs": 0,
                "category": "self",
                "source": "local",
                "seenAt": rec.seenAt
            ]
        }

        let octet = Int(ip.split(separator: ".").last ?? "0") ?? 0
        let bLow = rec.banner.lowercased()
        let hLow = "\(rec.hostname) \(rec.netbiosName) \(rec.bonjourName)".lowercased()

        let category: String
        let fallbackName: String
        if sortedPorts.contains(554) || sortedPorts.contains(8554) || sortedPorts.contains(37777) || sortedPorts.contains(8899) || rec.bonjourCategory == "camera" || bLow.contains("hikvision") || bLow.contains("dahua") || bLow.contains("axis") || bLow.contains("camera") || bLow.contains("ipcam") || hLow.contains("cam") {
            category = "camera"
            fallbackName = "IP Camera / RTSP"
        } else if octet == 1 || octet == 254 || sortedPorts.contains(53) {
            category = "router"
            fallbackName = "Wi-Fi Router"
        } else if !rec.bonjourCategory.isEmpty && rec.bonjourCategory != "web" {
            category = rec.bonjourCategory
            fallbackName = rec.bonjourName
        } else if sortedPorts.contains(62078) || hLow.contains("iphone") || hLow.contains("ipad") {
            category = "apple"
            fallbackName = "iPhone / iPad"
        } else if sortedPorts.contains(9100) || sortedPorts.contains(631) || bLow.contains("cups") || bLow.contains("hp") || bLow.contains("epson") || bLow.contains("brother") {
            category = "printer"
            fallbackName = "Network Printer"
        } else if sortedPorts.contains(1400) || hLow.contains("sonos") || hLow.contains("homepod") {
            category = "speaker"
            fallbackName = "Smart Speaker"
        } else if sortedPorts.contains(8008) || sortedPorts.contains(8009) || sortedPorts.contains(7000) || hLow.contains("tv") || hLow.contains("roku") || hLow.contains("chromecast") || bLow.contains("airtunes") {
            category = "media"
            fallbackName = "Smart TV / Cast"
        } else if sortedPorts.contains(445) || sortedPorts.contains(5357) || sortedPorts.contains(22) || sortedPorts.contains(5000) || hLow.contains("mac") || hLow.contains("desktop") || hLow.contains("laptop") || !rec.netbiosName.isEmpty {
            category = "computer"
            fallbackName = "Computer / NAS"
        } else if sortedPorts.contains(6668) || bLow.contains("esp") || bLow.contains("tuya") || hLow.contains("esp") || hLow.contains("shelly") {
            category = "smart"
            fallbackName = "Smart IoT Device"
        } else if sortedPorts.contains(80) || sortedPorts.contains(443) || sortedPorts.contains(8080) || sortedPorts.contains(8443) {
            category = "web"
            fallbackName = "Smart / Web Host"
        } else {
            category = "device"
            fallbackName = "Wi-Fi Device"
        }

        let bestName: String
        if !rec.bonjourName.isEmpty {
            bestName = rec.bonjourName
        } else if !rec.netbiosName.isEmpty {
            bestName = rec.netbiosName
        } else if !rec.hostname.isEmpty {
            bestName = rec.hostname
        } else {
            bestName = "\(fallbackName) (\(ip))"
        }

        let serviceParts: [String] = {
            var parts: [String] = []
            if !rec.bonjourService.isEmpty { parts.append(rec.bonjourService) }
            if !sortedPorts.isEmpty {
                parts.append(sortedPorts.prefix(4).map { ":\($0)" }.joined(separator: " "))
            }
            if parts.isEmpty { parts.append("ICMP Active") }
            return parts
        }()

        return [
            "id": "lan|\(ip)",
            "name": bestName,
            "ip": ip,
            "hostname": !rec.hostname.isEmpty ? rec.hostname : rec.netbiosName,
            "banner": rec.banner,
            "serviceType": serviceParts.joined(separator: " · "),
            "ports": sortedPorts.map { Int($0) },
            "rttMs": rec.rttMs,
            "category": category,
            "source": "lan",
            "seenAt": rec.seenAt
        ]
    }

    private func scheduleWifiEmit(immediate: Bool = false) {
        if immediate {
            wifiEmitPending = false
            emitWifiDevicesNow()
            return
        }
        guard !wifiEmitPending else { return }
        wifiEmitPending = true
        netQueue.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            guard let self, self.wifiEmitPending else { return }
            self.wifiEmitPending = false
            self.emitWifiDevicesNow()
        }
    }

    private func emitWifiDevicesNow() {
        var out: [[String: Any]] = lanHosts.values.map { buildHostPayload($0) }
        out.append(contentsOf: unresolvedBonjour.values)
        notifyListeners("wifiDevices", data: ["devices": out])
    }

    @objc func stopWifiScan(_ call: CAPPluginCall) {
        netQueue.async { [weak self] in
            self?.stopWifiInternal()
            call.resolve(["scanning": false])
        }
    }

    private func stopWifiInternal() {
        _ = bumpWifiGen()
        for browser in browsers { browser.cancel() }
        browsers.removeAll()
        pathMonitor?.cancel()
        pathMonitor = nil
        lanHosts.removeAll()
        unresolvedBonjour.removeAll()
        resolvedBonjourKeys.removeAll()
        startedResolvingKeys.removeAll()
        wifiEmitPending = false
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            for svc in self.resolvingServices {
                svc.stop()
                svc.delegate = nil
            }
            self.resolvingServices.removeAll()
        }
    }

    @objc func pingHost(_ call: CAPPluginCall) {
        guard let ip = call.getString("ip"), !ip.isEmpty else {
            call.reject("Missing IP")
            return
        }
        let portVal = call.getInt("port")
        let tcpPort: UInt16? = (portVal != nil && portVal! > 0 && portVal! <= 65535) ? UInt16(portVal!) : nil
        DispatchQueue.global(qos: .userInitiated).async {
            var samples: [Int] = []
            for _ in 0..<4 {
                if let rtt = PosixLanProber.pingOnce(ip: ip, port: tcpPort, timeoutMs: 800) {
                    samples.append(rtt)
                }
                usleep(120_000)
            }
            let minMs = samples.min() ?? -1
            let maxMs = samples.max() ?? -1
            let avgMs = samples.isEmpty ? -1 : Int((Double(samples.reduce(0, +)) / Double(samples.count)).rounded())
            call.resolve([
                "ip": ip,
                "received": samples.count,
                "sent": 4,
                "samples": samples,
                "minMs": minMs,
                "avgMs": avgMs,
                "maxMs": maxMs
            ])
        }
    }

    // MARK: - Calibrated Rotation-Invariant Scalar Magnetometer (CMDeviceMotion)

    private func medianValue(_ values: [Double]) -> Double {
        guard !values.isEmpty else { return 0 }
        let sorted = values.sorted()
        let mid = sorted.count / 2
        if sorted.count % 2 == 0 {
            return (sorted[mid - 1] + sorted[mid]) * 0.5
        }
        return sorted[mid]
    }

    @objc func startMagnetometer(_ call: CAPPluginCall) {
        guard motionManager.isDeviceMotionAvailable else {
            call.resolve(["available": false])
            return
        }

        motionManager.stopDeviceMotionUpdates()
        motionManager.stopMagnetometerUpdates()

        motionQueue.addOperation { [weak self] in
            guard let self else { return }
            self.emfRecentMags.removeAll(keepingCapacity: true)
            self.emfCalSamples.removeAll(keepingCapacity: true)
            self.emfBaselineMag = nil
            self.emfBaselineAccRank = 0
            self.emfManualZeroUntil = 0
            self.emfSmoothTotal = nil
            self.emfSmoothAnomaly = nil
        }

        motionManager.showsDeviceMovementDisplay = true
        motionManager.deviceMotionUpdateInterval = 0.055

        // Prefer .xArbitraryCorrectedZVertical: gives Apple's hard-iron calibrated magnetometer
        // without snapping yaw toward magnetic north whenever approaching metal.
        let avail = CMMotionManager.availableAttitudeReferenceFrames()
        let frame: CMAttitudeReferenceFrame
        if avail.contains(.xArbitraryCorrectedZVertical) {
            frame = .xArbitraryCorrectedZVertical
        } else if avail.contains(.xMagneticNorthZVertical) {
            frame = .xMagneticNorthZVertical
        } else {
            frame = .xArbitraryZVertical
        }

        motionManager.startDeviceMotionUpdates(using: frame, to: motionQueue) { [weak self] motion, _ in
            guard let self, let motion else { return }
            let cal = motion.magneticField
            let mx = cal.field.x
            let my = cal.field.y
            let mz = cal.field.z
            // Pure scalar magnitude ||B|| is mathematically invariant under every 3D rotation
            let rawTotal = sqrt(mx * mx + my * my + mz * mz)

            let rr = motion.rotationRate
            let rotSpeed = sqrt(rr.x * rr.x + rr.y * rr.y + rr.z * rr.z)
            let movingFast = rotSpeed > 1.25

            let accStr: String
            let accRank: Int
            switch cal.accuracy {
            case .high: accStr = "high"; accRank = 3
            case .medium: accStr = "medium"; accRank = 2
            case .low: accStr = "low"; accRank = 1
            default: accStr = "uncalibrated"; accRank = 0
            }

            // If CoreMotion has not yet converged hard-iron calibration (rawTotal near zero)
            if rawTotal < 1.0 {
                self.notifyListeners("emfSample", data: [
                    "total": 0.0,
                    "baseline": 0.0,
                    "anomaly": 0.0,
                    "level": 0,
                    "accuracy": "uncalibrated",
                    "calibrating": true,
                    "movingFast": movingFast
                ])
                return
            }

            // 5-sample sliding median rejects single-frame ADC spikes
            self.emfRecentMags.append(rawTotal)
            if self.emfRecentMags.count > 5 {
                self.emfRecentMags.removeFirst(self.emfRecentMags.count - 5)
            }
            let medB = self.medianValue(self.emfRecentMags)

            // Smooth scalar magnitude; damp heavily while actively flipping/twisting phone
            let totAlpha = movingFast ? 0.08 : 0.34
            let sTot = self.emfSmoothTotal.map { $0 * (1.0 - totAlpha) + medB * totAlpha } ?? medB
            self.emfSmoothTotal = sTot

            // Settle initial baseline over 8 samples (~0.45s) so startup never locks on a noisy frame
            if self.emfBaselineMag == nil {
                if !movingFast || self.emfCalSamples.count < 2 {
                    self.emfCalSamples.append(medB)
                }
                if self.emfCalSamples.count >= 8 {
                    self.emfBaselineMag = self.medianValue(self.emfCalSamples)
                    self.emfBaselineAccRank = max(self.emfBaselineAccRank, accRank)
                    self.emfCalSamples.removeAll(keepingCapacity: true)
                } else {
                    self.notifyListeners("emfSample", data: [
                        "total": (sTot * 10).rounded() / 10,
                        "baseline": (sTot * 10).rounded() / 10,
                        "anomaly": 0.0,
                        "level": 0,
                        "accuracy": accStr,
                        "calibrating": true,
                        "movingFast": movingFast
                    ])
                    return
                }
            } else if self.emfBaselineAccRank < 2 && accRank >= 2 && !movingFast {
                // One-time upgrade when CoreMotion finishes settling from low -> medium/high accuracy
                self.emfBaselineMag = medB
                self.emfBaselineAccRank = accRank
            }

            let now = Date().timeIntervalSince1970
            var base = self.emfBaselineMag ?? sTot
            let signedDiff = medB - base
            let absDiff = abs(signedDiff)

            // Smart ambient adaptation:
            // 1. Track gentle room gradients (<= 9.5 uT) while steady; freeze immediately near real sources.
            // 2. If started near a metal desk/laptop (base > 58 uT) and user moves into clean room air (25..58 uT),
            //    smoothly recover baseline downward so empty air returns to 0 instead of falsely alerting.
            if !movingFast && now > self.emfManualZeroUntil {
                if absDiff <= 9.5 {
                    base = base * 0.985 + medB * 0.015
                    self.emfBaselineMag = base
                } else if medB >= 25.0 && medB <= 60.0 && medB < base {
                    base = base * 0.90 + medB * 0.10
                    self.emfBaselineMag = base
                }
            }

            // Hardware residual noise-floor deadband absorbs iPhone MagSafe & soft-iron tilt variance (3-6 uT)
            let deadband: Double = accRank >= 2 ? 6.5 : 9.0
            let rawExcess = max(0.0, abs(sTot - base) - deadband)

            let anomAlpha = movingFast ? 0.08 : (rawExcess > (self.emfSmoothAnomaly ?? 0) ? 0.36 : 0.24)
            var sAnom = self.emfSmoothAnomaly.map { $0 * (1.0 - anomAlpha) + rawExcess * anomAlpha } ?? rawExcess
            if sAnom < 0.5 { sAnom = 0.0 }
            self.emfSmoothAnomaly = sAnom

            // Perceptual 0..100 intensity scale (12 uT -> ~31%, 32 uT -> ~63%, 80+ uT -> ~92-100%)
            let level: Int
            if sAnom < 1.0 {
                level = 0
            } else {
                level = min(100, max(1, Int((100.0 * (1.0 - exp(-sAnom / 32.0))).rounded())))
            }

            self.notifyListeners("emfSample", data: [
                "total": (sTot * 10).rounded() / 10,
                "baseline": (base * 10).rounded() / 10,
                "anomaly": (sAnom * 10).rounded() / 10,
                "level": level,
                "accuracy": accStr,
                "calibrating": false,
                "movingFast": movingFast
            ])
        }
        call.resolve(["available": true])
    }

    @objc func zeroMagnetometer(_ call: CAPPluginCall) {
        motionQueue.addOperation { [weak self] in
            guard let self else {
                call.resolve(["zeroed": true])
                return
            }
            self.emfCalSamples.removeAll(keepingCapacity: true)
            self.emfBaselineMag = nil
            self.emfBaselineAccRank = 3 // preserve user's manual zero
            self.emfManualZeroUntil = Date().timeIntervalSince1970 + 10.0
            self.emfSmoothAnomaly = 0
            call.resolve(["zeroed": true])
        }
    }

    @objc func stopMagnetometer(_ call: CAPPluginCall) {
        motionManager.stopDeviceMotionUpdates()
        motionManager.stopMagnetometerUpdates()
        call.resolve(["running": false])
    }

    // MARK: - Zero-Freeze Native Camera (AVCaptureSession + GPU CoreImage + Specular Glint CV)

    @objc func startOpticCamera(_ call: CAPPluginCall) {
        let x = CGFloat(call.getFloat("x") ?? 16)
        let y = CGFloat(call.getFloat("y") ?? 140)
        let w = CGFloat(call.getFloat("width") ?? 350)
        let h = CGFloat(call.getFloat("height") ?? 380)
        let filter = call.getString("filter") ?? "red"
        let zoom = CGFloat(call.getFloat("zoom") ?? 1.0)

        let status = AVCaptureDevice.authorizationStatus(for: .video)
        if status == .denied || status == .restricted {
            call.resolve(["started": false, "denied": true])
            return
        }

        let proceed = { [weak self] in
            guard let self else { return }
            self.cameraQueue.async {
                self.currentFilterName = filter
                self.opticViewportSize = CGSize(width: max(10, w), height: max(10, h))
                self.setupNativeCameraSession(rect: CGRect(x: x, y: y, width: w, height: h), zoom: zoom, call: call)
            }
        }

        if status == .notDetermined {
            AVCaptureDevice.requestAccess(for: .video) { granted in
                if granted { proceed() }
                else { call.resolve(["started": false, "denied": true]) }
            }
        } else {
            proceed()
        }
    }

    private func setupNativeCameraSession(rect: CGRect, zoom: CGFloat, call: CAPPluginCall) {
        if let existing = captureSession, existing.isRunning {
            DispatchQueue.main.async { [weak self] in
                guard let self, let vc = self.bridge?.viewController, let wv = self.bridge?.webView else { return }
                let mapped = wv.convert(rect, to: vc.view)
                self.opticContainer?.frame = mapped
                self.opticLayer?.frame = CGRect(origin: .zero, size: mapped.size)
                self.opticContainer?.isHidden = false
            }
            applyZoomLocked(zoom)
            call.resolve(["started": true, "hasTorch": captureDevice?.hasTorch ?? false])
            return
        }

        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
              let input = try? AVCaptureDeviceInput(device: device) else {
            call.resolve(["started": false, "denied": false])
            return
        }

        let session = AVCaptureSession()
        session.beginConfiguration()
        session.sessionPreset = .hd1280x720
        guard session.canAddInput(input) else {
            session.commitConfiguration()
            call.resolve(["started": false])
            return
        }
        session.addInput(input)

        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange)
        ]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: cameraQueue)
        if session.canAddOutput(output) {
            session.addOutput(output)
            if let conn = output.connection(with: .video) {
                if #available(iOS 17.0, *) {
                    if conn.isVideoRotationAngleSupported(90) { conn.videoRotationAngle = 90 }
                } else if conn.isVideoOrientationSupported {
                    conn.videoOrientation = AVCaptureVideoOrientation.portrait
                }
            }
        }
        session.commitConfiguration()

        captureDevice = device
        captureSession = session

        DispatchQueue.main.async { [weak self] in
            guard let self, let vc = self.bridge?.viewController, let wv = self.bridge?.webView else { return }
            self.opticContainer?.removeFromSuperview()
            let mapped = wv.convert(rect, to: vc.view)
            let container = UIView(frame: mapped)
            container.backgroundColor = .black
            container.layer.cornerRadius = 16
            container.clipsToBounds = true
            container.isUserInteractionEnabled = false

            let renderLayer = CALayer()
            renderLayer.frame = container.bounds
            renderLayer.contentsGravity = .resizeAspectFill
            renderLayer.masksToBounds = true
            container.layer.addSublayer(renderLayer)

            vc.view.insertSubview(container, belowSubview: wv)
            self.opticContainer = container
            self.opticLayer = renderLayer
        }

        session.startRunning()
        applyZoomLocked(zoom)
        if torchDesiredOn {
            applyTorchLocked(on: true, level: torchDesiredLevel)
        }
        call.resolve(["started": true, "hasTorch": device.hasTorch])
    }

    @objc func updateOpticLayout(_ call: CAPPluginCall) {
        let x = CGFloat(call.getFloat("x") ?? 16)
        let y = CGFloat(call.getFloat("y") ?? 140)
        let w = CGFloat(call.getFloat("width") ?? 350)
        let h = CGFloat(call.getFloat("height") ?? 380)
        let visible = call.getBool("visible") ?? true
        if visible && w > 10 && h > 10 {
            cameraQueue.async { [weak self] in
                self?.opticViewportSize = CGSize(width: w, height: h)
            }
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, let c = self.opticContainer else {
                call.resolve()
                return
            }
            c.isHidden = !visible
            if visible && w > 10 && h > 10 {
                let rawRect = CGRect(x: x, y: y, width: w, height: h)
                let mapped = (self.bridge?.webView != nil && self.bridge?.viewController != nil)
                    ? self.bridge!.webView!.convert(rawRect, to: self.bridge!.viewController!.view)
                    : rawRect
                c.frame = mapped
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                self.opticLayer?.frame = c.bounds
                CATransaction.commit()
            }
            call.resolve()
        }
    }

    @objc func setOpticFilter(_ call: CAPPluginCall) {
        let filter = call.getString("filter") ?? "red"
        cameraQueue.async { [weak self] in
            self?.currentFilterName = filter
            call.resolve(["filter": filter])
        }
    }

    @objc func setOpticZoom(_ call: CAPPluginCall) {
        let zoom = CGFloat(call.getFloat("zoom") ?? 1.0)
        cameraQueue.async { [weak self] in
            self?.applyZoomLocked(zoom)
            call.resolve(["zoom": Double(zoom)])
        }
    }

    @objc func setOpticFocus(_ call: CAPPluginCall) {
        let vx = Double(max(0.04, min(0.96, call.getFloat("x") ?? 0.5)))
        let vy = Double(max(0.04, min(0.96, call.getFloat("y") ?? 0.5)))
        cameraQueue.async { [weak self] in
            guard let self, let device = self.captureDevice else {
                call.resolve()
                return
            }
            // Inverse aspectFill mapping from viewfinder (vx, vy) to 9:16 portrait frame (fx, fy)
            let frameAspect = 720.0 / 1280.0
            let viewAspect = max(0.2, Double(self.opticViewportSize.width) / max(1.0, Double(self.opticViewportSize.height)))
            let fx: Double
            let fy: Double
            if frameAspect < viewAspect {
                let visFrac = frameAspect / viewAspect
                let crop = (1.0 - visFrac) * 0.5
                fx = vx
                fy = crop + vy * visFrac
            } else {
                let visFrac = viewAspect / frameAspect
                let crop = (1.0 - visFrac) * 0.5
                fx = crop + vx * visFrac
                fy = vy
            }
            // Portrait rotation maps frame (fx, fy) -> sensor (fy, 1 - fx)
            let pt = CGPoint(x: max(0.02, min(0.98, fy)), y: max(0.02, min(0.98, 1.0 - fx)))
            do {
                try device.lockForConfiguration()
                if device.isFocusPointOfInterestSupported {
                    device.focusPointOfInterest = pt
                    device.focusMode = .continuousAutoFocus
                }
                if device.isExposurePointOfInterestSupported {
                    device.exposurePointOfInterest = pt
                    device.exposureMode = .continuousAutoExposure
                }
                device.unlockForConfiguration()
            } catch {}
            call.resolve()
        }
    }

    @objc func stopOpticCamera(_ call: CAPPluginCall) {
        cameraQueue.async { [weak self] in
            self?.stopOpticInternal()
            call.resolve(["stopped": true])
        }
    }

    private func stopStrobeTimerLocked() {
        torchStrobeTimer?.cancel()
        torchStrobeTimer = nil
        torchStrobeLit = false
    }

    private func stopOpticInternal() {
        stopStrobeTimerLocked()
        torchDesiredOn = false
        applyTorchLocked(on: false, level: 0)
        if let session = captureSession, session.isRunning {
            session.stopRunning()
        }
        captureSession = nil
        captureDevice = nil
        DispatchQueue.main.async { [weak self] in
            self?.opticContainer?.removeFromSuperview()
            self?.opticContainer = nil
            self?.opticLayer = nil
        }
    }

    private func applyZoomLocked(_ zoom: CGFloat) {
        guard let device = captureDevice else { return }
        let maxZ = min(6.0, device.activeFormat.videoMaxZoomFactor)
        let clamped = max(1.0, min(maxZ, zoom))
        do {
            try device.lockForConfiguration()
            device.videoZoomFactor = clamped
            device.unlockForConfiguration()
        } catch {}
    }

    private func applyTorchLocked(on: Bool, level: Float) {
        guard let device = captureDevice ?? AVCaptureDevice.default(for: .video),
              device.hasTorch else { return }
        let safeLevel = max(0.05, min(1.0, level))
        do {
            try device.lockForConfiguration()
            if on {
                try device.setTorchModeOn(level: safeLevel)
            } else {
                device.torchMode = .off
            }
            device.unlockForConfiguration()
        } catch {}
    }

    @objc func setTorch(_ call: CAPPluginCall) {
        let mode = call.getString("mode")
        let onArg = call.getBool("on") ?? false
        let levelArg = max(0.05, min(1.0, call.getFloat("level") ?? 0.9))

        cameraQueue.async { [weak self] in
            guard let self else { return }
            self.stopStrobeTimerLocked()
            let dev = self.captureDevice ?? AVCaptureDevice.default(for: .video)
            guard let dev, dev.hasTorch else {
                call.resolve(["supported": false, "on": false, "mode": "off"])
                return
            }

            if let mode {
                switch mode {
                case "low":
                    self.torchDesiredOn = true
                    self.torchDesiredLevel = 0.35
                    self.applyTorchLocked(on: true, level: 0.35)
                    call.resolve(["supported": true, "on": true, "mode": "low"])
                case "high":
                    self.torchDesiredOn = true
                    self.torchDesiredLevel = 1.0
                    self.applyTorchLocked(on: true, level: 1.0)
                    call.resolve(["supported": true, "on": true, "mode": "high"])
                case "strobe":
                    self.torchDesiredOn = true
                    self.torchDesiredLevel = 1.0
                    self.torchStrobeLit = true
                    self.applyTorchLocked(on: true, level: 1.0)
                    let timer = DispatchSource.makeTimerSource(queue: self.cameraQueue)
                    timer.schedule(deadline: .now() + 0.21, repeating: 0.21)
                    timer.setEventHandler { [weak self] in
                        guard let self else { return }
                        self.torchStrobeLit.toggle()
                        self.applyTorchLocked(on: self.torchStrobeLit, level: 1.0)
                    }
                    timer.resume()
                    self.torchStrobeTimer = timer
                    call.resolve(["supported": true, "on": true, "mode": "strobe"])
                default:
                    self.torchDesiredOn = false
                    self.applyTorchLocked(on: false, level: 0)
                    call.resolve(["supported": true, "on": false, "mode": "off"])
                }
            } else {
                self.torchDesiredOn = onArg
                self.torchDesiredLevel = levelArg
                self.applyTorchLocked(on: onArg, level: levelArg)
                call.resolve(["supported": true, "on": onArg, "mode": onArg ? "high" : "off"])
            }
        }
    }

    public func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = CACurrentMediaTime()
        // Cap UI render to ~30 fps for silky smooth UI + cool battery
        if now - lastRenderAt < 0.032 { return }
        lastRenderAt = now

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        // Real-time Specular Glint / Pinpoint Reflection Detection at ~6 Hz on Y-luma plane
        if now - lastGlintAnalysisAt >= 0.16 {
            lastGlintAnalysisAt = now
            let glints = detectSpecularGlints(pixelBuffer)
            notifyListeners("opticGlints", data: ["glints": glints])
        }

        // Apply GPU CoreImage optical filter on the SAME active capture stream (zero freeze!)
        var ciImg = CIImage(cvPixelBuffer: pixelBuffer)
        switch currentFilterName {
        case "red":
            if let f = CIFilter(name: "CIColorMonochrome") {
                f.setValue(ciImg, forKey: kCIInputImageKey)
                f.setValue(CIColor(red: 0.96, green: 0.08, blue: 0.10), forKey: kCIInputColorKey)
                f.setValue(1.0, forKey: kCIInputIntensityKey)
                if let out = f.outputImage { ciImg = out }
            }
            if let c = CIFilter(name: "CIColorControls") {
                c.setValue(ciImg, forKey: kCIInputImageKey)
                c.setValue(1.42, forKey: kCIInputContrastKey)
                if let out = c.outputImage { ciImg = out }
            }
        case "mono":
            if let c = CIFilter(name: "CIColorControls") {
                c.setValue(ciImg, forKey: kCIInputImageKey)
                c.setValue(0.0, forKey: kCIInputSaturationKey)
                c.setValue(1.90, forKey: kCIInputContrastKey)
                if let out = c.outputImage { ciImg = out }
            }
        case "green":
            if let f = CIFilter(name: "CIColorMonochrome") {
                f.setValue(ciImg, forKey: kCIInputImageKey)
                f.setValue(CIColor(red: 0.10, green: 0.96, blue: 0.45), forKey: kCIInputColorKey)
                f.setValue(1.0, forKey: kCIInputIntensityKey)
                if let out = f.outputImage { ciImg = out }
            }
            if let c = CIFilter(name: "CIColorControls") {
                c.setValue(ciImg, forKey: kCIInputImageKey)
                c.setValue(1.34, forKey: kCIInputContrastKey)
                c.setValue(0.04, forKey: kCIInputBrightnessKey)
                if let out = c.outputImage { ciImg = out }
            }
        case "thermal":
            if let c = CIFilter(name: "CIColorControls") {
                c.setValue(ciImg, forKey: kCIInputImageKey)
                c.setValue(1.38, forKey: kCIInputContrastKey)
                if let out = c.outputImage { ciImg = out }
            }
            if let f = CIFilter(name: "CIFalseColor") {
                f.setValue(ciImg, forKey: kCIInputImageKey)
                f.setValue(CIColor(red: 0.05, green: 0.09, blue: 0.30), forKey: "inputColor0")
                f.setValue(CIColor(red: 1.0, green: 0.78, blue: 0.14), forKey: "inputColor1")
                if let out = f.outputImage { ciImg = out }
            }
        default:
            break
        }

        guard let cgImg = ciContext.createCGImage(ciImg, from: ciImg.extent) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let layer = self?.opticLayer else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            layer.contents = cgImg
            CATransaction.commit()
        }
    }

    /// Detects sharp pinpoint high-contrast specular reflections on Y-luma plane (ignores flat bright walls/sky)
    /// and maps normalized coordinates cleanly to the visible aspect-fill viewfinder rectangle.
    private func detectSpecularGlints(_ pixelBuffer: CVPixelBuffer) -> [[String: Double]] {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }

        guard let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { return [] }
        let w = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
        let h = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
        let stride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        guard w > 64, h > 64 else { return [] }

        let frameAspect = Double(w) / Double(h)
        let viewAspect = max(0.2, Double(opticViewportSize.width) / max(1.0, Double(opticViewportSize.height)))

        let ptr = base.assumingMemoryBound(to: UInt8.self)
        let ring = 18
        let step = 8
        var candidates: [(x: Double, y: Double, score: Double)] = []

        var y = ring
        while y < h - ring {
            let row = ptr + y * stride
            var x = ring
            while x < w - ring {
                let lum = Int(row[x])
                if lum >= 242 {
                    // Check surrounding ring average — true lens glint is tiny & surrounded by darker surface
                    let n1 = Int((ptr + (y - ring) * stride)[x])
                    let n2 = Int((ptr + (y + ring) * stride)[x])
                    let n3 = Int(row[x - ring])
                    let n4 = Int(row[x + ring])
                    let avgRing = (n1 + n2 + n3 + n4) / 4
                    let contrast = lum - avgRing
                    if contrast >= 92 {
                        let nx = Double(x) / Double(w)
                        let ny = Double(y) / Double(h)
                        // Transform raw frame (nx, ny) -> visible aspectFill viewport (vx, vy)
                        let vx: Double
                        let vy: Double
                        if frameAspect < viewAspect {
                            let visFrac = frameAspect / viewAspect
                            let crop = (1.0 - visFrac) * 0.5
                            vx = nx
                            vy = (ny - crop) / visFrac
                        } else {
                            let visFrac = viewAspect / frameAspect
                            let crop = (1.0 - visFrac) * 0.5
                            vx = (nx - crop) / visFrac
                            vy = ny
                        }
                        if vx >= 0.05 && vx <= 0.95 && vy >= 0.05 && vy <= 0.95 {
                            candidates.append((vx, vy, Double(contrast)))
                        }
                    }
                }
                x += step
            }
            y += step
        }

        if candidates.isEmpty { return [] }
        candidates.sort { $0.score > $1.score }
        var picked: [(x: Double, y: Double, score: Double)] = []
        for c in candidates {
            let tooClose = picked.contains { hypot($0.x - c.x, $0.y - c.y) < 0.12 }
            if !tooClose {
                picked.append(c)
                if picked.count >= 3 { break }
            }
        }
        return picked.map { [
            "x": ($0.x * 1000).rounded() / 1000,
            "y": ($0.y * 1000).rounded() / 1000,
            "strength": min(100.0, ($0.score / 2.2).rounded())
        ] }
    }

    // MARK: - Haptics, Settings & App Review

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

// MARK: - Native StoreKit 2 Subscription Plugin (Weekly, Monthly, Yearly + Dynamic 3-Day Trial)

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

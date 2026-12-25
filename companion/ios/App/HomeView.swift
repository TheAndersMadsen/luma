import LumaCompanionKit
import SwiftUI

/// Battery, the link, shortcuts into Center, and the Pin's settings.
struct HomeView: View {
    @EnvironmentObject private var link: PinLink
    @Environment(\.openURL) private var openURL
    @AppStorage(CenterAddress.defaultsKey) private var centerAddress = ""
    @State private var showingPairing = false
    @State private var needsCenterAddress = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                batteryCard
                linkCard
                Text("Shortcuts").font(.title2)
                HStack(spacing: 12) {
                    shortcut("Gallery", symbol: "photo", path: "/captures")
                    shortcut("Requests", symbol: "clock.arrow.circlepath", path: "/my-data/ai-mic")
                    shortcut("Notes", symbol: "square.and.pencil", path: "/notes")
                }
                Text("Settings").font(.title2)
                VStack(spacing: 0) {
                    NavigationLink { UnitsView() } label: {
                        row("Units", symbol: "thermometer.medium")
                    }
                    Divider()
                    NavigationLink { AppSettingsView() } label: {
                        row("Center and pairing", symbol: "gearshape")
                    }
                }
                .background(Palette.card, in: RoundedRectangle(cornerRadius: 24))
            }
            .padding()
        }
        .navigationTitle("Luma")
        .refreshable { await link.refresh() }
        .sheet(isPresented: $showingPairing) { PairView() }
        .alert("Add your Center address", isPresented: $needsCenterAddress) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("Gallery, Requests, and Notes open in your Center. Add its address under Center and pairing.")
        }
    }

    private var batteryCard: some View {
        VStack(alignment: .leading, spacing: 16) {
            level("Ai Pin", percent: link.status?.batteryPercent, note: link.status?.charging == true ? "Charging" : nil)
            switch link.status?.booster {
            case .connected(let percent): level("Booster", percent: percent, note: nil)
            case .disconnected: level("Booster", percent: nil, note: "Not attached")
            case .unknown, .none: level("Booster", percent: nil, note: nil)
            }
            HStack {
                Button {
                    Task { await link.refresh() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(link.state != .connected)
                .accessibilityLabel("Refresh")
                if let updated = link.lastUpdated {
                    TimelineView(.periodic(from: .now, by: 30)) { _ in
                        Text("Updated \(updated.formatted(.relative(presentation: .named)))")
                    }
                } else {
                    Text("Not read yet")
                }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
        }
        .padding(24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 32))
    }

    private func level(_ title: String, percent: Int?, note: String?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title).font(.subheadline)
                if let note { Text(note).font(.caption).foregroundStyle(.secondary) }
            }
            Text(percent.map { "\($0)%" } ?? "–").font(.system(size: 44, weight: .light))
            ProgressView(value: Double(percent ?? 0), total: 100)
        }
        .accessibilityElement(children: .combine)
    }

    private var linkCard: some View {
        HStack(spacing: 14) {
            Image(systemName: "dot.radiowaves.left.and.right")
                .font(.title2)
                .foregroundStyle(link.state == .connected ? Palette.accent : .secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(linkTitle).font(.headline)
                Text(linkDetail).font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer()
            linkAction
        }
        .padding(20)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 28))
    }

    @ViewBuilder private var linkAction: some View {
        switch link.state {
        case .unpaired, .pairingRejected:
            Button("Pair") { showingPairing = true }.buttonStyle(.borderedProminent).foregroundStyle(.black)
        case .stopped:
            Button("Start link") { link.startLink() }.buttonStyle(.borderedProminent).foregroundStyle(.black)
        default:
            Button("Stop link") { link.stopLink() }.buttonStyle(.bordered)
        }
    }

    private var linkTitle: String {
        switch link.state {
        case .unpaired: "No Pin paired"
        case .stopped: "Link stopped"
        case .bluetoothOff: "Bluetooth is off"
        case .bluetoothDenied: "Bluetooth not allowed"
        case .searching, .connecting: "Looking for your Pin"
        case .securing: "Securing the link"
        case .connected: "Pin connected"
        case .pairingRejected: "Pair again"
        }
    }

    private var linkDetail: String {
        switch link.state {
        case .unpaired: "Scan the code from Center"
        case .stopped: "Your Pin stays paired"
        case .bluetoothOff: "Turn on Bluetooth to connect"
        case .bluetoothDenied: "Allow Bluetooth for Luma in Settings"
        case .searching, .connecting, .securing, .connected: "Bluetooth Low Energy"
        case .pairingRejected: "Your Pin no longer accepts this phone"
        }
    }

    private func shortcut(_ title: String, symbol: String, path: String) -> some View {
        Button {
            if let url = CenterAddress.url(centerAddress, path: path) {
                openURL(url)
            } else {
                needsCenterAddress = true
            }
        } label: {
            VStack(spacing: 10) {
                Image(systemName: symbol).font(.title)
                Text(title).font(.subheadline)
            }
            .frame(maxWidth: .infinity, minHeight: 96)
            .background(Palette.raised, in: RoundedRectangle(cornerRadius: 24))
        }
        .buttonStyle(.plain)
    }

    private func row(_ title: String, symbol: String) -> some View {
        HStack(spacing: 14) {
            Image(systemName: symbol).frame(width: 28).foregroundStyle(Palette.accent)
            Text(title)
            Spacer()
            Image(systemName: "chevron.right").foregroundStyle(.secondary)
        }
        .padding(18)
        .contentShape(Rectangle())
    }
}

/// The owner's Center, where the cloud pages live. Only an HTTPS origin counts.
enum CenterAddress {
    static let defaultsKey = "centerAddress"

    static func url(_ address: String, path: String) -> URL? {
        let trimmed = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard var components = URLComponents(string: text), components.scheme == "https",
              let host = components.host, !host.isEmpty, components.user == nil,
              components.password == nil
        else { return nil }
        components.path = path
        components.query = nil
        components.fragment = nil
        return components.url
    }
}

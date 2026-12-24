import LumaCompanionKit
import SwiftUI

struct AppSettingsView: View {
    @EnvironmentObject private var link: PinLink
    @AppStorage(CenterAddress.defaultsKey) private var centerAddress = ""
    @State private var showingPairing = false
    @State private var confirmingUnpair = false

    var body: some View {
        Form {
            Section {
                TextField("center.example.com", text: $centerAddress)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } header: {
                Text("Center address")
            } footer: {
                Text(
                    CenterAddress.url(centerAddress, path: "/") == nil && !centerAddress.isEmpty
                        ? "Enter your Center's HTTPS address."
                        : "Gallery, Requests, and Notes open there in your browser."
                )
            }
            Section("Pairing") {
                Button(link.isPaired ? "Pair a different Pin" : "Pair a Pin") { showingPairing = true }
                if link.isPaired {
                    Button("Unpair", role: .destructive) { confirmingUnpair = true }
                }
            }
        }
        .navigationTitle("Center and pairing")
        .sheet(isPresented: $showingPairing) { PairView() }
        .confirmationDialog(
            "Unpair this phone? To end its access on the Pin too, choose Unpair in Center.",
            isPresented: $confirmingUnpair,
            titleVisibility: .visible
        ) {
            Button("Unpair", role: .destructive) { link.unpair() }
        }
    }
}

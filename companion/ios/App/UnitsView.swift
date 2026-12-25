import LumaCompanionKit
import SwiftUI

/// The Pin's display units. Each change is saved on the Pin at once.
struct UnitsView: View {
    @EnvironmentObject private var link: PinLink
    @State private var failed = false

    var body: some View {
        Form {
            Section {
                if let unit = link.temperatureUnit, link.state == .connected {
                    Toggle("Celsius (°C)", isOn: Binding(
                        get: { unit == .celsius },
                        set: { celsius in
                            Task {
                                do {
                                    try await link.setTemperatureUnit(celsius ? .celsius : .fahrenheit)
                                } catch {
                                    failed = true
                                }
                            }
                        }
                    ))
                } else {
                    Text("Connect to your Pin to change its units.").foregroundStyle(.secondary)
                }
            } footer: {
                Text("The unit your Pin's weather card shows.")
            }
        }
        .navigationTitle("Units")
        .task { await link.refresh() }
        .alert("Could not save on your Pin", isPresented: $failed) {
            Button("OK", role: .cancel) {}
        }
    }
}

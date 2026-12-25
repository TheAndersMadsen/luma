// swift-tools-version: 5.10
import PackageDescription

// The companion app's protocol and Bluetooth client. The app target in
// LumaCompanion.xcodeproj depends on this package; `swift test` runs its tests
// on a Mac without a simulator.
let package = Package(
    name: "LumaCompanionKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "LumaCompanionKit", targets: ["LumaCompanionKit"])],
    targets: [
        .target(name: "LumaCompanionKit"),
        .testTarget(name: "LumaCompanionKitTests", dependencies: ["LumaCompanionKit"]),
    ]
)

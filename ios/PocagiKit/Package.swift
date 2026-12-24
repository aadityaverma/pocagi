// swift-tools-version:5.9
// PocagiKit: the iOS controller's logic (identity, pairing, the proposed approval format), testable with `swift test`.
import PackageDescription

let package = Package(
    name: "PocagiKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "PocagiKit", targets: ["PocagiKit"])],
    targets: [
        .target(name: "PocagiKit"),
        .testTarget(name: "PocagiKitTests", dependencies: ["PocagiKit"]),
    ]
)

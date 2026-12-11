// swift-tools-version: 6.0
import PackageDescription

let userCurrentPackageURL = "https://github.com/UserCurrent/usercurrent-ios.git"

let package = Package(
    name: "NimbalystNative",
    platforms: [.iOS(.v18), .macOS(.v15)],
    products: [
        .library(
            name: "NimbalystNative",
            targets: ["NimbalystNative"]
        ),
    ],
    dependencies: [
        .package(url: userCurrentPackageURL, exact: "0.1.0"),
        .package(url: "https://github.com/groue/GRDB.swift.git", from: "7.0.0"),
        .package(url: "https://github.com/PostHog/posthog-ios.git", from: "3.0.0"),
    ],
    targets: [
        .target(
            name: "NimbalystNative",
            dependencies: [
                .product(name: "GRDB", package: "GRDB.swift"),
                .product(name: "PostHog", package: "posthog-ios"),
                .product(name: "UserCurrent", package: "usercurrent-ios"),
            ],
            path: "Sources"
        ),
        .testTarget(
            name: "NimbalystNativeTests",
            dependencies: ["NimbalystNative"],
            path: "Tests"
        ),
    ]
)

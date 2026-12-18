// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "BeepBoop",
  platforms: [.macOS("27.3")],
  dependencies: [.package(name: "Agent", path: "../../ios")],
  targets: [
    .executableTarget(
      name: "BeepBoop", dependencies: [.product(name: "AgentCore", package: "Agent")]),
    .testTarget(name: "BeepBoopTests", dependencies: ["BeepBoop"]),
  ],
  swiftLanguageModes: [.v6]
)

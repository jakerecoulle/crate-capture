// swift-tools-version:5.9
// Mac Capture (#203): a menu-bar app that records one Mac app's audio with ScreenCaptureKit and sends it to the
// Crate Capture device (contracts/drop-v2.md, "Native helper"). docs/mac-capture.md has the design.
//   CrateCaptureCore  WAV writer, PCM conversion, outbox, device client (no UI, no ScreenCaptureKit): unit tested
//   MacCapture        the SwiftUI MenuBarExtra app, the hotkey and the ScreenCaptureKit stream
// Build the .app with scripts/build-app.sh (or `make mac-capture` from the repo root).
import PackageDescription

let package = Package(
  name: "MacCapture",
  platforms: [.macOS(.v13)],
  products: [.executable(name: "MacCapture", targets: ["MacCapture"])],
  targets: [
    .target(name: "CrateCaptureCore"),
    .executableTarget(name: "MacCapture", dependencies: ["CrateCaptureCore"]),
    .testTarget(name: "CrateCaptureCoreTests", dependencies: ["CrateCaptureCore"]),
  ]
)

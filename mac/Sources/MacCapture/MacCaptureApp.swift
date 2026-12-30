// "Crate Capture" in the menu bar (LSUIElement: no Dock icon). ⌃⌥S records the app in front; press again to stop.
import CrateCaptureCore
import SwiftUI

@main
struct MacCaptureApp: App {
  @StateObject private var model = AppModel()

  var body: some Scene {
    MenuBarExtra {
      MenuContent(model: model)
    } label: {
      if model.isRecording {
        Image(systemName: "record.circle.fill")
        Text(AppModel.clock(model.elapsed))
      } else if case .sending = model.phase {
        Image(systemName: "arrow.up.circle")
      } else if case .error = model.phase {
        Image(systemName: "exclamationmark.circle")
      } else {
        Image(systemName: "waveform.circle")
      }
    }
    .menuBarExtraStyle(.menu)
  }
}

struct MenuContent: View {
  @ObservedObject var model: AppModel

  var body: some View {
    Text(model.statusLine)
    if let fix = model.fixLine { Text(fix) }
    if !model.hotKeyOK { Text("⌃⌥S is taken by another app; use this menu.") }
    Divider()
    if model.isRecording {
      Button("Stop and send to Live") { model.stop() }.keyboardShortcut("s", modifiers: [.control, .option])
    } else {
      Button("Record the app in front") { model.toggleFrontmost() }
        .keyboardShortcut("s", modifiers: [.control, .option])
        .disabled(model.isBusy)
      Menu("Record app") {
        ForEach(model.apps) { app in Button(app.name) { model.record(app) } }
      }
      .disabled(model.isBusy)
    }
    let pending = model.takes.filter { $0.state == .waiting || $0.state == .failed }
    if !pending.isEmpty {
      Divider()
      Text("Not in Live yet")
      ForEach(pending) { t in
        Menu("\(t.name) (\(AppModel.clock(t.seconds)))") {
          Button("Send to Live") { model.send(t.id) }
          Button("Discard") { model.discard(t.id) }
        }
      }
    }
    Divider()
    if model.needsPermission { Button("Open Screen Recording settings…") { model.openPrivacySettings() } }
    Text("Records only while the dot is red. Nothing leaves this Mac.")
    Button("Quit Mac Capture") { NSApplication.shared.terminate(nil) }.keyboardShortcut("q")
  }
}

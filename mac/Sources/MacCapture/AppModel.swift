// Mac Capture's state: idle → recording (timer) → sending → placed | error. One take at a time.
// Audio is recorded only between Record and Stop (or the 5:00 cap); takes go to the outbox, then the device.
import AppKit
import CrateCaptureCore
import Foundation

struct AudioApp: Identifiable, Hashable {
  let pid: pid_t
  let name: String
  var id: pid_t { pid }
}

@MainActor
final class AppModel: ObservableObject {
  enum Phase: Equatable {
    case idle
    case starting(String)
    case recording(String)
    case sending(String)
    case placed(String)
    case error(String, fix: String?)
  }

  @Published private(set) var phase: Phase = .idle
  @Published private(set) var elapsed: TimeInterval = 0
  @Published private(set) var apps: [AudioApp] = []
  @Published private(set) var takes: [OutboxRecord] = []
  @Published private(set) var hotKeyOK = true
  @Published private(set) var needsPermission = false

  let client = DeviceClient()
  private var outbox: Outbox?
  private var recorder: AppRecorder?
  private var take: (id: String, name: String, atBeats: Double?, started: Date)?
  private var hotKey: HotKey?
  private var ticker: Timer?
  private var retryTimer: Timer?
  private var observers: [NSObjectProtocol] = []

  init() {
    do { outbox = try Outbox(dir: Outbox.defaultDir(), sender: client) } catch {
      phase = .error("Couldn't open the outbox: \(error.localizedDescription)", fix: nil)
    }
    hotKey = HotKey { [weak self] in self?.toggleFrontmost() }
    hotKeyOK = hotKey?.registered ?? false
    refreshApps()
    let nc = NSWorkspace.shared.notificationCenter
    for n in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
      observers.append(nc.addObserver(forName: n, object: nil, queue: .main) { [weak self] _ in Task { @MainActor in self?.refreshApps() } })
    }
    // Auto retry: fresh waiting takes every 5 s (connection refused is cheap: Live may simply be closed).
    retryTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in Task { @MainActor in await self?.retryDue() } }
    Task { await outbox?.sweep(); await refreshTakes() }
  }

  var isRecording: Bool { if case .recording = phase { return true }; return false }
  var isBusy: Bool { switch phase { case .starting, .recording, .sending: return true; default: return false } }

  var statusLine: String {
    switch phase {
    case .idle: return takes.contains { $0.state == .waiting } ? "Waiting for Live…" : "Ready"
    case .starting(let n): return "Starting \(n)…"
    case .recording(let n): return "Recording \(n)  \(Self.clock(elapsed)) / 5:00"
    case .sending(let n): return "Sending \(n) to Live…"
    case .placed(let s): return s
    case .error(let m, _): return m
    }
  }

  var fixLine: String? { if case .error(_, let f) = phase { return f }; return nil }

  static func clock(_ t: TimeInterval) -> String { String(format: "%d:%02d", Int(t) / 60, Int(t) % 60) }

  func refreshApps() {
    let me = ProcessInfo.processInfo.processIdentifier
    apps = NSWorkspace.shared.runningApplications
      .filter { $0.activationPolicy == .regular && $0.processIdentifier != me }
      .map { AudioApp(pid: $0.processIdentifier, name: $0.localizedName ?? $0.bundleIdentifier ?? "App \($0.processIdentifier)") }
      .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
  }

  /** The hotkey: record whatever app is in front; press again to stop. */
  func toggleFrontmost() {
    if isRecording { stop(); return }
    if isBusy { return }
    guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != ProcessInfo.processInfo.processIdentifier else {
      phase = .error("No app in front to record.", fix: "Click the app you want, then press ⌃⌥S.")
      return
    }
    record(AudioApp(pid: front.processIdentifier, name: front.localizedName ?? "App"))
  }

  func record(_ app: AudioApp) {
    guard !isBusy, let outbox else { return }
    phase = .starting(app.name)
    let id = UUIDv7.make()
    Task {
      // X-Drop-At: where Live's playhead was at Record, when it was playing (same rule as the extension)
      let st = await client.status()
      let at = st?.live?.playing == true ? st?.live?.song_beats : nil
      let url = await outbox.dir.appendingPathComponent("\(id).recording.wav")
      do {
        let (rec, title) = try await AppRecorder.start(pid: app.pid, appName: app.name, to: url)
        needsPermission = false
        rec.onAutoStop = { [weak self] why in self?.stop(notice: why) }
        recorder = rec
        let name = (title?.isEmpty == false ? title! : app.name)
        take = (id, name, at, Date())
        elapsed = 0
        phase = .recording(name)
        ticker = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
          Task { @MainActor in if let s = self?.take?.started { self?.elapsed = Date().timeIntervalSince(s) } }
        }
      } catch CaptureFailure.noPermission {
        needsPermission = true
        try? FileManager.default.removeItem(at: url)
        phase = .error("Mac Capture needs permission to record app audio.",
                       fix: "System Settings ▸ Privacy & Security ▸ Screen & System Audio Recording: turn on Mac Capture, then reopen it.")
      } catch {
        try? FileManager.default.removeItem(at: url)
        phase = .error("Couldn't record \(app.name): \(error.localizedDescription)", fix: nil)
      }
    }
  }

  func stop(notice: String? = nil) {
    guard isRecording, let rec = recorder, let t = take, let outbox else { return }
    recorder = nil
    take = nil
    ticker?.invalidate()
    ticker = nil
    phase = .sending(t.name)
    Task {
      do {
        let (seconds, _) = try await rec.stop()
        try await outbox.add(id: t.id, name: t.name, atBeats: t.atBeats, seconds: seconds, notice: notice, wavFile: rec.fileURL)
        await refreshTakes()
        let after = await outbox.deliver(t.id)
        show(after)
      } catch {
        phase = .error("Couldn't save the take: \(error.localizedDescription)", fix: nil)
      }
      await refreshTakes()
    }
  }

  private func show(_ r: OutboxRecord?) {
    guard let r else { phase = .idle; return }
    let capped = r.notice == "MAX_LENGTH" ? " (stopped at 5:00)" : ""
    switch r.state {
    case .placed:
      if let e = r.error { phase = .placed("\(e.message)\(capped)") }
      else if let res = r.result { phase = .placed("In Live: track \(res.track_number.map(String.init) ?? "?"), bar \(res.bar.map(String.init) ?? "?")\(capped)") }
      else { phase = .placed("In Live\(capped)") }
    case .waiting: phase = .error("Live isn't open — the take is saved and will send when it is.", fix: r.error?.fix)
    case .failed, .final: phase = .error(r.error?.message ?? "Something went wrong.", fix: r.error?.fix)
    case .sending: phase = .sending(r.name)
    }
  }

  func send(_ id: String) {
    guard let outbox, !isBusy else { return }
    phase = .sending(takes.first { $0.id == id }?.name ?? "take")
    Task { show(await outbox.deliver(id, manual: true)); await refreshTakes() }
  }

  func discard(_ id: String) {
    Task { await outbox?.discard(id); await refreshTakes() }
  }

  private func retryDue() async {
    guard let outbox, !isBusy, takes.contains(where: { $0.state == .waiting }) else { return }
    let done = await outbox.deliverDue()
    if let last = done.last, last.state != .waiting { show(last) }
    await refreshTakes()
  }

  private func refreshTakes() async { takes = await outbox?.list() ?? [] }

  func openPrivacySettings() {
    if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") { NSWorkspace.shared.open(u) }
  }
}

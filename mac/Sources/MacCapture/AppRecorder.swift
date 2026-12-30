// ScreenCaptureKit, audio only, one app (docs/mac-capture.md §1): SCContentFilter(display:including:[app])
// with capturesAudio, excludesCurrentProcessAudio, 48 kHz stereo. The video side is 2×2 px at 1 fps and ignored.
// Audio goes straight to disk through CaptureSink (16-bit WAV, capped at 5:00).
import CoreMedia
import CrateCaptureCore
import Foundation
import ScreenCaptureKit

enum CaptureFailure: LocalizedError {
  case noPermission
  case appNotFound(String)
  case noDisplay

  var errorDescription: String? {
    switch self {
    case .noPermission: return "Mac Capture needs Screen & System Audio Recording permission."
    case .appNotFound(let n): return "\(n) isn't available to record (is it still open?)."
    case .noDisplay: return "No display found to attach the capture to."
    }
  }
}

final class AppRecorder: NSObject, SCStreamOutput, SCStreamDelegate {
  let sink: CaptureSink
  let fileURL: URL
  /** Called once on the main queue when the take ends by itself: "MAX_LENGTH" or "STREAM_ENDED". */
  var onAutoStop: ((String) -> Void)?
  private let queue = DispatchQueue(label: "mac-capture.audio", qos: .userInitiated)
  private var stream: SCStream?
  private var ended = false
  private var writeError: Error?

  private init(sink: CaptureSink, fileURL: URL) {
    self.sink = sink
    self.fileURL = fileURL
  }

  /** Window title of the app's front window, for the clip name (Spotify shows "Artist - Song"). */
  static func frontWindowTitle(_ app: SCRunningApplication, in content: SCShareableContent) -> String? {
    content.windows
      .filter { $0.owningApplication?.processID == app.processID && $0.windowLayer == 0 && $0.isOnScreen }
      .compactMap { $0.title?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty }
  }

  /** Start recording the app with this pid. Throws CaptureFailure.noPermission if Screen Recording is off. */
  static func start(pid: pid_t, appName: String, to url: URL) async throws -> (AppRecorder, String?) {
    let content: SCShareableContent
    do { content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) } catch {
      throw CGPreflightScreenCaptureAccess() ? error : CaptureFailure.noPermission
    }
    guard let app = content.applications.first(where: { $0.processID == pid }) else { throw CaptureFailure.appNotFound(appName) }
    guard let display = content.displays.first else { throw CaptureFailure.noDisplay }
    let filter = SCContentFilter(display: display, including: [app], exceptingWindows: [])
    let cfg = SCStreamConfiguration()
    cfg.capturesAudio = true
    cfg.excludesCurrentProcessAudio = true
    cfg.sampleRate = PCM.targetRate
    cfg.channelCount = PCM.targetChannels
    cfg.width = 2
    cfg.height = 2
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
    cfg.showsCursor = false
    cfg.queueDepth = 3

    let rec = AppRecorder(sink: CaptureSink(writer: try WavFileWriter(url: url)), fileURL: url)
    let s = SCStream(filter: filter, configuration: cfg, delegate: rec)
    try s.addStreamOutput(rec, type: .audio, sampleHandlerQueue: rec.queue)
    try s.addStreamOutput(rec, type: .screen, sampleHandlerQueue: rec.queue)   // without it SCK logs every dropped frame
    try await s.startCapture()
    rec.stream = s
    return (rec, frontWindowTitle(app, in: content))
  }

  /** Stop and close the WAV. Returns seconds recorded and the peak (0…1). */
  func stop() async throws -> (seconds: Double, peak: Float) {
    if let s = stream { stream = nil; try? await s.stopCapture() }
    try queue.sync {
      ended = true
      try sink.writer.finish()
      if let e = writeError { throw e }
    }
    return (sink.seconds, sink.peak)
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .audio, !ended, sb.isValid, let fd = sb.formatDescription,
          let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fd)?.pointee else { return }
    do {
      let more = try sb.withAudioBufferList { abl, _ -> Bool in
        guard let chans = PCM.channels(from: abl.unsafePointer, format: asbd) else { return true }
        return try sink.append(chans, rate: asbd.mSampleRate)
      }
      if !more { autoStop("MAX_LENGTH") }
    } catch {
      writeError = error
      autoStop("STREAM_ENDED")
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    queue.async { self.autoStop("STREAM_ENDED") }
  }

  private var autoStopped = false
  private func autoStop(_ why: String) {
    guard !autoStopped else { return }
    autoStopped = true
    DispatchQueue.main.async { self.onAutoStop?(why) }
  }
}

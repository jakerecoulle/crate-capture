// PCM conversion for Mac Capture: ScreenCaptureKit hands us Float32 (usually planar, 48 kHz stereo as we ask),
// the device takes 16-bit WAV. Everything here is pure and unit tested.
//   PCM.channels(from:format:)  AudioBufferList (float32/int16, planar or interleaved) -> [[Float]] per channel
//   PCM.stereo(_:)              mono -> both sides; more than 2 channels -> the first two
//   LinearResampler             any rate -> 48 kHz, stateful across buffers
//   PCM.interleaveToInt16(_:)   [[Float]] -> interleaved Int16 (clamped, rounded, NaN -> 0)
//   CaptureSink                 all of the above into a WavFileWriter, with the 5:00 cap and a peak meter
import AudioToolbox
import Foundation

public enum PCM {
  public static let targetRate = 48_000
  public static let targetChannels = 2

  public static func int16(_ x: Float) -> Int16 {
    guard x.isFinite else { return 0 }
    let c = max(-1, min(1, x))
    return Int16((c * 32767).rounded())
  }

  public static func interleaveToInt16(_ chans: [[Float]]) -> [Int16] {
    guard let n = chans.first?.count else { return [] }
    let nch = chans.count
    var out = [Int16](repeating: 0, count: n * nch)
    for c in 0..<nch {
      let ch = chans[c]
      for i in 0..<min(n, ch.count) { out[i * nch + c] = int16(ch[i]) }
    }
    return out
  }

  public static func stereo(_ chans: [[Float]]) -> [[Float]] {
    switch chans.count {
    case 0: return [[], []]
    case 1: return [chans[0], chans[0]]
    case 2: return chans
    default: return [chans[0], chans[1]]
    }
  }

  public static func peak(_ chans: [[Float]]) -> Float {
    var p: Float = 0
    for ch in chans { for x in ch where x.isFinite { p = max(p, abs(x)) } }
    return p
  }

  /** De-planarise one buffer list. Float32 and Int16, interleaved or not; anything else gives nil. */
  public static func channels(from abl: UnsafePointer<AudioBufferList>, format f: AudioStreamBasicDescription) -> [[Float]]? {
    let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: abl))
    let isFloat = f.mFormatFlags & kAudioFormatFlagIsFloat != 0
    let planar = f.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
    let nch = Int(f.mChannelsPerFrame)
    guard f.mFormatID == kAudioFormatLinearPCM, nch > 0, (isFloat && f.mBitsPerChannel == 32) || (!isFloat && f.mBitsPerChannel == 16) else { return nil }
    let bytesPerSample = Int(f.mBitsPerChannel) / 8
    func samples(_ b: AudioBuffer) -> [Float] {
      guard let p = b.mData else { return [] }
      let n = Int(b.mDataByteSize) / bytesPerSample
      if isFloat { return Array(UnsafeBufferPointer(start: p.assumingMemoryBound(to: Float.self), count: n)) }
      return UnsafeBufferPointer(start: p.assumingMemoryBound(to: Int16.self), count: n).map { Float($0) / 32768 }
    }
    if planar {
      guard buffers.count >= nch else { return nil }
      return (0..<nch).map { samples(buffers[$0]) }
    }
    guard let b = buffers.first else { return nil }
    let flat = samples(b)
    let frames = flat.count / nch
    return (0..<nch).map { c in (0..<frames).map { flat[$0 * nch + c] } }
  }
}

/** Linear-interpolating resampler; keeps its phase and last frame between buffers, so chunked == one shot. */
public struct LinearResampler {
  public let from: Double
  public let to: Double
  private let step: Double
  private var prev: [Float]? = nil
  private var pos: Double = 1   // next output position; 0 = prev frame, 1 = first frame of the new buffer

  public init(from: Double, to: Double = Double(PCM.targetRate)) {
    self.from = from
    self.to = to
    step = from / to
  }

  public var isPassthrough: Bool { from == to }

  public mutating func process(_ chans: [[Float]]) -> [[Float]] {
    if isPassthrough { return chans }
    guard let n = chans.first?.count, n > 0 else { return chans.map { _ in [] } }
    let nch = chans.count
    let last = prev ?? chans.map { $0[0] }
    var out = [[Float]](repeating: [], count: nch)
    let est = Int((Double(n) / step).rounded(.up)) + 1
    for c in 0..<nch { out[c].reserveCapacity(est) }
    // x[0] = last, x[k] = chans[c][k-1]
    while pos < Double(n) {
      let i = Int(pos), f = Float(pos - Double(i))
      for c in 0..<nch {
        let a = i == 0 ? last[c] : chans[c][i - 1]
        let b = chans[c][i]
        out[c].append(a + (b - a) * f)
      }
      pos += step
    }
    pos -= Double(n)
    prev = chans.map { $0[n - 1] }
    return out
  }
}

/** What the capture callback feeds: any format in, 48 kHz stereo 16-bit WAV out, capped at maxSeconds. */
public final class CaptureSink {
  public let writer: WavFileWriter
  public let maxFrames: Int
  public private(set) var peak: Float = 0
  private var resampler: LinearResampler?

  public init(writer: WavFileWriter, maxSeconds: Double = Limits.maxSeconds) {
    self.writer = writer
    maxFrames = Int(maxSeconds * Double(writer.sampleRate))
  }

  public var isFull: Bool { writer.frames >= maxFrames }
  public var seconds: Double { writer.seconds }

  /** Append one buffer at `rate`. Returns false once the cap is reached (the rest is dropped). */
  @discardableResult
  public func append(_ chans: [[Float]], rate: Double) throws -> Bool {
    if isFull { return false }
    if resampler?.from != rate { resampler = LinearResampler(from: rate, to: Double(writer.sampleRate)) }
    var st = resampler!.process(PCM.stereo(chans))
    let room = maxFrames - writer.frames
    if let n = st.first?.count, n > room { st = st.map { Array($0.prefix(room)) } }
    peak = max(peak, PCM.peak(st))
    try writer.append(interleaved: PCM.interleaveToInt16(st))
    return !isFull
  }
}

public enum Limits {
  /** Same as the extension and the device's TOO_LONG. */
  public static let maxSeconds: Double = 300
  /** Takes older than this never auto-send (the extension's STALE_MS); the menu offers Send instead. */
  public static let staleSeconds: Double = 600
  /** Placed takes keep their audio this long, like the extension's outbox. */
  public static let keepSeconds: Double = 24 * 3600
}

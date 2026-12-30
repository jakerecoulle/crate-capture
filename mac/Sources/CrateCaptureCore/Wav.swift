// 16-bit PCM WAV, the format the device takes on POST /v2/drops (contracts/drop-v2.md; device wavio.mjs).
// WavFileWriter streams samples to disk and patches the RIFF and data sizes on finish(), so a 5:00 take
// never sits in memory.
import Foundation

public enum Wav {
  public static let headerBytes = 44

  /** The canonical 44-byte header for 16-bit PCM. */
  public static func header(sampleRate: Int, channels: Int, dataBytes: Int) -> Data {
    var d = Data(capacity: headerBytes)
    func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    let blockAlign = channels * 2
    d.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + dataBytes))
    d.append(contentsOf: Array("WAVE".utf8))
    d.append(contentsOf: Array("fmt ".utf8)); u32(16)
    u16(1)                                  // PCM
    u16(UInt16(channels))
    u32(UInt32(sampleRate))
    u32(UInt32(sampleRate * blockAlign))    // byte rate
    u16(UInt16(blockAlign))
    u16(16)                                 // bits per sample
    d.append(contentsOf: Array("data".utf8)); u32(UInt32(dataBytes))
    return d
  }

  /** A whole WAV in memory (tests, small clips). */
  public static func encode(interleaved samples: [Int16], sampleRate: Int, channels: Int) -> Data {
    var d = header(sampleRate: sampleRate, channels: channels, dataBytes: samples.count * 2)
    d.append(littleEndianBytes(samples))
    return d
  }

  static func littleEndianBytes(_ samples: [Int16]) -> Data {
    var out = Data(count: samples.count * 2)
    out.withUnsafeMutableBytes { raw in
      let p = raw.bindMemory(to: Int16.self)
      for i in samples.indices { p[i] = samples[i].littleEndian }
    }
    return out
  }
}

public enum WavWriterError: Error, Equatable {
  case finished
  case notInterleaved(count: Int, channels: Int)
}

public final class WavFileWriter {
  public let url: URL
  public let sampleRate: Int
  public let channels: Int
  public private(set) var frames = 0
  private var handle: FileHandle?

  public init(url: URL, sampleRate: Int = 48_000, channels: Int = 2) throws {
    self.url = url
    self.sampleRate = sampleRate
    self.channels = channels
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    guard FileManager.default.createFile(atPath: url.path, contents: Wav.header(sampleRate: sampleRate, channels: channels, dataBytes: 0),
                                         attributes: [.posixPermissions: 0o600]) else {
      throw CocoaError(.fileWriteUnknown, userInfo: [NSFilePathErrorKey: url.path])
    }
    handle = try FileHandle(forWritingTo: url)
    try handle?.seekToEnd()
  }

  public var seconds: Double { Double(frames) / Double(sampleRate) }

  public func append(interleaved samples: [Int16]) throws {
    guard let h = handle else { throw WavWriterError.finished }
    guard samples.count % channels == 0 else { throw WavWriterError.notInterleaved(count: samples.count, channels: channels) }
    if samples.isEmpty { return }
    try h.write(contentsOf: Wav.littleEndianBytes(samples))
    frames += samples.count / channels
  }

  /** Patch the sizes and close. Safe to call twice. */
  public func finish() throws {
    guard let h = handle else { return }
    handle = nil
    let header = Wav.header(sampleRate: sampleRate, channels: channels, dataBytes: frames * channels * 2)
    try h.seek(toOffset: 0)
    try h.write(contentsOf: header)
    try h.synchronize()
    try h.close()
  }

  deinit { try? finish() }
}

import AudioToolbox
import Foundation
import Testing
@testable import CrateCaptureCore

private func tmpDir() -> URL {
  let u = FileManager.default.temporaryDirectory.appendingPathComponent("mac-capture-tests-\(UUID().uuidString)", isDirectory: true)
  try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
  return u
}

private func u32(_ d: Data, _ o: Int) -> UInt32 { d.subdata(in: o..<o + 4).withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }.littleEndian }
private func u16(_ d: Data, _ o: Int) -> UInt16 { d.subdata(in: o..<o + 2).withUnsafeBytes { $0.loadUnaligned(as: UInt16.self) }.littleEndian }
private func s16(_ d: Data, _ o: Int) -> Int16 { Int16(bitPattern: u16(d, o)) }

@Suite struct WavTests {
  @Test func headerIsCanonical16BitPCM() {
    let h = Wav.header(sampleRate: 48_000, channels: 2, dataBytes: 400)
    #expect(h.count == 44)
    #expect(String(data: h[0..<4], encoding: .ascii) == "RIFF")
    #expect(u32(h, 4) == 436)
    #expect(String(data: h[8..<16], encoding: .ascii) == "WAVEfmt ")
    #expect(u32(h, 16) == 16)
    #expect(u16(h, 20) == 1)
    #expect(u16(h, 22) == 2)
    #expect(u32(h, 24) == 48_000)
    #expect(u32(h, 28) == 192_000)
    #expect(u16(h, 32) == 4)
    #expect(u16(h, 34) == 16)
    #expect(String(data: h[36..<40], encoding: .ascii) == "data")
    #expect(u32(h, 40) == 400)
  }

  @Test func fileWriterStreamsThenPatchesSizes() throws {
    let url = tmpDir().appendingPathComponent("take.wav")
    let w = try WavFileWriter(url: url)
    try w.append(interleaved: [1, -1, 2, -2])
    try w.append(interleaved: [])
    try w.append(interleaved: [32767, -32768])
    #expect(w.frames == 3)
    try w.finish()
    try w.finish()   // twice is fine
    let d = try Data(contentsOf: url)
    #expect(d.count == 44 + 12)
    #expect(u32(d, 4) == 36 + 12)
    #expect(u32(d, 40) == 12)
    #expect([44, 46, 48, 50, 52, 54].map { s16(d, $0) } == [1, -1, 2, -2, 32767, -32768])
    let perms = try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int
    #expect(perms == 0o600)
    #expect(throws: WavWriterError.finished) { try w.append(interleaved: [0, 0]) }
  }

  @Test func fileWriterRefusesHalfFrames() throws {
    let w = try WavFileWriter(url: tmpDir().appendingPathComponent("x.wav"))
    #expect(throws: WavWriterError.notInterleaved(count: 3, channels: 2)) { try w.append(interleaved: [1, 2, 3]) }
  }

  @Test func encodeInMemoryMatchesFileWriter() throws {
    let url = tmpDir().appendingPathComponent("a.wav")
    let w = try WavFileWriter(url: url, sampleRate: 44_100, channels: 1)
    try w.append(interleaved: [5, 6, 7])
    try w.finish()
    #expect(try Data(contentsOf: url) == Wav.encode(interleaved: [5, 6, 7], sampleRate: 44_100, channels: 1))
  }
}

@Suite struct PCMTests {
  @Test func float32ToInt16ClampsRoundsAndZeroesNaN() {
    #expect(PCM.int16(0) == 0)
    #expect(PCM.int16(1) == 32767)
    #expect(PCM.int16(-1) == -32767)
    #expect(PCM.int16(2.5) == 32767)
    #expect(PCM.int16(-7) == -32767)
    #expect(PCM.int16(0.5) == 16384)
    #expect(PCM.int16(.nan) == 0)
    #expect(PCM.int16(.infinity) == 0)
  }

  @Test func interleavesChannels() {
    #expect(PCM.interleaveToInt16([[0, 1], [-1, 0.5]]) == [0, -32767, 32767, 16384])
    #expect(PCM.interleaveToInt16([]) == [])
  }

  @Test func stereoFromMonoAndMulti() {
    #expect(PCM.stereo([[1, 2]]) == [[1, 2], [1, 2]])
    #expect(PCM.stereo([[1], [2], [3]]) == [[1], [2]])
    #expect(PCM.stereo([]) == [[], []])
  }

  @Test func deplanarisesFloat32NonInterleaved() {
    var l: [Float] = [0.1, 0.2, 0.3], r: [Float] = [-0.1, -0.2, -0.3]
    let abl = AudioBufferList.allocate(maximumBuffers: 2)
    defer { free(abl.unsafeMutablePointer) }
    l.withUnsafeMutableBytes { lp in
      r.withUnsafeMutableBytes { rp in
        abl[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: 12, mData: lp.baseAddress)
        abl[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: 12, mData: rp.baseAddress)
        let f = AudioStreamBasicDescription(mSampleRate: 48_000, mFormatID: kAudioFormatLinearPCM,
                                            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsNonInterleaved | kAudioFormatFlagIsPacked,
                                            mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0)
        let ch = PCM.channels(from: abl.unsafePointer, format: f)
        #expect(ch == [[0.1, 0.2, 0.3], [-0.1, -0.2, -0.3]])
      }
    }
  }

  @Test func deinterleavesInt16AndRefusesUnknownFormats() {
    var s: [Int16] = [16384, -16384, 0, 32767]
    let abl = AudioBufferList.allocate(maximumBuffers: 1)
    defer { free(abl.unsafeMutablePointer) }
    s.withUnsafeMutableBytes { p in
      abl[0] = AudioBuffer(mNumberChannels: 2, mDataByteSize: 8, mData: p.baseAddress)
      var f = AudioStreamBasicDescription(mSampleRate: 44_100, mFormatID: kAudioFormatLinearPCM,
                                          mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
                                          mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 2, mBitsPerChannel: 16, mReserved: 0)
      #expect(PCM.channels(from: abl.unsafePointer, format: f) == [[0.5, 0], [-0.5, Float(32767) / 32768]])
      f.mBitsPerChannel = 24
      #expect(PCM.channels(from: abl.unsafePointer, format: f) == nil)
    }
  }

  private func sine(_ hz: Double, rate: Double, frames: Int) -> [Float] {
    (0..<frames).map { Float(sin(2 * .pi * hz * Double($0) / rate)) }
  }

  private func zeroCrossings(_ x: [Float]) -> Int {
    zip(x, x.dropFirst()).filter { ($0 < 0) != ($1 < 0) }.count
  }

  @Test func resamples44100To48000KeepingPitch() {
    var rs = LinearResampler(from: 44_100)
    let x = sine(1000, rate: 44_100, frames: 44_100)
    let y = rs.process([x])[0]
    #expect(abs(y.count - 48_000) <= 2)
    // 1 kHz for 1 s: ~2000 zero crossings at either rate
    #expect(abs(zeroCrossings(y) - 2000) <= 3)
    // close to an ideal 1 kHz sine at 48 kHz
    let ideal = sine(1000, rate: 48_000, frames: y.count)
    let err = zip(y, ideal).map { abs($0 - $1) }.max() ?? 1
    #expect(err < 0.02)
  }

  @Test func chunkedResamplingEqualsOneShot() {
    let x = sine(440, rate: 44_100, frames: 10_000)
    var one = LinearResampler(from: 44_100)
    let a = one.process([x, x])
    var chunked = LinearResampler(from: 44_100)
    var b: [[Float]] = [[], []]
    var i = 0
    for n in [1, 7, 512, 1000, 3333] + Array(repeating: 1000, count: 6) where i < x.count {
      let part = Array(x[i..<min(x.count, i + n)])
      let o = chunked.process([part, part])
      b[0] += o[0]; b[1] += o[1]
      i += n
    }
    #expect(a[0].count == b[0].count)
    #expect(zip(a[0], b[0]).allSatisfy { abs($0 - $1) < 1e-6 })
  }

  @Test func passthroughAt48k() {
    var rs = LinearResampler(from: 48_000)
    #expect(rs.isPassthrough)
    #expect(rs.process([[1, 2, 3]]) == [[1, 2, 3]])
  }

  @Test func sinkWritesStereo48kAndStopsAtTheCap() throws {
    let url = tmpDir().appendingPathComponent("s.wav")
    let sink = CaptureSink(writer: try WavFileWriter(url: url), maxSeconds: 0.5)
    // mono 44.1 kHz in: becomes 48 kHz stereo
    #expect(try sink.append([sine(1000, rate: 44_100, frames: 11_025)], rate: 44_100))
    #expect(abs(sink.writer.frames - 12_000) <= 2)
    #expect(sink.peak > 0.99)
    #expect(try sink.append([[Float](repeating: 0.1, count: 48_000)], rate: 48_000) == false)
    #expect(sink.writer.frames == 24_000)
    #expect(sink.isFull)
    #expect(try sink.append([[0.1]], rate: 48_000) == false)
    try sink.writer.finish()
    let d = try Data(contentsOf: url)
    #expect(u16(d, 22) == 2)
    #expect(u32(d, 24) == 48_000)
    #expect(u32(d, 40) == 24_000 * 4)
    #expect(s16(d, 44) == s16(d, 46), "mono copied to both sides")
  }
}

@Suite struct IdTests {
  @Test func uuidv7LayoutAndTime() {
    let t = Date(timeIntervalSince1970: 1_767_052_800.123)
    let id = UUIDv7.make(now: t, random: { [UInt8](repeating: 0xff, count: $0) })
    #expect(UUIDv7.isValid(id))
    #expect(id.hasPrefix(String(format: "%012llx", UInt64(1_767_052_800_123)).prefix(8)))
    #expect(id != UUIDv7.make())
    #expect(UUIDv7.isValid(UUIDv7.make()))
  }

  @Test func helperTokenReadAndRefuse() throws {
    let dir = tmpDir()
    let f = dir.appendingPathComponent("helper-token")
    #expect(throws: HelperToken.Failure.missing) { try HelperToken.read(at: f) }
    try "not hex\n".write(to: f, atomically: true, encoding: .utf8)
    #expect(throws: HelperToken.Failure.malformed) { try HelperToken.read(at: f) }
    let t = UUIDv7.secureRandom(32).map { String(format: "%02x", $0) }.joined()
    try "\(t)\n".write(to: f, atomically: true, encoding: .utf8)
    #expect(try HelperToken.read(at: f) == t)
  }

  @Test func encodeURIComponentMatchesJavaScript() {
    #expect(DeviceClient.encodeURIComponent("Tab · Title/1") == "Tab%20%C2%B7%20Title%2F1")
    #expect(DeviceClient.encodeURIComponent("a-b_c.d!e~f*g'h(i)") == "a-b_c.d!e~f*g'h(i)")
    #expect(DeviceClient.encodeURIComponent("&=?#+") == "%26%3D%3F%23%2B")
  }
}

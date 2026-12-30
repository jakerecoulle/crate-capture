// DeviceClient against a fake device on test ports (47901: the Swift fake; 47903: the repo's real device code
// on FakeLive via node), and the Outbox state machine with a scripted sender. Never port 47823, never sound.
import Foundation
import Testing
@testable import CrateCaptureCore

private func tmpDir() -> URL {
  let u = FileManager.default.temporaryDirectory.appendingPathComponent("mac-capture-tests-\(UUID().uuidString)", isDirectory: true)
  try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
  return u
}

private func toneWav(seconds: Double = 1, in dir: URL = tmpDir()) throws -> URL {
  let url = dir.appendingPathComponent("tone.wav")
  let w = try WavFileWriter(url: url)
  let n = Int(seconds * 48_000)
  let x = (0..<n).map { Float(0.1 * sin(2 * Double.pi * 440 * Double($0) / 48_000)) }   // -20 dBFS, never played
  try w.append(interleaved: PCM.interleaveToInt16([x, x]))
  try w.finish()
  return url
}

private let testToken = UUIDv7.secureRandom(32).map { String(format: "%02x", $0) }.joined()
private let placedJSON = #"{"id":"I","state":"placed","track_number":3,"track_name":"Spotify","bar":9,"beat_time":32,"file_path":"/x/Spotify.wav","dur_s":1}"#

@Suite(.serialized) struct DeviceClientTests {
  func client(_ port: UInt16, postTimeout: TimeInterval = 5, token: String? = testToken) -> DeviceClient {
    DeviceClient(base: URL(string: "http://127.0.0.1:\(port)")!, token: {
      guard let token else { throw HelperToken.Failure.missing }
      return token
    }, postTimeout: postTimeout, pollInterval: 0.05, pollMax: 2)
  }

  @Test func postsTheContractHeadersWithNoOriginAndGetsPlaced() async throws {
    let s = try FakeHTTPServer(port: 47901) { _ in FakeResponse(status: 200, json: placedJSON) }
    defer { s.stop() }
    let wav = try toneWav()
    let id = UUIDv7.make()
    let out = await client(47901).send(DropHead(id: id, name: "Artist – Song/1", atBeats: 48.5), wavFile: wav)
    guard case .placed(let r) = out else { Issue.record("not placed: \(out)"); return }
    #expect(r.track_number == 3 && r.bar == 9)
    let req = try #require(s.requests.first)
    #expect(req.method == "POST" && req.path == "/v2/drops")
    #expect(req.headers["host"] == "127.0.0.1:47901")
    #expect(req.headers["origin"] == nil)
    #expect(req.headers["x-drop-id"] == id)
    #expect(req.headers["x-drop-source"] == "mac")
    #expect(req.headers["x-drop-name"] == "Artist%20%E2%80%93%20Song%2F1")
    #expect(req.headers["x-drop-at"] == "48.5")
    #expect(req.headers["x-crate-helper-token"] == testToken)
    #expect(req.headers["content-type"] == "audio/wav")
    #expect(req.body == (try Data(contentsOf: wav)))
  }

  @Test func errorBodiesMapToRetryableOrFinal() async throws {
    let s = try FakeHTTPServer(port: 47901) { _ in FakeResponse(status: 422, json: #"{"id":"I","code":"SILENT","message":"That was silent","fix":"Check"}"#) }
    defer { s.stop() }
    let out = await client(47901).send(DropHead(id: UUIDv7.make(), name: "x"), wavFile: try toneWav())
    #expect(out == .error(DropError(code: "SILENT", message: "That was silent", fix: "Check"), status: 422))
    #expect(DropError(code: "SILENT", message: "").retryable == false)
    #expect(DropError(code: "LIVE_BUSY", message: "").retryable == true)
    #expect(DropError(code: "FORBIDDEN", message: "").retryable == true)
    s.handler = { _ in FakeResponse(status: 200, json: #"{"id":"I","state":"duplicate","track_number":4}"#) }
    if case .landed(_, let e) = await client(47901).send(DropHead(id: UUIDv7.make(), name: "x"), wavFile: try toneWav()) {
      #expect(e.code == "DUPLICATE")
    } else { Issue.record("duplicate not landed") }
  }

  @Test func timeoutThenPollsGetUntilPlaced() async throws {
    let s = try FakeHTTPServer(port: 47901) { req in
      if req.method == "POST" { return FakeResponse(status: 200, json: placedJSON, delay: 3) }   // longer than the client waits
      return FakeResponse(status: 200, json: placedJSON)
    }
    defer { s.stop() }
    let id = UUIDv7.make()
    let out = await client(47901, postTimeout: 0.5).send(DropHead(id: id, name: "x"), wavFile: try toneWav())
    guard case .placed = out else { Issue.record("not placed: \(out)"); return }
    #expect(s.requests.contains { $0.method == "GET" && $0.path == "/v2/drops/\(id)" && $0.headers["x-crate-helper-token"] == testToken })
  }

  @Test func refusedConnectionIsOfflineAndMissingTokenIsOffline() async throws {
    let wav = try toneWav()
    if case .offline(let e) = await client(47902).send(DropHead(id: UUIDv7.make(), name: "x"), wavFile: wav) {
      #expect(e.code == "OFFLINE")
    } else { Issue.record("not offline") }
    if case .offline(let e) = await client(47902, token: nil).send(DropHead(id: UUIDv7.make(), name: "x"), wavFile: wav) {
      #expect(e.code == "NO_TOKEN")
    } else { Issue.record("no token not offline") }
  }

  /** The real device code (server.mjs, ingest, lom.js on FakeLive) via node, on test port 47903. */
  @Test func endToEndAgainstTheRepoFakeDevice() async throws {
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let script = repo.appendingPathComponent("device/test/fake_device.mjs")
    #expect(FileManager.default.fileExists(atPath: script.path))
    let tokenDir = tmpDir()
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = ["node", script.path, "--port", "47903", "--helper-token-dir", tokenDir.path, "--song-beats", "32"]
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    try p.run()   // /usr/bin/env node: without node the line check below fails loudly
    defer { p.terminate(); p.waitUntilExit() }
    let line = await Task.detached { String(decoding: pipe.fileHandleForReading.availableData, as: UTF8.self) }.value
    guard line.contains("fake device on") else { Issue.record("fake device did not start: \(line)"); return }

    let tokenFile = tokenDir.appendingPathComponent("helper-token")
    let perms = try FileManager.default.attributesOfItem(atPath: tokenFile.path)[.posixPermissions] as? Int
    #expect(perms == 0o600)
    let c = DeviceClient(base: URL(string: "http://127.0.0.1:47903")!, token: { try HelperToken.read(at: tokenFile) }, postTimeout: 10)
    let st = await c.status()
    #expect(st?.api == 2)
    let id = UUIDv7.make()
    let wav = try toneWav()
    let out = await c.send(DropHead(id: id, name: "Spotify"), wavFile: wav)
    guard case .placed(let r) = out else { Issue.record("not placed: \(out)"); return }
    #expect(r.state == "placed" && r.track_number == 3 && r.bar == 9)
    #expect(r.file_path?.hasSuffix("Spotify.wav") == true)
    #expect(await c.send(DropHead(id: id, name: "Spotify"), wavFile: wav) == out, "same id: same answer, no second clip")

    let wrong = DeviceClient(base: URL(string: "http://127.0.0.1:47903")!, token: { String(repeating: "0", count: 64) })
    guard case .error(let e, let status) = await wrong.send(DropHead(id: UUIDv7.make(), name: "x"), wavFile: wav) else { Issue.record("wrong token accepted"); return }
    #expect(e.code == "FORBIDDEN" && status == 403)
  }
}

/** A scripted sender: one outcome per call. */
private final class ScriptSender: DropSender, @unchecked Sendable {
  private let lock = NSLock()
  private var outcomes: [SendOutcome]
  private(set) var calls: [DropHead] = []
  init(_ o: [SendOutcome]) { outcomes = o }
  func send(_ head: DropHead, wavFile: URL) async -> SendOutcome {
    lock.withLock {
      calls.append(head)
      #expect(FileManager.default.fileExists(atPath: wavFile.path))
      return outcomes.isEmpty ? .offline(DropError(code: "OFFLINE", message: "")) : outcomes.removeFirst()
    }
  }
}

private final class Clock: @unchecked Sendable {
  var t = Date(timeIntervalSince1970: 1_767_052_800)
  func now() -> Date { t }
}

@Suite struct OutboxTests {
  let placed = DropResult(id: "I", state: "placed", track_number: 3)

  @Test func offlineWaitsThenAutoRetryPlacesWithTheSameId() async throws {
    let dir = tmpDir(), clock = Clock()
    let sender = ScriptSender([.offline(DropError(code: "OFFLINE", message: "refused")), .placed(placed)])
    let ob = try Outbox(dir: dir.appendingPathComponent("ob"), sender: sender, now: { clock.now() })
    let id = UUIDv7.make()
    try await ob.add(id: id, name: "Spotify", atBeats: 16, seconds: 1, wavFile: try toneWav(in: dir))
    #expect(await ob.get(id)?.state == .waiting)
    #expect(await ob.deliver(id)?.state == .waiting)
    clock.t += 5
    let after = await ob.deliverDue()
    #expect(after.map(\.state) == [.placed])
    #expect(sender.calls.map(\.id) == [id, id])
    #expect(sender.calls.first?.atBeats == 16)
    #expect(await ob.get(id)?.attempts == 2)
  }

  @Test func retryableErrorFailsUntilManualRetry_finalErrorIsFinal() async throws {
    let dir = tmpDir()
    let sender = ScriptSender([.error(DropError(code: "LIVE_BUSY", message: ""), status: 503), .placed(placed),
                               .error(DropError(code: "SILENT", message: ""), status: 422)])
    let ob = try Outbox(dir: dir.appendingPathComponent("ob"), sender: sender)
    let a = UUIDv7.make(), b = UUIDv7.make()
    try await ob.add(id: a, name: "A", atBeats: nil, seconds: 1, wavFile: try toneWav(in: tmpDir()))
    #expect(await ob.deliver(a)?.state == .failed)
    #expect(await ob.deliverDue().isEmpty, "failed takes don't auto-retry")
    #expect(await ob.deliver(a, manual: true)?.state == .placed)
    try await ob.add(id: b, name: "B", atBeats: nil, seconds: 1, wavFile: try toneWav(in: tmpDir()))
    let fb = await ob.deliver(b)
    #expect(fb?.state == .final && fb?.error?.code == "SILENT")
    #expect(await ob.deliver(b, manual: true)?.state == .final, "final stays final")
  }

  @Test func staleTakesNeverAutoSendButManualSendWorks() async throws {
    let clock = Clock()
    let sender = ScriptSender([.placed(placed)])
    let ob = try Outbox(dir: tmpDir(), sender: sender, now: { clock.now() })
    let id = UUIDv7.make()
    try await ob.add(id: id, name: "old", atBeats: nil, seconds: 1, wavFile: try toneWav())
    clock.t += Limits.staleSeconds + 1
    #expect(await ob.deliverDue().isEmpty)
    #expect(sender.calls.isEmpty)
    #expect(await ob.deliver(id, manual: true)?.state == .placed)
  }

  @Test func survivesARestartMidSendAndSweepsOldPlacedTakes() async throws {
    let dir = tmpDir(), clock = Clock()
    let id = UUIDv7.make()
    do {
      let ob = try Outbox(dir: dir, sender: ScriptSender([]), now: { clock.now() })
      try await ob.add(id: id, name: "crash", atBeats: nil, seconds: 1, wavFile: try toneWav())
    }
    // simulate a crash while sending
    let jf = dir.appendingPathComponent("\(id).json")
    let txt = try String(contentsOf: jf, encoding: .utf8).replacingOccurrences(of: #""state":"waiting""#, with: #""state":"sending""#)
    try txt.write(to: jf, atomically: true, encoding: .utf8)
    #expect(try FileManager.default.attributesOfItem(atPath: jf.path)[.posixPermissions] as? Int == 0o600)
    let sender = ScriptSender([.placed(placed)])
    let ob = try Outbox(dir: dir, sender: sender, now: { clock.now() })
    #expect(await ob.get(id)?.state == .waiting, "sending at load -> waiting")
    #expect(await ob.deliverDue().first?.state == .placed)
    clock.t += Limits.keepSeconds + 1
    await ob.sweep()
    #expect(await ob.list().isEmpty)
    #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent("\(id).wav").path))
  }

  @Test func missingAudioIsFinal() async throws {
    let dir = tmpDir()
    let ob = try Outbox(dir: dir, sender: DeviceClient(base: URL(string: "http://127.0.0.1:47902")!, token: { testToken }))
    let id = UUIDv7.make()
    try await ob.add(id: id, name: "gone", atBeats: nil, seconds: 1, wavFile: try toneWav())
    try FileManager.default.removeItem(at: await ob.audioURL(id))
    let r = await ob.deliver(id)
    #expect(r?.state == .final && r?.error?.code == "AUDIO_MISSING")
  }
}

// Mac Capture's outbox, the same state machine as the extension's (extension/lib/drops.ts): every take is
// written here BEFORE any network call, so a closed Live or a crash never loses it.
//
//   waiting ──deliver──▶ sending ──200──▶ placed (audio dropped after 24 h)
//      ▲                    │ refused/no token ─▶ waiting   (auto retry while fresh)
//      │                    │ retryable error  ─▶ failed    (Retry)
//      └────── Retry ───────┘ final error      ─▶ final     (SILENT, TOO_LONG, …)
//
// Files: <dir>/<id>.wav and <dir>/<id>.json (0600). A take older than 10 min never auto-sends (stale);
// the menu offers Send for it. The drop id is the X-Drop-Id, so any retry is idempotent on the device.
import Foundation

public enum DropState: String, Codable, Sendable { case waiting, sending, placed, failed, final }

public struct OutboxRecord: Codable, Equatable, Sendable, Identifiable {
  public var id: String
  public var name: String
  public var state: DropState
  public var createdAt: Date
  public var updatedAt: Date
  public var atBeats: Double?
  public var seconds: Double
  public var attempts: Int
  /** why the take ended early: MAX_LENGTH, STREAM_ENDED */
  public var notice: String?
  public var result: DropResult?
  public var error: DropError?

  public var head: DropHead { DropHead(id: id, name: name, atBeats: atBeats) }
}

public actor Outbox {
  public let dir: URL
  let sender: DropSender
  let now: @Sendable () -> Date
  let staleAfter: TimeInterval
  let keep: TimeInterval
  private var recs: [String: OutboxRecord] = [:]
  private var inFlight = Set<String>()

  public init(dir: URL, sender: DropSender, now: @escaping @Sendable () -> Date = { Date() },
              staleAfter: TimeInterval = Limits.staleSeconds, keep: TimeInterval = Limits.keepSeconds) throws {
    self.dir = dir
    self.sender = sender
    self.now = now
    self.staleAfter = staleAfter
    self.keep = keep
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let dec = JSONDecoder()
    dec.dateDecodingStrategy = .millisecondsSince1970
    let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
    // a take cut off by a quit or crash mid-recording (<id>.recording.wav) never reached the outbox: drop it
    for f in files where f.lastPathComponent.hasSuffix(".recording.wav") { try? FileManager.default.removeItem(at: f) }
    for f in files where f.pathExtension == "json" {
      guard let d = try? Data(contentsOf: f), var r = try? dec.decode(OutboxRecord.self, from: d) else { continue }
      if r.state == .sending { r.state = .waiting }   // the app quit mid-send: the device dedupes by id
      recs[r.id] = r
    }
  }

  public static func defaultDir() -> URL { HelperToken.supportDir().appendingPathComponent("mac-outbox", isDirectory: true) }

  public func audioURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).wav") }
  func recordURL(_ id: String) -> URL { dir.appendingPathComponent("\(id).json") }

  /** Move a finished take into the outbox as `waiting`. */
  @discardableResult
  public func add(id: String, name: String, atBeats: Double?, seconds: Double, notice: String? = nil, wavFile: URL) throws -> OutboxRecord {
    let dst = audioURL(id)
    if wavFile.standardizedFileURL != dst.standardizedFileURL {
      try? FileManager.default.removeItem(at: dst)
      try FileManager.default.moveItem(at: wavFile, to: dst)
    }
    let t = now()
    let r = OutboxRecord(id: id, name: name, state: .waiting, createdAt: t, updatedAt: t, atBeats: atBeats, seconds: seconds,
                         attempts: 0, notice: notice, result: nil, error: nil)
    try save(r)
    return r
  }

  public func list() -> [OutboxRecord] { recs.values.sorted { $0.createdAt < $1.createdAt } }
  public func get(_ id: String) -> OutboxRecord? { recs[id] }

  public func isStale(_ r: OutboxRecord) -> Bool { now().timeIntervalSince(r.createdAt) > staleAfter }

  /** Send one take. `manual` (Retry / Send) also sends failed and stale takes. Returns the record after. */
  @discardableResult
  public func deliver(_ id: String, manual: Bool = false) async -> OutboxRecord? {
    guard var r = recs[id], !inFlight.contains(id) else { return recs[id] }
    let allowed: Set<DropState> = manual ? [.waiting, .failed] : [.waiting]
    guard allowed.contains(r.state), manual || !isStale(r) else { return r }
    inFlight.insert(id)
    defer { inFlight.remove(id) }
    r.state = .sending
    r.attempts += 1
    r.updatedAt = now()
    try? save(r)
    let out = await sender.send(r.head, wavFile: audioURL(id))
    r.updatedAt = now()
    switch out {
    case .placed(let res): r.state = .placed; r.result = res; r.error = nil
    case .landed(let res, let e): r.state = .placed; r.result = res; r.error = e
    case .offline(let e): r.state = .waiting; r.error = e
    case .error(let e, _): r.state = e.retryable ? .failed : .final; r.error = e
    }
    try? save(r)
    return r
  }

  /** Auto retry: every fresh waiting take, oldest first. */
  public func deliverDue() async -> [OutboxRecord] {
    var out: [OutboxRecord] = []
    for r in list() where r.state == .waiting && !isStale(r) {
      if let after = await deliver(r.id) { out.append(after) }
    }
    return out
  }

  public func discard(_ id: String) {
    recs[id] = nil
    try? FileManager.default.removeItem(at: audioURL(id))
    try? FileManager.default.removeItem(at: recordURL(id))
  }

  /** Placed and final takes go after `keep`; their audio is not needed for a retry. */
  public func sweep() {
    for r in recs.values where (r.state == .placed || r.state == .final) && now().timeIntervalSince(r.updatedAt) > keep { discard(r.id) }
  }

  private func save(_ r: OutboxRecord) throws {
    recs[r.id] = r
    let enc = JSONEncoder()
    enc.dateEncodingStrategy = .millisecondsSince1970
    enc.outputFormatting = [.sortedKeys]
    let url = recordURL(r.id)
    try enc.encode(r).write(to: url, options: [.atomic])
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }
}

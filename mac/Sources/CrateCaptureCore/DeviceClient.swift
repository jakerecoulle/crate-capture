// HTTP client for the device: contracts/drop-v2.md, "Native helper (2026-12-30)". Mirrors the extension's
// lib/drop-client.ts: POST /v2/drops (synchronous, 20 s timeout); after a timeout poll GET /v2/drops/{id};
// a 404 there means the device never got it, so POST once more (X-Drop-Id makes that safe).
// No Origin header (URLSession never adds one); the per-install token goes in X-Crate-Helper-Token.
import Foundation

public struct DropResult: Codable, Equatable, Sendable {
  public var id: String
  public var state: String
  public var track_number: Int?
  public var track_name: String?
  public var bar: Int?
  public var beat_time: Double?
  public var file_path: String?
  public var dur_s: Double?
  public var readback_mismatch: String?
}

public struct DropError: Codable, Equatable, Sendable, Error {
  public var code: String
  public var message: String
  public var fix: String?
  public init(code: String, message: String, fix: String? = nil) { self.code = code; self.message = message; self.fix = fix }

  /** Can Retry (the same X-Drop-Id) help? Same table as extension/lib/messages.ts, except FORBIDDEN:
   *  for the helper that is a stale token, which a device restart rewrites. */
  public var retryable: Bool {
    switch code {
    case "SILENT", "WARP_STUCK", "DUPLICATE", "TRACKS_CHANGED", "BAD_REQUEST", "TOO_LARGE", "TOO_LONG", "BAD_AUDIO", "AUDIO_MISSING": return false
    default: return true
    }
  }
}

public struct DropHead: Equatable, Sendable {
  public var id: String
  public var name: String
  /** song beats at Record when Live was playing (X-Drop-At); nil = "playhead" */
  public var atBeats: Double?
  public init(id: String, name: String, atBeats: Double? = nil) { self.id = id; self.name = name; self.atBeats = atBeats }
}

public enum SendOutcome: Equatable, Sendable {
  case placed(DropResult)
  /** in Live, with a note (WARP_STUCK, DUPLICATE) */
  case landed(DropResult?, DropError)
  /** connection refused (Live closed, device not loaded) or no token yet: try again later */
  case offline(DropError)
  case error(DropError, status: Int?)
}

public struct LiveStatus: Decodable, Equatable, Sendable {
  public struct Live: Decodable, Equatable, Sendable { public var playing: Bool?; public var song_beats: Double?; public var tempo: Double? }
  public var api: Int
  public var device_version: String?
  public var live: Live?
}

public protocol DropSender: Sendable {
  func send(_ head: DropHead, wavFile: URL) async -> SendOutcome
}

public final class DeviceClient: DropSender, @unchecked Sendable {
  public static let defaultBase = URL(string: "http://127.0.0.1:47823")!
  public let base: URL
  let token: @Sendable () throws -> String
  let session: URLSession
  let postTimeout: TimeInterval
  let pollInterval: TimeInterval
  let pollMax: TimeInterval

  public init(base: URL = DeviceClient.defaultBase, token: @escaping @Sendable () throws -> String = { try HelperToken.read() },
              postTimeout: TimeInterval = 20, pollInterval: TimeInterval = 1, pollMax: TimeInterval = 60) {
    self.base = base
    self.token = token
    self.postTimeout = postTimeout
    self.pollInterval = pollInterval
    self.pollMax = pollMax
    let cfg = URLSessionConfiguration.ephemeral
    cfg.connectionProxyDictionary = [:]          // never via a proxy: the device is on loopback
    cfg.httpCookieStorage = nil
    cfg.urlCache = nil
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    session = URLSession(configuration: cfg)
  }

  /** The headers of contracts/drop-v2.md for the helper. */
  public static func headers(_ d: DropHead, token: String) -> [String: String] {
    var h = [
      "Content-Type": "audio/wav",
      "X-Drop-Id": d.id,
      "X-Drop-Name": encodeURIComponent(d.name),
      "X-Drop-Source": "mac",
      HelperToken.header: token,
    ]
    if let at = d.atBeats, at.isFinite { h["X-Drop-At"] = String(max(0, at)) }
    return h
  }

  /** JavaScript's encodeURIComponent, so the device's decodeURIComponent gets the name back exactly. */
  public static func encodeURIComponent(_ s: String) -> String {
    var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
    allowed.insert(charactersIn: "-_.!~*'()")
    return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
  }

  public func status(timeout: TimeInterval = 1.5) async -> LiveStatus? {
    var r = URLRequest(url: base.appendingPathComponent("v2/status"), timeoutInterval: timeout)
    if let t = try? token() { r.setValue(t, forHTTPHeaderField: HelperToken.header) }
    guard let (data, resp) = try? await session.data(for: r), (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
    return try? JSONDecoder().decode(LiveStatus.self, from: data)
  }

  public func send(_ d: DropHead, wavFile: URL) async -> SendOutcome {
    let tok: String
    do { tok = try token() } catch {
      return .offline(DropError(code: "NO_TOKEN", message: "Crate Capture in Live hasn't started on this Mac yet.",
                                fix: "Open Live with the Crate Capture device (2.4 or newer) on a track, then Retry."))
    }
    guard FileManager.default.fileExists(atPath: wavFile.path) else {
      return .error(DropError(code: "AUDIO_MISSING", message: "The audio is no longer in the outbox."), status: nil)
    }
    for _ in 0..<2 {
      var req = URLRequest(url: base.appendingPathComponent("v2/drops"), timeoutInterval: postTimeout)
      req.httpMethod = "POST"
      for (k, v) in Self.headers(d, token: tok) { req.setValue(v, forHTTPHeaderField: k) }
      do {
        let (data, resp) = try await session.upload(for: req, fromFile: wavFile)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        switch Self.interpret(code, data) {
        case .final(let o): return o
        case .unknown: return .error(DropError(code: "NOT_FOUND", message: "Live lost track of this take.", fix: "Send the drop again."), status: 404)
        case .pending: break   // a 202 to the POST itself: poll like after a timeout
        }
      } catch {
        if !Self.isTimeout(error) { return .offline(DropError(code: "OFFLINE", message: error.localizedDescription)) }
      }
      // Poll GET until final, or 404 (the device never got it: POST once more).
      let t0 = Date()
      var lostIt = false
      while Date().timeIntervalSince(t0) <= pollMax {
        try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1e9))
        var g = URLRequest(url: base.appendingPathComponent("v2/drops/\(d.id)"), timeoutInterval: 3)
        g.setValue(tok, forHTTPHeaderField: HelperToken.header)
        do {
          let (data, resp) = try await session.data(for: g)
          switch Self.interpret((resp as? HTTPURLResponse)?.statusCode ?? 0, data) {
          case .final(let o): return o
          case .unknown: lostIt = true
          case .pending: continue
          }
          if lostIt { break }
        } catch {
          if Self.isTimeout(error) { continue }
          return .offline(DropError(code: "OFFLINE", message: error.localizedDescription))
        }
      }
      if !lostIt { return .error(DropError(code: "TIMEOUT", message: "No answer from Live in \(Int(postTimeout + pollMax)) s."), status: nil) }
    }
    return .error(DropError(code: "TIMEOUT", message: "The device lost the drop twice."), status: nil)
  }

  enum Step { case final(SendOutcome), pending, unknown }

  static func interpret(_ status: Int, _ data: Data) -> Step {
    let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    let result = try? JSONDecoder().decode(DropResult.self, from: data)
    if status == 200 {
      if obj?["state"] as? String == "duplicate" {
        return .final(.landed(result, DropError(code: "DUPLICATE", message: "Already in Live on track \(result?.track_number.map(String.init) ?? "?").")))
      }
      if obj?["code"] as? String == "WARP_STUCK" {
        return .final(.landed(result, DropError(code: "WARP_STUCK", message: obj?["message"] as? String ?? "Placed, but Live warped it.")))
      }
      if let r = result { return .final(.placed(r)) }
      return .final(.error(DropError(code: "BAD_RESPONSE", message: "The device sent an answer we can't read."), status: status))
    }
    if status == 202 { return .pending }
    if status == 404 { return .unknown }
    let err = DropError(code: obj?["code"] as? String ?? "HTTP_\(status)", message: obj?["message"] as? String ?? "HTTP \(status)",
                        fix: obj?["fix"] as? String)
    if err.code == "WARP_STUCK" { return .final(.landed(obj?["track_number"] != nil ? result : nil, err)) }
    return .final(.error(err, status: status))
  }

  static func isTimeout(_ e: Error) -> Bool { (e as? URLError)?.code == .timedOut }
}

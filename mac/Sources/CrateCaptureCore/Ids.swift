// RFC 9562 UUIDv7 (the X-Drop-Id), same layout as extension/lib/uuidv7.ts; and the device's helper token.
import Foundation
import Security

public enum UUIDv7 {
  public static func make(now: Date = Date(), random: (Int) -> [UInt8] = secureRandom) -> String {
    var b = random(16)
    let ms = UInt64(max(0, (now.timeIntervalSince1970 * 1000).rounded(.down)))
    for i in 0..<6 { b[i] = UInt8((ms >> (8 * UInt64(5 - i))) & 0xff) }
    b[6] = (b[6] & 0x0f) | 0x70
    b[8] = (b[8] & 0x3f) | 0x80
    let h = b.map { String(format: "%02x", $0) }.joined()
    let s = Array(h)
    return "\(String(s[0..<8]))-\(String(s[8..<12]))-\(String(s[12..<16]))-\(String(s[16..<20]))-\(String(s[20...]))"
  }

  public static func secureRandom(_ n: Int) -> [UInt8] {
    var b = [UInt8](repeating: 0, count: n)
    let ok = SecRandomCopyBytes(kSecRandomDefault, n, &b)
    precondition(ok == errSecSuccess, "SecRandomCopyBytes failed")
    return b
  }

  public static func isValid(_ s: String) -> Bool {
    s.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", options: .regularExpression) != nil
  }
}

/** The device writes <support dir>/helper-token (0600) when it starts; we send it as X-Crate-Helper-Token. */
public enum HelperToken {
  public static let header = "X-Crate-Helper-Token"

  public enum Failure: Error, Equatable {
    /** the device (this release or newer) has not run on this Mac yet */
    case missing
    case unreadable(String)
    case malformed
    /** not this user's file: never sent */
    case wrongOwner
  }

  public static func supportDir(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
    home.appendingPathComponent("Library/Application Support/CrateCapture", isDirectory: true)
  }

  public static func defaultURL() -> URL { supportDir().appendingPathComponent("helper-token") }

  public static func read(at url: URL = defaultURL()) throws -> String {
    let attrs: [FileAttributeKey: Any]
    do { attrs = try FileManager.default.attributesOfItem(atPath: url.path) } catch {
      if (error as NSError).code == NSFileReadNoSuchFileError { throw Failure.missing }
      throw Failure.unreadable(error.localizedDescription)
    }
    if let owner = attrs[.ownerAccountID] as? NSNumber, owner.uint32Value != getuid() { throw Failure.wrongOwner }
    guard let data = FileManager.default.contents(atPath: url.path), let s = String(data: data, encoding: .utf8) else {
      throw Failure.unreadable("can't read \(url.lastPathComponent)")
    }
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    guard t.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { throw Failure.malformed }
    return t
  }
}

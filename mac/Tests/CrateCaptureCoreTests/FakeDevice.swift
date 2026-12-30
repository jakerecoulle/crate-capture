// A tiny HTTP/1.1 server on 127.0.0.1 for the client tests: test ports only (47893–47911), never 47823.
import Foundation
import Network

struct FakeRequest: Sendable {
  var method: String
  var path: String
  var headers: [String: String]   // lowercased names
  var body: Data
}

struct FakeResponse: Sendable {
  var status: Int
  var json: String
  var delay: TimeInterval = 0
}

final class FakeHTTPServer: @unchecked Sendable {
  let port: UInt16
  private let listener: NWListener
  private let queue = DispatchQueue(label: "fake-device")
  private let lock = NSLock()
  private var _requests: [FakeRequest] = []
  var handler: @Sendable (FakeRequest) -> FakeResponse

  var requests: [FakeRequest] { lock.withLock { _requests } }

  init(port: UInt16, handler: @escaping @Sendable (FakeRequest) -> FakeResponse) throws {
    precondition(port >= 47893 && port <= 47911, "tests use ports 47893-47911 only")
    self.port = port
    self.handler = handler
    let params = NWParameters.tcp
    params.allowLocalEndpointReuse = true
    params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
    listener = try NWListener(using: params)
    let ready = DispatchSemaphore(value: 0)
    listener.stateUpdateHandler = { s in if case .ready = s { ready.signal() }; if case .failed = s { ready.signal() } }
    listener.newConnectionHandler = { [weak self] c in self?.serve(c) }
    listener.start(queue: queue)
    _ = ready.wait(timeout: .now() + 5)
  }

  func stop() { listener.cancel() }

  private func serve(_ c: NWConnection) {
    c.start(queue: queue)
    var buf = Data()
    func readMore() {
      c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, err in
        guard let self else { return }
        if let data { buf.append(data) }
        if let req = Self.parse(buf) {
          self.lock.withLock { self._requests.append(req) }
          let r = self.handler(req)
          let body = Data(r.json.utf8)
          var head = "HTTP/1.1 \(r.status) X\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
          if r.status == 204 { head = "HTTP/1.1 204 X\r\nConnection: close\r\n\r\n" }
          self.queue.asyncAfter(deadline: .now() + r.delay) {
            c.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in c.cancel() })
          }
          return
        }
        if done || err != nil { c.cancel(); return }
        readMore()
      }
    }
    readMore()
  }

  static func parse(_ buf: Data) -> FakeRequest? {
    guard let end = buf.range(of: Data("\r\n\r\n".utf8)) else { return nil }
    let head = String(decoding: buf[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
    let first = head[0].split(separator: " ")
    guard first.count >= 2 else { return nil }
    var h: [String: String] = [:]
    for l in head.dropFirst() { if let i = l.firstIndex(of: ":") { h[l[..<i].lowercased()] = l[l.index(after: i)...].trimmingCharacters(in: .whitespaces) } }
    let len = Int(h["content-length"] ?? "0") ?? 0
    let bodyStart = end.upperBound
    guard buf.count - bodyStart >= len else { return nil }
    return FakeRequest(method: String(first[0]), path: String(first[1]), headers: h, body: buf.subdata(in: bodyStart..<bodyStart + len))
  }
}

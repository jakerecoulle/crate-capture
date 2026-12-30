// --surface mode (#181): the engine as a child of the Live control surface, talking JSON lines over a socket.
// Here the test plays the Python surface. Ports 47901 (socket) and 47902 (HTTP).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSurfaceArgs, lineReader } from "../../src/node/surface.mjs";

const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "surface_main.mjs");

test("parseSurfaceArgs: --surface is required; test flags parsed", () => {
  assert.throws(() => parseSurfaceArgs([]), /--surface/);
  assert.throws(() => parseSurfaceArgs(["--surface", "x"]), /--surface/);
  const o = parseSurfaceArgs(["--surface", "47901", "--port", "47902", "--root", "/r", "--config-dir", "/c", "--log-file", "/l", "--no-relay"]);
  assert.deepEqual(o, { surfacePort: 47901, port: 47902, root: "/r", relay: false, logFile: "/l", configDir: "/c" });
});

test("lineReader: split chunks, skip blank and bad lines", () => {
  const got = [], bad = [];
  const feed = lineReader((m) => got.push(m), (b) => bad.push(b));
  feed(Buffer.from('{"t":"a"}\n\n{"t":'));
  feed(Buffer.from('"b"}\nnot json\n'));
  assert.deepEqual(got, [{ t: "a" }, { t: "b" }]);
  assert.deepEqual(bad, ["not json"]);
});

test("engine: hello with the env token, status poll over the socket, /v2/status, exits when the socket closes", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crate-surface-"));
  const server = net.createServer();
  await new Promise((r) => server.listen(47901, "127.0.0.1", r));
  const child = spawn(process.execPath, [ENTRY, "--surface", "47901", "--port", "47902", "--root", path.join(tmp, "root"),
    "--config-dir", path.join(tmp, "cfg"), "--log-file", path.join(tmp, "s.log"), "--no-relay"],
  { env: { ...process.env, CRATE_SURFACE_TOKEN: "tok123" }, stdio: "ignore" });
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  try {
    const sock = await new Promise((r) => server.once("connection", r));
    const msgs = [];
    let wake = () => {};
    sock.on("data", lineReader((m) => { msgs.push(m); wake(); }));
    const waitFor = async (pred, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const m = msgs.find(pred);
        if (m) return m;
        await new Promise((r) => { wake = r; setTimeout(r, 50); });
      }
      throw new Error(`timed out; got ${JSON.stringify(msgs)}`);
    };
    const hello = await waitFor((m) => m.t === "hello");
    assert.equal(hello.token, "tok123");
    await waitFor((m) => m.t === "listening" && m.port === 47902);
    const ex = await waitFor((m) => m.t === "exec" && m.req.mode === "status");
    assert.ok(ex.req.expires_at > Date.now() - 5000);
    sock.write(JSON.stringify({ t: "result", res: { id: ex.req.id, status: "ok", song: { tempo: 123, sig: [4, 4], playing: false, song_beats: 8 } } }) + "\n");
    await new Promise((r) => setTimeout(r, 100));
    const st = await (await fetch("http://127.0.0.1:47902/v2/status")).json();
    assert.equal(st.live.tempo, 123);
    assert.equal(st.live.playhead_bar, 3);
    sock.destroy();
    assert.equal(await exited, 0);
  } finally {
    child.kill();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

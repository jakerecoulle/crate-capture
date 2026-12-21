// F14 assurance C1: observer takeover latency, end to end with real timings.
// The REAL service (python -m crate_capture.cli serve, stub pipeline) on a temp HOME and port 47894
// (never the user's 47823), two F8/F14 brains with PRODUCTION poll settings (25 s polls, 5 s observer
// check) over the mock LOM (FakeLive running the real lom.js). No Live, no sound, no Ableton folders.
//   1. clean stop(): holder releases -> the observer is inserter in < 1 s (was 46 s)
//   2. crash: the holder's Node is SIGKILLed (no release) -> the observer is inserter within TTL + 2 s (was 60 s)
// Needs the service's virtualenv (service/.venv, `uv sync` in service/) or CRATE_SERVICE_PYTHON; skipped
// without it (the device CI job has no Python; the service suite covers the server side in CI).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FakeLive } from "../lom/fake_lom.mjs";
import { fakeLomBridge } from "../node/harness.mjs";
import { createBrain } from "../../src/node/main.mjs";
import { createClient } from "../../src/node/client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVICE_DIR = path.resolve(here, "../../../service");
const PY = process.env.CRATE_SERVICE_PYTHON ?? path.join(SERVICE_DIR, ".venv", "bin", "python");
const PORT = 47894;                 // the test port; 47823 is the user's live service and is never touched
const BASE = `http://127.0.0.1:${PORT}/v1`;
const skip = fs.existsSync(PY) ? false : `no service virtualenv at ${PY} (run uv sync in service/)`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startService(config = "") {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "f14-takeover-")));
  const state = path.join(home, "Library", "Application Support", "crate-capture");
  fs.mkdirSync(state, { recursive: true });
  if (config) fs.writeFileSync(path.join(state, "config.toml"), config);
  const env = { ...process.env, HOME: home, CRATE_CAPTURE_PORT: String(PORT) };
  delete env.CRATE_CAPTURE_HOME; delete env.CRATE_CAPTURE_LIBRARY; delete env.CRATE_CAPTURE_LOG_DIR; delete env.CRATE_FAULT;
  const err = fs.openSync(path.join(home, "stderr.log"), "a");
  const proc = spawn(PY, ["-m", "crate_capture.cli", "serve"], { cwd: SERVICE_DIR, env, stdio: ["ignore", "ignore", err] });
  const deadline = Date.now() + 30000;
  for (;;) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up yet */ }
    if (proc.exitCode !== null || Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error("service did not start: " + fs.readFileSync(path.join(home, "stderr.log"), "utf8").slice(-2000));
    }
    await sleep(50);
  }
  return {
    home,
    async status() { return (await fetch(`${BASE}/status`)).json(); },
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(10000)]);
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

// production timings: DEFAULTS (25 s poll, 5 s observer check), only the backoff is shortened
function brain(instance, logs) {
  return createBrain({ client: createClient({ baseUrl: BASE }), lom: fakeLomBridge(new FakeLive({ files: {} })), instance,
    config: { backoffMs: [100, 200, 500, 1000] }, log: (l, m) => logs.push([Date.now(), l, m]) });
}
async function until(fn, ms, what) {
  const deadline = Date.now() + ms;
  while (!(await fn())) { if (Date.now() > deadline) throw new Error(`timed out: ${what}`); await sleep(5); }
  return Date.now();
}
const isInserter = (b) => b.state().mode === "inserter" && b.state().status === "ok";

test("C1 clean stop(): the parked observer takes over in < 1 s (production 25 s polls)", { skip, timeout: 60000 }, async () => {
  const svc = await startService();
  const logs = [];
  const a = brain(crypto.randomUUID(), logs), b = brain(crypto.randomUUID(), logs);
  try {
    a.start();
    await until(() => isInserter(a), 10000, "A inserter");
    b.start();
    await until(() => b.state().status === "observer", 10000, "B observer");
    await sleep(1500);                                  // B's 25 s observer poll is parked now
    assert.equal(b.state().status, "observer");
    assert.equal(b.state().leaseTtlS, 30, "C2: ttl_s from the poll response");
    const t0 = Date.now();
    await a.stop();
    const t1 = await until(async () => isInserter(b) && (await svc.status()).inserter?.instance === b.instance, 10000, "B inserter");
    const took = t1 - t0;
    console.log(`# takeover after stop(): ${took} ms`);
    assert.ok(took < 1000, `took ${took} ms`);
  } catch (e) { console.log(JSON.stringify(logs)); throw e; } finally { await a.stop(); await b.stop(); await svc.stop(); }
});

// the holder runs in its own Node process so it can be killed like a crashed Node for Max
const HOLDER = `
import { FakeLive } from ${JSON.stringify(path.join(here, "../lom/fake_lom.mjs"))};
import { fakeLomBridge } from ${JSON.stringify(path.join(here, "../node/harness.mjs"))};
import { createBrain } from ${JSON.stringify(path.join(here, "../../src/node/main.mjs"))};
import { createClient } from ${JSON.stringify(path.join(here, "../../src/node/client.mjs"))};
const b = createBrain({ client: createClient({ baseUrl: process.argv[1] }), lom: fakeLomBridge(new FakeLive({ files: {} })),
  instance: process.argv[2], log: () => {} });
b.registerUi({ onStatus: (s) => { if (s.status === "ok") console.log("HOLDING"); } });
b.start();
`;

test("C1 crash (SIGKILL, no release): the observer takes over within TTL + 2 s", { skip, timeout: 180000 }, async () => {
  // shortened TTL so the test runs in seconds; F14_TAKEOVER_TTL_S=30 runs it at the production TTL (bench)
  const ttl = Number(process.env.F14_TAKEOVER_TTL_S ?? 6);
  const svc = await startService(ttl === 30 ? "" : `lease_timeout_s = ${ttl}\nlease_renew_s = ${ttl / 3}\n`);
  const logs = [];
  const holderId = crypto.randomUUID();
  const child = spawn(process.execPath, ["--input-type=module", "-e", HOLDER, BASE, holderId], { stdio: ["ignore", "pipe", "inherit"] });
  const b = brain(crypto.randomUUID(), logs);
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => { if (String(d).includes("HOLDING")) resolve(); });
      child.once("exit", (c) => reject(new Error(`holder exited ${c}`)));
    });
    b.start();
    await until(() => b.state().status === "observer", 10000, "B observer");
    await sleep(ttl * 500);                             // mid renew cycle, B's observer poll parked
    assert.equal((await svc.status()).inserter?.instance, holderId);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const t0 = Date.now();
    const t1 = await until(async () => isInserter(b) && (await svc.status()).inserter?.instance === b.instance, 30000, "B inserter");
    const took = (t1 - t0) / 1000;
    console.log(`# takeover after SIGKILL: ${took.toFixed(2)} s (ttl ${ttl} s)`);
    assert.ok(took < ttl + 2, `took ${took} s`);
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); await b.stop(); await svc.stop(); }
});

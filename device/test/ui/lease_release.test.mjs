// F6b hook in the F8 brain (added with F14): stop() releases the inserter lease once, after the poll is
// aborted; a release failure is logged, never thrown. Mock client, no HTTP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBrain } from "../../src/node/main.mjs";
import { createClient } from "../../src/node/client.mjs";

function mockClient({ lease = "inserter", releaseFails = false } = {}) {
  const calls = [];
  let aborted = false;
  return {
    calls,
    poll: ({ signal }) => new Promise((resolve, reject) => {
      calls.push("poll");
      const t = setTimeout(() => resolve({ events: [], lease, cursor: 0 }), 5);
      signal?.addEventListener("abort", () => { clearTimeout(t); aborted = true; reject(new Error("aborted")); }, { once: true });
    }),
    health: async () => ({ ok: true, version: "x", calibrating: true }),
    status: async () => ({ inserter: null }),
    ack: async () => ({}),
    releaseLease: async (instance) => {
      calls.push(["release", instance, { pollAborted: aborted }]);
      if (releaseFails) throw new Error("ECONNREFUSED");
      return { released: true, instance };
    },
  };
}
const lom = { exec: async () => ({}), hung: () => false, takeLateResults: () => [] };
const INSTANCE = "11111111-2222-4333-8444-555555555555";

test("F6b stop() releases the lease exactly once, after the poll loop ended", async () => {
  const client = mockClient();
  const logs = [];
  const brain = createBrain({ client, lom, instance: INSTANCE, config: { pollTimeoutS: 1 }, log: (l, m) => logs.push([l, m]) });
  brain.start();
  await new Promise((r) => setTimeout(r, 40));
  await brain.stop();
  const rel = client.calls.filter((c) => Array.isArray(c) && c[0] === "release");
  assert.equal(rel.length, 1);
  assert.equal(rel[0][1], INSTANCE);
  assert.equal(client.calls.at(-1)[0], "release", "nothing polls after the release");
  assert.equal(rel[0][2].pollAborted, true, "released after the parked poll was aborted");
  assert.equal(brain.state().status, "stopped");
  assert.ok(logs.some(([, m]) => /lease released/.test(m)));
});

test("F6b a release failure is logged, never thrown", async () => {
  const client = mockClient({ releaseFails: true });
  const logs = [];
  const brain = createBrain({ client, lom, instance: INSTANCE, config: { pollTimeoutS: 1 }, log: (l, m) => logs.push([l, m]) });
  brain.start();
  await new Promise((r) => setTimeout(r, 20));
  await assert.doesNotReject(brain.stop());
  assert.ok(logs.some(([l, m]) => l === "WARN" && /lease release failed .*ECONNREFUSED/.test(m)));
  assert.doesNotThrow(() => brain.releaseLeaseNow());
});

test("F6b an observer does not release a lease it does not hold", async () => {
  const client = mockClient({ lease: "observer" });
  const brain = createBrain({ client, lom, instance: INSTANCE, config: { pollTimeoutS: 1, observerCheckMs: 100000 }, log: () => {} });
  brain.start();
  await new Promise((r) => setTimeout(r, 40));
  await brain.stop();
  assert.equal(client.calls.filter((c) => Array.isArray(c) && c[0] === "release").length, 0);
});

test("F6b client.releaseLease posts {instance} to /lease/release", async () => {
  const seen = [];
  const fetch = async (url, init) => { seen.push([String(url), init.method, JSON.parse(init.body)]); return new Response(JSON.stringify({ released: true }), { status: 200 }); };
  const c = createClient({ baseUrl: "http://127.0.0.1:1/v1", fetch });
  await c.releaseLease(INSTANCE);
  assert.deepEqual(seen, [["http://127.0.0.1:1/v1/lease/release", "POST", { instance: INSTANCE }]]);
});

// ------------------------------------------------------------------ review S2: the TTL comes from the service
const HOLDER = "99999999-2222-4333-8444-555555555555";
function observerClient({ pollTtl, statusTtl, silentS }) {
  const c = mockClient({ lease: "observer" });
  const poll = c.poll;
  c.poll = (o) => poll(o).then((r) => (pollTtl ? { ...r, ttl_s: pollTtl } : r));
  c.status = async () => { c.calls.push("status"); return { inserter: { instance: HOLDER, last_seen_s: silentS, ...(statusTtl ? { ttl_s: statusTtl } : {}) } }; };
  return c;
}
async function takesOver(client) {
  const logs = [];
  const brain = createBrain({ client, lom, instance: INSTANCE, config: { pollTimeoutS: 1, observerCheckMs: 30 }, log: (l, m) => logs.push([l, m]) });
  brain.start();
  await new Promise((r) => setTimeout(r, 200));
  const ttl = brain.state().leaseTtlS;
  await brain.stop();
  return { took: logs.some(([, m]) => /taking the inserter lease/.test(m)), ttl };
}

test("S2 no hard-coded 20 s: a holder silent 45 s is kept with the 60 s fallback", async () => {
  const r = await takesOver(observerClient({ silentS: 45 }));
  assert.equal(r.took, false);
  assert.equal(r.ttl, null);
});

test("S2 the poll's ttl_s (30 s) is used: a holder silent 45 s is taken over", async () => {
  const r = await takesOver(observerClient({ pollTtl: 30, silentS: 45 }));
  assert.equal(r.ttl, 30);
  assert.equal(r.took, true);
});

test("S2 /status inserter.ttl_s wins over the poll's", async () => {
  const r = await takesOver(observerClient({ pollTtl: 30, statusTtl: 50, silentS: 45 }));
  assert.equal(r.took, false);
});

// ------------------------------------------------------------------ F14 C1: lease_free on an observer poll
function freeingClient({ hungLom = false } = {}) {
  const c = mockClient({ lease: "observer" });
  c.roles = [];
  c.free = false;
  c.poll = ({ role, timeout, signal }) => new Promise((resolve, reject) => {
    c.roles.push([role, timeout]);
    const lease = role === "inserter" && c.free ? "inserter" : "observer";
    const t = setTimeout(() => resolve({ events: [], lease, cursor: 0, ttl_s: 30, lease_free: c.free && lease === "observer" }), 5);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });
  c.status = async () => { c.calls.push("status"); return { inserter: { instance: HOLDER, last_seen_s: 1, ttl_s: 30 } }; };
  return c;
}

test("C1 an observer poll answering lease_free:true makes the brain inserter at once (no /status wait)", { timeout: 10000 }, async () => {
  const c = freeingClient();
  const logs = [];
  const brain = createBrain({ client: c, lom, instance: INSTANCE, config: { pollTimeoutS: 1, observerCheckMs: 100000 }, log: (l, m) => logs.push([l, m]) });
  brain.start();
  try {
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(brain.state().status, "observer");
    const n = c.roles.length;
    c.free = true;                                     // the holder released: the next observer poll says so
    const t0 = Date.now();
    while (brain.state().status !== "ok" && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
    assert.equal(brain.state().status, "ok");
    assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} ms`);
    assert.ok(logs.some(([, m]) => /service reports it free/.test(m)));
    assert.equal(c.calls.filter((x) => x === "status").length, 0, "no /status round trip needed");
    const firstIns = c.roles.slice(n).find(([r]) => r === "inserter");
    assert.deepEqual(firstIns, ["inserter", 0], "the first inserter poll after the takeover is quick");
  } finally { await brain.stop(); }
});

test("C1 lease_free is ignored while the executor is hung (it cannot insert)", { timeout: 10000 }, async () => {
  const c = freeingClient();
  c.free = true;
  const hungLom = { ...lom, hung: () => true };
  const brain = createBrain({ client: c, lom: hungLom, instance: INSTANCE, config: { pollTimeoutS: 1, observerCheckMs: 100000 }, log: () => {} });
  brain.start();
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(brain.state().status, "error");
    assert.ok(c.roles.every(([r]) => r === "observer"), JSON.stringify(c.roles));
  } finally { await brain.stop(); }
});

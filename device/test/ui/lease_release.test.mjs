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

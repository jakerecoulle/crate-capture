// Production-default timing probes (real clock, no scaled config). Usage: node prod_timing.mjs lease|ackreject
import { Svc } from "./svc.mjs";
import { device, add, sleep, waitFor } from "./rig.mjs";
import { FakeLive } from "../../../../device/test/lom/fake_lom.mjs";
const PROD = { pollTimeoutS: 25, opTimeoutMs: 15000, backoffMs: [1000, 2000, 5000, 10000], rejectBackoffMs: [1000, 60000], observerCheckMs: 30000, holderSilenceS: 60, ackTimeoutMs: 10000 };
const which = process.argv[2];
if (which === "lease") {
  const svc = await new Svc({ silenceMs: 60000 }).listen(); const fake = new FakeLive({ files: {} });
  const A = device(svc, { name: "A", fake, config: PROD }); A.start();
  const e0 = add(svc, [A]); await waitFor(() => e0.ack); console.log("boot1 inserted");
  await A.stop();                                   // Node dies / device reload: no lease release
  const A2 = device(svc, { name: "A2", fake, config: PROD }); A2.start();   // new boot, new identity (B2)
  await sleep(500);
  const t0 = Date.now(); const e1 = add(svc, [A2], {});
  await waitFor(() => e1.ack, 200000, "insert after restart");
  console.log(JSON.stringify({ probe: "lease pause after Node restart", seconds_until_insert: (Date.now() - t0) / 1000, ack: e1.ack.status }));
  await A2.stop(); await svc.close();
}
if (which === "ackreject") {
  const svc = await new Svc({}).listen(); svc.rejectAcks = { status: 400 };
  const A = device(svc, { name: "A", config: PROD }); A.start(); const t0 = Date.now();
  add(svc, [A]); await sleep(100000);
  console.log(JSON.stringify({ probe: "ack 400 under prod defaults", ack_attempt_times_s: svc.acksFor(1).map((r) => +((r.t - t0) / 1000).toFixed(1)), ACK_REJECTED_raised: A.errs("ACK_REJECTED").length, lom_runs: A.sent.length }));
  await A.stop(); await svc.close();
}
process.exit(0);

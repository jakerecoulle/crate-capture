// config.json -> relay_url (#180): no relay_url means the Crate Capture relay; "off" turns the phone off.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_RELAY_URL, readConfig, relayUrlOf } from "../../src/node/device.mjs";

const dirWith = (content) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "crate-config-"));
  if (content !== undefined) fs.writeFileSync(path.join(d, "config.json"), typeof content === "string" ? content : JSON.stringify(content));
  return d;
};

test("default relay is the Crate Capture relay (https, no path)", () => {
  assert.equal(DEFAULT_RELAY_URL, "https://crate-drop.ncllc.workers.dev");
});

test("no config.json, an empty one, or no relay_url -> the default relay", () => {
  assert.equal(readConfig(dirWith()).relay_url, DEFAULT_RELAY_URL);
  assert.equal(readConfig(dirWith({})).relay_url, DEFAULT_RELAY_URL);
  assert.equal(readConfig(dirWith({ relay_url: "" })).relay_url, DEFAULT_RELAY_URL);
  assert.equal(readConfig(dirWith({ relay_url: null })).relay_url, DEFAULT_RELAY_URL);
  assert.equal(readConfig(dirWith("{ not json")).relay_url, DEFAULT_RELAY_URL, "a broken file does not disable the phone");
  assert.deepEqual(readConfig(dirWith()).allowed_origins, []);
});

test("relay_url in config.json overrides the default", () => {
  assert.equal(readConfig(dirWith({ relay_url: "https://r.example.dev" })).relay_url, "https://r.example.dev");
  assert.equal(readConfig(dirWith({ relay_url: "http://127.0.0.1:47905" })).relay_url, "http://127.0.0.1:47905");
});

test('relay_url "off" (any case) disables the phone; junk is refused, not replaced by the default', () => {
  for (const off of ["off", "OFF", " Off "]) assert.equal(readConfig(dirWith({ relay_url: off })).relay_url, null, off);
  for (const bad of ["ftp://x.dev", "x.dev", 42, true, ["https://x.dev"]]) assert.equal(relayUrlOf(bad), null, JSON.stringify(bad));
});

test("allowed_origins still read next to relay_url", () => {
  const ext = "chrome-extension://" + "a".repeat(32);
  assert.deepEqual(readConfig(dirWith({ allowed_origins: [ext, 3], relay_url: "off" })), { allowed_origins: [ext], relay_url: null, update_check: true });
});

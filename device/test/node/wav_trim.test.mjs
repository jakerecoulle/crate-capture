// wavio.mjs + trim.mjs (pragmatist §8): round trips, chunk quirks, trim edges, SILENT.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWav, readFrames, encodeWav, sliceWav, tone, WavError } from "../../src/node/wavio.mjs";
import { trimSilence } from "../../src/node/trim.mjs";

const sine = (n, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(i / 7));

test("wav round trip: 16/24-bit int and 32-bit float, mono and stereo", () => {
  for (const [bitDepth, float, tol] of [[16, false, 1 / 32767], [24, false, 1 / 8388607], [32, true, 1e-7]]) {
    for (const ch of [1, 2]) {
      const data = Array.from({ length: ch }, (_, c) => sine(1000, 0.3 + c * 0.1));
      const buf = encodeWav({ sampleRate: 48000, bitDepth, float }, data);
      const info = parseWav(buf);
      assert.equal(info.sampleRate, 48000); assert.equal(info.channels, ch); assert.equal(info.frames, 1000);
      const back = readFrames(buf, info);
      for (let c = 0; c < ch; c++) for (let i = 0; i < 1000; i++) assert.ok(Math.abs(back[c][i] - data[c][i]) <= tol * 1.01);
    }
  }
});

test("wav parse: extra chunks before data, odd-sized chunk padding, WAVE_FORMAT_EXTENSIBLE", () => {
  const base = encodeWav({ sampleRate: 44100, bitDepth: 24 }, [sine(100)]);
  const fmt = base.subarray(12, 36), data = base.subarray(36);
  const junk = Buffer.concat([Buffer.from("LIST"), Buffer.from([3, 0, 0, 0]), Buffer.from("abc"), Buffer.from([0])]);
  const ext = Buffer.alloc(8 + 40); ext.write("fmt ", 0); ext.writeUInt32LE(40, 4); fmt.copy(ext, 8, 8, 24);
  ext.writeUInt16LE(0xfffe, 8); ext.writeUInt16LE(22, 24); ext.writeUInt16LE(1, 32);   // SubFormat = PCM
  for (const f of [fmt, ext]) {
    const body = Buffer.concat([Buffer.from("WAVE"), junk, f, data]);
    const riff = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), body]); riff.writeUInt32LE(body.length, 4);
    const info = parseWav(riff);
    assert.equal(info.frames, 100); assert.equal(info.bitDepth, 24); assert.equal(info.format, "pcm");
  }
  assert.throws(() => parseWav(Buffer.from("not a wav at all")), WavError);
});

test("sliceWav copies the frames byte for byte", () => {
  const buf = encodeWav({ sampleRate: 8000, bitDepth: 24 }, [sine(500), sine(500, 0.2)]);
  const info = parseWav(buf), s = sliceWav(buf, info, 100, 300), si = parseWav(s);
  assert.equal(si.frames, 200);
  assert.deepEqual(s.subarray(si.dataOffset), buf.subarray(info.dataOffset + 100 * 6, info.dataOffset + 300 * 6));
});

test("trim: silence on both sides -> cut to 50 ms pad, lossless", () => {
  const buf = tone({ seconds: 1, sampleRate: 48000, dbfs: -20, padSilenceS: 2, channels: 2 });
  const t = trimSilence(buf);
  assert.equal(t.silent, false);
  assert.ok(Math.abs(t.head_ms - 1950) <= 1 && Math.abs(t.tail_ms - 1950) <= 1, `${t.head_ms} ${t.tail_ms}`);
  assert.ok(Math.abs(t.dur_s - 1.1) < 0.002);
  assert.equal(parseWav(t.wav).bitDepth, 24);
});

test("trim: silence on one side only; no silence returns the same buffer", () => {
  const sr = 44100, lead = new Float32Array(sr), body = sine(sr, 0.1);
  const buf = encodeWav({ sampleRate: sr, bitDepth: 16 }, [Float32Array.from([...lead, ...body])]);
  const t = trimSilence(buf);
  assert.ok(Math.abs(t.head_ms - 950) <= 1); assert.equal(t.tail_ms, 0);
  const plain = encodeWav({ sampleRate: sr, bitDepth: 24 }, [sine(sr)]);
  assert.equal(trimSilence(plain).wav, plain);
});

test("trim: -60 dBFS threshold: -55 dBFS stays, -65 dBFS is silence", () => {
  assert.equal(trimSilence(tone({ seconds: 1, dbfs: -55 })).silent, false);
  assert.equal(trimSilence(tone({ seconds: 1, dbfs: -65 })).silent, true);
});

test("trim: all silent, or under 0.2 s kept -> SILENT", () => {
  const z = encodeWav({ sampleRate: 44100, bitDepth: 24 }, [new Float32Array(44100 * 3)]);
  const t = trimSilence(z);
  assert.equal(t.silent, true); assert.equal(t.wav, null);
  const click = new Float32Array(44100 * 2); click[44100] = 0.9;   // one sample: 0.1 s with pad
  assert.equal(trimSilence(encodeWav({ sampleRate: 44100, bitDepth: 24 }, [click])).silent, true);
});

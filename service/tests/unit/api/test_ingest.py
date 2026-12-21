"""POST /v1/captures: persist-before-ack, every error code, fault injection (test plan P01-P25)."""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path

import pytest

from crate_capture import contracts, library
from crate_capture.store.db import Store

from .helpers import IdlePipeline, config_for, make_client, meta_for, upload, uuid7, wait_state, wav


def _files(home: Path) -> list[Path]:
    lib = home / "Music" / "crate-capture" / "library"
    return sorted(p for p in lib.rglob("*") if p.is_file())


def _rows(client) -> int:
    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        return conn.execute("SELECT count(*) FROM captures").fetchone()[0]


def _err(r, status: int, code: str, retryable: bool | None = None) -> None:
    assert r.status_code == status, r.text
    body = r.json()
    contracts.validate("error", body)
    assert body["error"]["code"] == code, body
    if retryable is not None:
        assert body["error"]["retryable"] is retryable


# --- happy path ------------------------------------------------------------------------------------------


def test_p01_p02_valid_upload_is_stored_byte_identical(client, home):
    audio = wav(frames=96000)
    meta = meta_for(audio, frames=96000)
    r = upload(client, meta, audio)
    assert r.status_code == 202
    assert r.json() == {"capture_id": meta["capture_id"], "state": "received"}
    cdir = home / "Music/crate-capture/library/2026/12" / meta["capture_id"]
    assert hashlib.sha256((cdir / "buffer.wav").read_bytes()).hexdigest() == meta["audio"]["sha256"]
    assert json.loads((cdir / "meta.json").read_text()) == meta
    assert not list((home / "Music/crate-capture/library/.tmp").iterdir())


def test_p01_received_capture_has_no_level(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        audio = wav()
        meta = meta_for(audio, frames=48000)
        assert upload(c, meta, audio).status_code == 202
        body = c.get(f"/v1/captures/{meta['capture_id']}").json()
        contracts.validate("capture", body)
        assert body["state"] == "received" and "level" not in body and "result" not in body


def test_p12_capture_health_and_samplette_persisted_verbatim(client, home):
    audio = wav()
    s = {
        "page_url": "https://samplette.io/",
        "title": "T",
        "artist": "A",
        "year": 1972,
        "youtube_id": "x",
        "key": "D minor",
        "tempo": 85.0,
        "scraper_version": 1,
        "warnings": ["w"],
        "unknown_field": 1,
    }
    meta = meta_for(audio, frames=48000, samplette=s)
    meta["capture_health"].update(
        {
            "mark_latency_ms": 12.5,
            "dropped_quanta": 3,
            "playback_rate": 1.0,
            "clamped_start": True,
            "buffer_start_frame": 777,
        }
    )
    meta["future_field"] = {"x": 1}
    assert upload(client, meta, audio).status_code == 202
    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        stored = json.loads(conn.execute("SELECT meta FROM captures").fetchone()[0])
    assert stored == meta


@pytest.mark.parametrize(
    "rate,channels,bits,extensible",
    [(44100, 1, 24, False), (96000, 2, 24, False), (48000, 2, 24, True)],
)
def test_p01_rates_channels_extensible(client, rate, channels, bits, extensible):
    audio = wav(frames=rate, rate=rate, channels=channels, bits=bits, extensible=extensible)
    meta = meta_for(audio, frames=rate, rate=rate, channels=channels)
    assert upload(client, meta, audio).status_code == 202


def test_p03_duplicate_same_sha_is_200(client):
    audio = wav()
    meta = meta_for(audio, frames=48000)
    assert upload(client, meta, audio).status_code == 202
    wait_state(client, meta["capture_id"], "delivering")
    r = upload(client, meta, audio)
    assert r.status_code == 200
    assert r.json() == {"capture_id": meta["capture_id"], "state": "delivering", "duplicate": True}
    assert _rows(client) == 1
    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        assert conn.execute("SELECT count(*) FROM events").fetchone()[0] == 1


def test_p04_same_id_different_sha_is_409(client, home):
    audio = wav(seed=1)
    meta = meta_for(audio, frames=48000)
    assert upload(client, meta, audio).status_code == 202
    other = wav(seed=2)
    meta2 = meta_for(other, frames=48000, capture_id=meta["capture_id"])
    _err(upload(client, meta2, other), 409, "ID_CONFLICT", False)
    cdir = next((home / "Music/crate-capture/library").rglob(meta["capture_id"]))
    assert hashlib.sha256((cdir / "buffer.wav").read_bytes()).hexdigest() == meta["audio"]["sha256"]


# --- meta errors -----------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "mutate",
    [
        lambda m: m.pop("region"),
        lambda m: m.update(capture_id="0193f2a4-6b1c-4d3e-9f00-4a5b6c7d8e9f"),  # v4
        lambda m: m.update(schema="capture-meta/2"),
        lambda m: m.update(capture_id="../../etc/passwd"),
        lambda m: m["region"].update(in_frame=30000, out_frame=30000),  # P10 in == out
        lambda m: m["region"].update(in_frame=40000, out_frame=30000),
        lambda m: m["region"].update(out_frame=48001),  # beyond frames
        lambda m: m["timeline"][0].update(frame=-1),
        lambda m: m["capture_health"].update(buffer_filled_s=180.0),  # longer than the audio
    ],
)
def test_p09_p10_p24_invalid_meta(client, home, mutate):
    audio = wav()
    meta = meta_for(audio, frames=48000)
    mutate(meta)
    _err(upload(client, meta, audio), 400, "INVALID_META", False)
    assert _files(home) == [] and _rows(client) == 0


def test_p09_unknown_fields_are_accepted(client):
    audio = wav()
    meta = meta_for(audio, frames=48000, extra_top={"a": 1})
    meta["audio"]["extra"] = True
    assert upload(client, meta, audio).status_code == 202


def test_meta_format_other_than_s24_is_415(client):
    audio = wav(bits=16)
    meta = meta_for(audio, frames=48000)
    meta["audio"]["format"] = "pcm_s16le"
    _err(upload(client, meta, audio), 415, "UNSUPPORTED_AUDIO", False)


# --- audio errors ----------------------------------------------------------------------------------------


def _mismatch_cases():
    good = wav()
    yield "sha", good, lambda m: m["audio"].update(sha256="0" * 64)
    yield "rate", good, lambda m: m["audio"].update(sample_rate=44100)
    yield "channels", good, lambda m: m["audio"].update(channels=1, frames=96000)
    yield "frames", good, lambda m: m["audio"].update(frames=47999)
    yield "s16 with s24 meta", wav(bits=16), lambda m: None
    yield "f32 with s24 meta", wav(bits=32), lambda m: None
    truncated = good[:-600]
    yield "truncated", truncated, lambda m: None
    lying = bytearray(good)
    lying[40:44] = (len(good) * 2).to_bytes(4, "little")
    yield "data length lies", bytes(lying), lambda m: None


@pytest.mark.parametrize("name,audio,mutate", list(_mismatch_cases()), ids=[c[0] for c in _mismatch_cases()])
def test_p11_audio_mismatch_is_422_retryable(client, home, name, audio, mutate):
    meta = meta_for(audio, frames=48000)
    mutate(meta)
    _err(upload(client, meta, audio), 422, "AUDIO_MISMATCH", True)
    assert _files(home) == [] and _rows(client) == 0


@pytest.mark.parametrize(
    "audio",
    [
        b"ID3\x04" + b"\x00" * 2000,
        b"fLaC" + b"\x00" * 2000,
        b"RF64" + b"\x00" * 2000,
        wav(bits=8, tag=1),
        wav(tag=6, bits=24),
    ],  # 8-bit PCM, A-law tag
    ids=["mp3", "flac", "rf64", "pcm8", "alaw"],
)
def test_p13_non_wav_is_415(client, home, audio):
    meta = meta_for(audio, frames=48000)
    _err(upload(client, meta, audio), 415, "UNSUPPORTED_AUDIO", False)
    assert _files(home) == [] and _rows(client) == 0


# --- size, disk, readiness -------------------------------------------------------------------------------


def test_p14_content_length_over_cap_is_413_before_reading(home):
    cfg = config_for(home, max_audio_bytes=10_000)
    with make_client(home, cfg=cfg) as c:
        audio = wav(frames=48000)
        _err(upload(c, meta_for(audio, frames=48000), audio), 413, "TOO_LARGE", False)
        assert _files(home) == []


def test_p14_streamed_audio_over_cap_is_413(home):
    cfg = config_for(home, max_audio_bytes=100_000, max_meta_bytes=10_000_000)  # content-length passes
    with make_client(home, cfg=cfg) as c:
        audio = wav(frames=48000)
        _err(upload(c, meta_for(audio, frames=48000), audio), 413, "TOO_LARGE", False)
        assert _files(home) == []


def test_p15_disk_low_is_507(home, monkeypatch):
    cfg = config_for(home, disk_min_bytes=2_000_000_000)
    with make_client(home, cfg=cfg) as c:
        monkeypatch.setattr(library, "_free_bytes", lambda p: 1_999_999_999)
        audio = wav()
        _err(upload(c, meta_for(audio, frames=48000), audio), 507, "DISK_LOW", True)
        monkeypatch.setattr(library, "_free_bytes", lambda p: 2_000_000_000)
        assert upload(c, meta_for(audio, frames=48000), audio).status_code == 202


def test_p16_unwritable_library_is_503(client, home):
    tmp = home / "Music/crate-capture/library/.tmp"
    tmp.chmod(0o500)
    try:
        audio = wav()
        _err(upload(client, meta_for(audio, frames=48000), audio), 503, "NOT_READY", True)
    finally:
        tmp.chmod(0o700)


def test_c09_db_gone_is_503(client, home):
    ctx = client.app.state.ctx
    ctx.store.path.rename(ctx.store.path.with_suffix(".moved"))
    audio = wav()
    _err(upload(client, meta_for(audio, frames=48000), audio), 503, "NOT_READY", True)
    assert client.get("/v1/ready").status_code == 503


# --- multipart abuse -------------------------------------------------------------------------------------


def test_p17_multipart_abuse(client, home):
    audio = wav()
    meta = meta_for(audio, frames=48000)
    _err(upload(client, None, audio), 400, "INVALID_META")
    _err(upload(client, meta, None), 400, "BAD_REQUEST")
    _err(upload(client, b"{not json", audio), 400, "INVALID_META")
    _err(upload(client, b"[1,2]", audio), 400, "INVALID_META")
    _err(upload(client, b"x" * (1024 * 1024 + 10), audio), 400, "INVALID_META")
    _err(
        client.post("/v1/captures", content=audio, headers={"content-type": "audio/wav"}), 400, "BAD_REQUEST"
    )
    _err(client.post("/v1/captures", json=meta), 400, "BAD_REQUEST")
    # parts swapped: meta holds the WAV, audio holds the JSON
    r = client.post(
        "/v1/captures", files={"meta": (None, audio), "audio": ("a.wav", json.dumps(meta).encode())}
    )
    _err(r, 400, "INVALID_META")
    # duplicate part
    body = (
        b'--B\r\nContent-Disposition: form-data; name="meta"\r\n\r\n'
        + json.dumps(meta).encode()
        + b'\r\n--B\r\nContent-Disposition: form-data; name="meta"\r\n\r\n{}\r\n--B--\r\n'
    )
    _err(
        client.post(
            "/v1/captures", content=body, headers={"content-type": "multipart/form-data; boundary=B"}
        ),
        400,
        "BAD_REQUEST",
    )
    assert _files(home) == [] and _rows(client) == 0


# --- fault injection: persist-before-ack ----------------------------------------------------------------


@pytest.mark.parametrize("hook", ["_fsync", "_rename", "_fsync_dir"])
def test_p05_p06_os_failure_gives_5xx_no_row_no_file(client, home, monkeypatch, hook):
    def boom(*a):
        raise OSError(5, f"injected {hook}")

    monkeypatch.setattr(library, hook, boom)
    audio = wav()
    meta = meta_for(audio, frames=48000)
    _err(upload(client, meta, audio), 500, "INTERNAL", True)
    assert _rows(client) == 0
    assert _files(home) == []
    monkeypatch.undo()
    assert upload(client, meta, audio).status_code == 202  # the retry works
    errs = client.get("/v1/status").json()["last_errors"]
    assert any(e["code"] == "INGEST_FAILED" for e in errs)


def test_p07_db_commit_failure_removes_placed_files(client, home, monkeypatch):
    ctx = client.app.state.ctx

    def boom():
        raise OSError("injected commit failure")

    monkeypatch.setattr(ctx.store, "_commit", boom)
    audio = wav()
    meta = meta_for(audio, frames=48000)
    r = upload(client, meta, audio)
    monkeypatch.undo()
    _err(r, 500, "INTERNAL", True)
    assert _rows(client) == 0 and _files(home) == []
    assert upload(client, meta, audio).status_code == 202


def test_p08_durability_order(client, monkeypatch):
    calls: list[str] = []
    ctx = client.app.state.ctx
    real = {n: getattr(library, n) for n in ("_fsync", "_rename", "_fsync_dir")}
    for n, f in real.items():
        monkeypatch.setattr(library, n, lambda *a, n=n, f=f: (calls.append(n), f(*a))[1])
    real_commit = ctx.store._commit
    monkeypatch.setattr(ctx.store, "_commit", lambda: (calls.append("commit"), real_commit())[1])
    import crate_capture.api.captures as api

    real_check = api._check_audio
    monkeypatch.setattr(api, "_check_audio", lambda u, m: (calls.append("sha+header"), real_check(u, m))[1])
    audio = wav()
    meta = meta_for(audio, frames=48000)
    ctx.pipeline.stop()  # keep the stub's own writes out of the trace
    assert upload(client, meta, audio).status_code == 202
    # buffer: check -> fsync(file) -> rename -> fsync(<id>) -> fsync(MM, YYYY, library: the new folders'
    # entries, review S2); meta.json: fsync -> rename -> fsync(dir); then the commit
    assert calls[:8] == ["sha+header", "_fsync", "_rename"] + ["_fsync_dir"] * 4 + ["_fsync"]
    assert calls[-1] == "commit" and calls.count("commit") == 1


def test_p25_orphan_file_without_row_is_replaced_on_retry(client, home):
    """C03: a crash between rename and commit leaves buffer.wav with no row; the retry must succeed."""
    audio = wav()
    meta = meta_for(audio, frames=48000)
    cdir = home / "Music/crate-capture/library/2026/12" / meta["capture_id"]
    cdir.mkdir(parents=True)
    (cdir / "buffer.wav").write_bytes(b"partial junk")
    assert upload(client, meta, audio).status_code == 202
    assert (cdir / "buffer.wav").read_bytes() == audio


def test_p25_write_once_json(tmp_path):
    lib = library.Library(tmp_path)
    lib.write_json(tmp_path / "a.json", {"x": 1})
    with pytest.raises(FileExistsError):
        lib.write_json(tmp_path / "a.json", {"x": 2})
    assert json.loads((tmp_path / "a.json").read_text()) == {"x": 1}


# --- concurrency -----------------------------------------------------------------------------------------


def _parallel(n, fn):
    out = [None] * n
    ts = [threading.Thread(target=lambda i=i: out.__setitem__(i, fn(i))) for i in range(n)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    return out


def test_p18_same_id_same_bytes_concurrently(client, home):
    audio = wav()
    meta = meta_for(audio, frames=48000)
    codes = sorted(r.status_code for r in _parallel(5, lambda i: upload(client, meta, audio)))
    assert codes == [200, 200, 200, 200, 202]
    assert _rows(client) == 1
    assert len([p for p in _files(home) if p.name == "buffer.wav"]) == 1


def test_p19_same_id_different_bytes_concurrently(client, home):
    cid = uuid7()
    audios = [wav(seed=1), wav(seed=2)]
    metas = [meta_for(a, frames=48000, capture_id=cid) for a in audios]
    rs = _parallel(2, lambda i: upload(client, metas[i], audios[i]))
    assert sorted(r.status_code for r in rs) == [202, 409]
    winner = next(i for i, r in enumerate(rs) if r.status_code == 202)
    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        assert conn.execute("SELECT sha256 FROM captures").fetchone()[0] == metas[winner]["audio"]["sha256"]


def test_p20_different_captures_concurrently(client):
    audios = [wav(frames=480000, seed=i) for i in range(6)]
    metas = [meta_for(a, frames=480000) for a in audios]
    rs = _parallel(6, lambda i: upload(client, metas[i], audios[i]))
    assert [r.status_code for r in rs] == [202] * 6


def test_store_is_wal(client):
    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    assert isinstance(ctx.store, Store)

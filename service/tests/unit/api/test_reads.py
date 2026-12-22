"""Read endpoints, audio + Range, redeliver, dismiss (test plan G01-G10)."""

from __future__ import annotations

from pathlib import Path

import pytest

from crate_capture import contracts

from .helpers import Device, IdlePipeline, make_client, post_ok, wait_state


def _err(r, status, code):
    assert r.status_code == status, r.text
    contracts.validate("error", r.json())
    assert r.json()["error"]["code"] == code


def _deliver(client, status="inserted", **post):
    cid, audio, meta = post_ok(client, **post)
    wait_state(client, cid, "delivering")
    d = Device(client)
    ev = next(e for e in d.poll()["events"] if e["capture_id"] == cid)
    assert d.ack(ev["seq"], status).status_code == 200
    return cid, audio, meta, d, ev


def test_g01_unknown_and_malformed_ids_are_404(client):
    _err(client.get("/v1/captures/0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f"), 404, "NOT_FOUND")
    _err(client.get("/v1/captures/..%2F..%2Fetc"), 404, "NOT_FOUND")
    _err(client.get("/v1/nope"), 404, "NOT_FOUND")


def test_g02_list_filters_order_and_limits(client):
    ids = [post_ok(client, seed=i)[0] for i in range(3)]
    for cid in ids:
        wait_state(client, cid, "delivering")
    body = client.get("/v1/captures").json()
    assert [c["capture_id"] for c in body["captures"]] == ids  # oldest first
    for c in body["captures"]:
        contracts.validate("capture", c)
    assert len(client.get("/v1/captures", params={"limit": 2}).json()["captures"]) == 2
    assert len(client.get("/v1/captures", params={"limit": 1000}).json()["captures"]) == 3  # capped at 500
    assert len(client.get("/v1/captures", params={"needs_review": "true"}).json()["captures"]) == 3
    assert client.get("/v1/captures", params={"state": "inboxed"}).json()["captures"] == []
    for bad in ({"limit": 0}, {"limit": -1}, {"limit": "abc"}, {"state": "nope"}, {"needs_review": "maybe"}):
        _err(client.get("/v1/captures", params=bad), 400, "BAD_REQUEST")


def test_g03_audio_full_and_ranges(client, home):
    cid, audio, meta = post_ok(client)
    wait_state(client, cid, "delivering")
    r = client.get(f"/v1/captures/{cid}/audio/buffer")
    assert r.status_code == 200 and r.headers["content-type"] == "audio/wav" and r.content == audio
    r = client.get(f"/v1/captures/{cid}/audio/buffer", headers={"Range": "bytes=0-99"})
    assert r.status_code == 206 and r.content == audio[:100]
    assert r.headers["content-range"] == f"bytes 0-99/{len(audio)}"
    r = client.get(f"/v1/captures/{cid}/audio/buffer", headers={"Range": "bytes=100-"})
    assert r.status_code == 206 and r.content == audio[100:]
    r = client.get(f"/v1/captures/{cid}/audio/buffer", headers={"Range": "bytes=-10"})
    assert r.status_code == 206 and r.content == audio[-10:]
    r = client.get(f"/v1/captures/{cid}/audio/buffer", headers={"Range": f"bytes={len(audio) + 10}-"})
    assert r.status_code == 416
    clip = client.get(f"/v1/captures/{cid}/audio/clip")
    assert clip.status_code == 200 and clip.content[:4] == b"RIFF"


def test_g03_clip_before_result_is_404(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        cid, _, _ = post_ok(c)
        _err(c.get(f"/v1/captures/{cid}/audio/clip"), 404, "NOT_FOUND")


@pytest.mark.parametrize("kind", ["meta", "clip_aligned", "..%2Fmeta.json", "analysis-1"])
def test_g04_other_audio_kinds_are_404(client, kind):
    cid, _, _ = post_ok(client)
    r = client.get(f"/v1/captures/{cid}/audio/{kind}")
    assert r.status_code == 404


def test_g05_redeliver_received_is_409(home):
    with make_client(home, pipeline=IdlePipeline()) as c:
        cid, _, _ = post_ok(c)
        _err(c.post(f"/v1/captures/{cid}/redeliver", json={"force": True}), 409, "BAD_STATE")
        _err(c.post(f"/v1/captures/{cid}/dismiss"), 409, "BAD_STATE")


@pytest.mark.parametrize("status", ["inboxed", "failed", "inserted"])
def test_g06_redeliver_appends_a_fresh_insert(client, status):
    cid, _, _, d, ev = _deliver(client, status)
    force = status == "inserted"
    if status == "inserted":
        _err(client.post(f"/v1/captures/{cid}/redeliver", json={"force": False}), 409, "BAD_STATE")
    r = client.post(f"/v1/captures/{cid}/redeliver", json={"force": force})
    assert r.status_code == 202
    seq = r.json()["seq"]
    assert seq > ev["seq"]
    assert client.get(f"/v1/captures/{cid}").json()["state"] == "delivering"
    [new] = [e for e in d.poll()["events"] if e["seq"] == seq]
    contracts.validate("event", new)
    assert new["stale"] is False and new["created_offline"] is False
    assert d.ack(seq, "inserted").status_code == 200
    assert client.get(f"/v1/captures/{cid}").json()["state"] == "inserted"


def test_g07_g08_redeliver_is_idempotent_while_pending(client):
    cid, _, _, d, _ = _deliver(client, "inboxed")
    s1 = client.post(f"/v1/captures/{cid}/redeliver", json={"force": True}).json()["seq"]
    d.poll()  # delivered, not acked
    s2 = client.post(f"/v1/captures/{cid}/redeliver", json={"force": True}).json()["seq"]
    s3 = client.post(f"/v1/captures/{cid}/redeliver").json()["seq"]
    assert s1 == s2 == s3
    ctx = client.app.state.ctx
    with ctx.store.read() as conn:
        assert conn.execute("SELECT count(*) FROM events WHERE capture_id=?", (cid,)).fetchone()[0] == 2


def test_redeliver_bad_body(client):
    cid, _, _, _, _ = _deliver(client, "inboxed")
    _err(client.post(f"/v1/captures/{cid}/redeliver", content=b"{x"), 400, "BAD_REQUEST")
    _err(client.post(f"/v1/captures/{cid}/redeliver", json={"force": "yes"}), 400, "BAD_REQUEST")
    _err(client.post("/v1/captures/0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f/redeliver"), 404, "NOT_FOUND")


def test_g09_dismiss(client):
    cid, _, _, _, _ = _deliver(client, "inboxed")
    r = client.post(f"/v1/captures/{cid}/dismiss")
    assert r.status_code == 200
    contracts.validate("capture", r.json())
    assert r.json()["state"] == "dismissed"
    _err(client.post(f"/v1/captures/{cid}/dismiss"), 409, "BAD_STATE")
    _err(client.post("/v1/captures/0193f2a4-6b1c-7d3e-9f00-4a5b6c7d8e9f/dismiss"), 404, "NOT_FOUND")
    # A6: dismiss clears only the Inbox; the unreviewed red still counts
    assert client.get("/v1/status").json()["needs_review"]["red"] == 1
    _err(client.post(f"/v1/captures/{cid}/redeliver", json={"force": True}), 409, "BAD_STATE")


def test_g10_f17_routes_claimed_by_f17(client):
    # F17 landed: /v1/reviews validates; /v1/label (without /queue) is still no route.
    _err(client.post("/v1/reviews", json={}), 400, "INVALID_REVIEW")
    assert client.get("/v1/label").status_code == 404


def test_library_layout(client, home):
    cid, _, _ = post_ok(client)
    wait_state(client, cid, "delivering")
    cdir = home / "Music/crate-capture/library/2026/12" / cid
    assert sorted(p.name for p in cdir.iterdir()) == [
        "analysis-1.json",
        "buffer.wav",
        "clip.wav",
        "meta.json",
    ]
    assert isinstance(cdir, Path)

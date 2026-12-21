"""GET /v1/label/queue: order, contents, cursor, focus, timing (T61, T62, T74, T75)."""

from __future__ import annotations

import time

from .helpers import audit_id, post, review, seed


def queue(client, **params):
    r = client.get("/v1/label/queue", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def test_t61_order(client, app):
    t = 1_800_000_000.0
    y_old = seed(app, "octave", created_at=t + 1)
    r_new = seed(app, "failed", created_at=t + 5)
    r_old = seed(app, "failed", created_at=t + 2)
    failed_insert = seed(app, "octave", created_at=t + 9, state="insert_failed")
    a_new = seed(app, "green", capture_id=audit_id(), created_at=t + 8)
    a_old = seed(app, "green", capture_id=audit_id(), created_at=t + 3)
    u_old = seed(app, "green", created_at=t + 4)
    u_new = seed(app, "green", created_at=t + 7)
    labelled = seed(app, "green", created_at=t + 6)
    post(client, review(labelled, "correct", "correct"))
    seed(app, "octave", state="received", created_at=t)  # no result: never queued
    q = queue(client)
    ids = [i["capture_id"] for i in q["items"]]
    assert ids == [failed_insert, r_old, r_new, y_old, a_old, a_new, u_new, u_old]
    assert [i["group"] for i in q["items"]] == ["needs_review"] * 4 + ["audit"] * 2 + ["unlabelled"] * 2
    assert q["counts"] == {"needs_review": 4, "audit": 2, "unlabelled": 2}
    assert len(set(ids)) == len(ids)
    assert queue(client)["items"] == q["items"]  # deterministic


def test_t61_reviewed_items_drop_out(client, app):
    cid = seed(app, "octave")
    assert [i["capture_id"] for i in queue(client)["items"]] == [cid]
    post(client, review(cid, "skip", "skip"))
    assert [i["capture_id"] for i in queue(client)["items"]] == [cid]  # a skip changes nothing
    post(client, review(cid, "double", "skip"))
    assert queue(client)["items"] == []


def test_t62_item_contents(client, app):
    cid = seed(
        app,
        "octave",
        samplette={"tempo": 171.0, "key": "Dm", "title": "<img src=x onerror=alert(1)>", "artist": "A"},
    )
    it = queue(client)["items"][0]
    assert it["bpm"]["value"] == 85.7 and 171.4 in it["bpm"]["candidates"]
    assert it["key"]["value"] == "D minor"
    assert it["downbeat"] == {"anchor_s": 0.412, "beats_per_bar": 4}
    assert it["prefill"] == {"source": "samplette", "tempo": 171.0, "key": "D minor"}
    assert it["audio"] == {"url": f"/v1/captures/{cid}/audio/clip", "available": True}
    assert it["level"] == "yellow" and it["reasons"]["bpm"] == ["OCTAVE_AMBIGUOUS"]
    assert it["title"] == "<img src=x onerror=alert(1)>"  # data; the page renders it with textContent


def test_t70_missing_audio_flagged(client, app):
    seed(app, "octave", clip=False)
    assert queue(client)["items"][0]["audio"]["available"] is False


def test_t62_cursor_stable_while_labelling(client, app):
    ids = [seed(app, "octave", created_at=1_800_000_000.0 + i) for i in range(7)]
    p1 = queue(client, limit=3)
    assert [i["capture_id"] for i in p1["items"]] == ids[:3]
    # label the whole first page, then ask for the next page with the old cursor: nothing is skipped
    for cid in ids[:3]:
        post(client, review(cid, "double", "skip"))
    p2 = queue(client, limit=3, cursor=p1["next_cursor"])
    assert [i["capture_id"] for i in p2["items"]] == ids[3:6]
    p3 = queue(client, limit=3, cursor=p2["next_cursor"])
    assert [i["capture_id"] for i in p3["items"]] == ids[6:]
    assert p3["next_cursor"] is None


def test_t74_focus(client, app):
    a = seed(app, "octave", created_at=1_800_000_000.0)
    b = seed(app, "octave", created_at=1_800_000_001.0)
    q = queue(client, capture_id=b)
    assert [i["capture_id"] for i in q["items"]] == [b, a]
    assert q["focus"] == {"capture_id": b, "queued": True}
    post(client, review(b, "double", "skip"))
    q = queue(client, capture_id=b)  # already labelled: still shown first so the popup link works
    assert [i["capture_id"] for i in q["items"]] == [b, a] and q["focus"]["queued"] is False


def test_t74_focus_page_size(client, app):
    ids = [seed(app, "octave", created_at=1_800_000_000.0 + i) for i in range(4)]
    q = queue(client, capture_id=ids[3], limit=2)
    assert [i["capture_id"] for i in q["items"]] == [ids[3], ids[0]]
    q2 = queue(client, limit=2, cursor=q["next_cursor"])
    assert [i["capture_id"] for i in q2["items"]] == [ids[1], ids[2]]


def test_t75_counts_agree_with_status(client, app):
    for k in ("octave", "failed", "octave", "green"):
        seed(app, k)
    q = queue(client)
    nr = client.get("/v1/status").json()["needs_review"]
    assert q["counts"]["needs_review"] == nr["red"] + nr["yellow"] == 3
    listed = client.get("/v1/captures", params={"needs_review": "true"}).json()["captures"]
    assert len(listed) == 3


def test_t62_thousand_captures_fast(client, app):
    ctx = app.state.ctx
    seed_id = seed(app, "octave")
    with ctx.store.tx() as conn:
        src = dict(conn.execute("SELECT * FROM captures WHERE capture_id=?", (seed_id,)).fetchone())
        for i in range(1000):
            cid = f"{i:08x}-0000-7000-8000-000000000001"
            conn.execute(
                "INSERT INTO captures(capture_id, state, sha256, dir, meta, level, needs_review, audit,"
                " result, result_ref, clip_len_s, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    cid,
                    "inserted",
                    src["sha256"],
                    src["dir"],
                    src["meta"],
                    src["level"],
                    i % 2,
                    0,
                    src["result"],
                    src["result_ref"],
                    22.5,
                    1_800_000_000.0 + i,
                    1_800_000_000.0 + i,
                ),
            )
    t0 = time.perf_counter()
    q = queue(client)
    dt = time.perf_counter() - t0
    assert len(q["items"]) == 50 and q["total"] == 1001
    assert dt < 0.5, dt

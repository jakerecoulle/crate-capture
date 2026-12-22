"""POST /v1/reviews (F17 test plan T01-T03, T05, T08, T20-T31)."""

from __future__ import annotations

import json
import threading
import uuid

import pytest

from .helpers import audit_id, err, post, review, row, seed


def events(app, cid=None):
    with app.state.ctx.store.read() as conn:
        rows = conn.execute("SELECT type, capture_id, payload FROM events ORDER BY seq").fetchall()
    return [dict(r) for r in rows if cid is None or r["capture_id"] == cid]


def reviews_rows(app):
    with app.state.ctx.store.read() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM reviews ORDER BY rowid")]


def status(client):
    r = client.get("/v1/status")
    assert r.status_code == 200
    return r.json()


# ------------------------------------------------------------------------------------- R1 paths


def test_t01_skip_never_clears(client, app):
    cid = seed(app, "octave")
    before = status(client)["needs_review"]
    assert post(client, review(cid, "skip", "skip")).status_code == 201
    assert row(app, cid)["needs_review"] == 1
    assert status(client)["needs_review"] == before
    listed = client.get("/v1/captures?needs_review=true").json()["captures"]
    assert cid in [c["capture_id"] for c in listed]


def test_t01_partial_answer_keeps_needs_review(client, app):
    cid = seed(app, "key_yellow")  # bpm green, key yellow
    assert post(client, review(cid, "correct", "skip")).status_code == 201
    assert row(app, cid)["needs_review"] == 1
    assert post(client, review(cid, "skip", "correct")).status_code == 201
    assert row(app, cid)["needs_review"] == 0


def test_t01_skip_never_clears_audit(client, app):
    cid = seed(app, "green", capture_id=audit_id())
    assert row(app, cid)["audit"] == 1
    post(client, review(cid, "skip", "skip", source="audit"))
    assert row(app, cid)["audit"] == 1
    assert status(client)["audit"]["n"] == 0


def test_t02_review_never_changes_result(client, app):
    cid = seed(app, "green", capture_id=audit_id())
    before = client.get(f"/v1/captures/{cid}").json()
    r0 = row(app, cid)
    assert post(client, review(cid, "double", "relative", source="audit")).status_code == 201
    after = client.get(f"/v1/captures/{cid}").json()
    r1 = row(app, cid)
    for k in ("result", "level", "state", "last_event_seq", "result_ref", "meta"):
        assert r0[k] == r1[k], k
    diff = {k for k in before if before[k] != after[k]}
    assert diff <= {"audit", "needs_review", "updated_at"}
    assert after["result"]["level"] == "green"  # a wrong green stays recorded green for the gate
    assert not [e for e in events(app, cid) if e["type"] == "capture.insert"]


@pytest.mark.parametrize(
    ("bpm", "key", "extra"),
    [
        ("wrong", "skip", {"true_bpm": 90.0}),
        ("double", "skip", {}),
        ("half", "skip", {}),
        ("skip", "wrong", {"true_key": "E minor"}),
        ("skip", "relative", {}),
        ("skip", "wrong", {"atonal": True}),
        ("correct", "correct", {"downbeat_ok": False}),
    ],
)
def test_t03_wrong_green_counted_and_loud(client, app, alerts_sent, bpm, key, extra):
    cid = seed(app, "green", capture_id=audit_id())
    assert post(client, review(cid, bpm, key, source="audit", **extra)).status_code == 201
    st = status(client)
    assert st["audit"] == {"n": 1, "wrong_green": 1}
    assert any(e["code"] == "AUDIT_WRONG_GREEN" and e["capture_id"] == cid for e in st["last_errors"])
    assert [a for a in alerts_sent if a["reasons"] == ["AUDIT_WRONG_GREEN"] and a["level"] == "red"]
    assert [e for e in events(app, cid) if e["type"] == "review.changed"]


def test_t03_wrong_green_counted_once_per_capture_and_from_any_source(client, app, alerts_sent):
    a = seed(app, "green", capture_id=audit_id())
    b = seed(app, "green")
    post(client, review(a, "double", "correct", source="audit"))
    post(client, review(a, "half", "correct", source="audit"))
    post(client, review(b, "correct", "relative", source="label_page"))
    st = status(client)
    assert st["audit"] == {"n": 1, "wrong_green": 2}
    assert len([x for x in alerts_sent if x["reasons"] == ["AUDIT_WRONG_GREEN"]]) == 2  # one per capture


def test_t03_correct_audit_is_not_wrong(client, app, alerts_sent):
    cid = seed(app, "green", capture_id=audit_id())
    post(client, review(cid, "correct", "correct", source="audit", downbeat_ok=True))
    assert status(client)["audit"] == {"n": 1, "wrong_green": 0}
    assert row(app, cid)["audit"] == 0
    assert not alerts_sent


def test_t03_wrong_on_yellow_is_not_a_wrong_green(client, app):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "correct"))
    assert status(client)["audit"]["wrong_green"] == 0


def test_t05_double_means_twice_the_shown_value(client, app):
    cid = seed(app, "octave")  # shown 85.7, runner-up 171.4
    res = json.loads(row(app, cid)["result"])
    assert res["bpm"]["value"] == 85.7
    ok = post(client, review(cid, "double", "skip", true_bpm=171.4))
    assert ok.status_code == 201
    stored = json.loads(reviews_rows(app)[-1]["body"])
    assert stored["_shown"]["bpm"] == 85.7
    err(post(client, review(cid, "double", "skip", true_bpm=85.7)), 400, "REVIEW_INCONSISTENT")
    err(post(client, review(cid, "half", "skip", true_bpm=171.4)), 400, "REVIEW_INCONSISTENT")
    err(post(client, review(cid, "wrong", "skip", true_bpm=86.0)), 400, "REVIEW_INCONSISTENT")
    err(post(client, review(cid, "correct", "skip", true_bpm=100.0)), 400, "REVIEW_INCONSISTENT")


def test_t05_key_consistency(client, app):
    cid = seed(app, "green")  # D minor
    err(post(client, review(cid, "skip", "relative", true_key="A minor")), 400, "REVIEW_INCONSISTENT")
    err(post(client, review(cid, "skip", "wrong", true_key="D minor")), 400, "REVIEW_INCONSISTENT")
    err(post(client, review(cid, "skip", "correct", true_key="F major")), 400, "REVIEW_INCONSISTENT")
    assert post(client, review(cid, "skip", "relative", true_key="F major")).status_code == 201


def test_no_value_shown_cannot_be_correct(client, app):
    cid = seed(app, "failed")
    err(post(client, review(cid, "correct", "skip")), 400, "REVIEW_INCONSISTENT")
    err(post(client, review(cid, "skip", "relative")), 400, "REVIEW_INCONSISTENT")
    assert post(client, review(cid, "wrong", "wrong", true_bpm=90.0, true_key="C major")).status_code == 201


def test_t08_apply_stored(client, app):
    cid = seed(app, "green")
    clip = str(app.state.ctx.cfg.library_dir / "2026" / "12" / cid / "clip.wav")
    r = post(client, review(None, "correct", "correct", source="apply", path=clip))
    assert r.status_code == 201 and r.json()["capture_id"] == cid  # D1: the capture's own clip
    other = post(client, review(None, "correct", "correct", source="apply", path="/Users/me/elsewhere.wav"))
    assert other.status_code == 201 and "capture_id" not in other.json()
    rows = reviews_rows(app)
    assert rows[-1]["capture_id"] is None and rows[-1]["path"] == "/Users/me/elsewhere.wav"


# -------------------------------------------------------------------------------------- POST rules


def test_t20_idempotent_and_conflict(client, app):
    cid = seed(app, "octave")
    body = review(cid, "double", "correct")
    r1, r2 = post(client, body), post(client, body)
    assert r1.status_code == r2.status_code == 201
    assert r1.json()["review_id"] == r2.json()["review_id"] == body["review_id"]
    assert len(reviews_rows(app)) == 1
    assert len([e for e in events(app, cid) if e["type"] == "review.changed"]) == 1
    e = err(post(client, {**body, "bpm_verdict": "half"}), 409, "REVIEW_CONFLICT")
    assert e["error"]["retryable"] is False
    assert json.loads(reviews_rows(app)[0]["body"])["bpm_verdict"] == "double"


def test_t20_key_order_and_unknown_fields_do_not_conflict(client, app):
    cid = seed(app, "octave")
    body = review(cid, "double", "correct")
    assert post(client, body).status_code == 201
    shuffled = dict(reversed(list(body.items())))
    assert post(client, {**shuffled, "future_field": 1}).status_code == 201
    assert len(reviews_rows(app)) == 1


@pytest.mark.parametrize(
    "mutate",
    [
        lambda b: b.pop("source"),
        lambda b: b.update(source="robot"),
        lambda b: b.update(bpm_verdict="maybe"),
        lambda b: b.update(bpm_verdict="wrong", true_bpm=0),
        lambda b: b.update(bpm_verdict="wrong", true_bpm=-5),
        lambda b: b.update(bpm_verdict="wrong", true_bpm="90"),
        lambda b: b.update(bpm_verdict="wrong", true_bpm=401),
        lambda b: b.update(bpm_verdict="wrong", true_bpm=19.9),
        lambda b: b.update(key_verdict="wrong", true_key="H minor"),
        lambda b: b.update(key_verdict="wrong", true_key="C#m"),
        lambda b: b.update(capture_id=None, path=None),
        lambda b: b.update(review_id="not-a-uuid"),
        lambda b: b.update(bpm_verdict="skip", true_bpm=90.0),
        lambda b: b.update(key_verdict="skip", true_key="C major"),
        lambda b: b.update(key_verdict="correct", atonal=True),
        lambda b: b.update(atonal="yes"),
        lambda b: b.update(capture_id=None, path="relative/x.wav"),
        lambda b: b.update(capture_id=None, path="/Users/me/../etc/x.wav"),
        lambda b: b.update(downbeat_ok="true"),
    ],
)
def test_t21_schema_and_rules(client, app, mutate):
    cid = seed(app, "octave")
    body = review(cid, "double", "correct")
    mutate(body)
    r = post(client, body)
    assert r.status_code == 400, r.text
    assert r.json()["error"]["code"] in ("INVALID_REVIEW", "BAD_REQUEST")
    assert not reviews_rows(app)


@pytest.mark.parametrize("raw", [b'{"true_bpm": NaN}', b'{"true_bpm": Infinity}', b"not json", b"[1,2]", b""])
def test_t21_bad_json(client, raw):
    r = post(client, raw, **{"Content-Type": "application/json"})
    assert r.status_code == 400
    assert r.json()["error"]["code"] in ("BAD_REQUEST", "INVALID_REVIEW")


def test_t21_nan_inside_valid_body(client, app):
    cid = seed(app, "octave")
    raw = json.dumps(review(cid, "wrong", "skip")).replace('"skip"}', '"skip", "true_bpm": NaN}')
    err(post(client, raw.encode(), **{"Content-Type": "application/json"}), 400, "BAD_REQUEST")


def test_t21_too_large(client, app):
    cid = seed(app, "octave")
    body = review(cid, "double", "correct", pad="x" * 70_000)
    err(post(client, body), 413, "TOO_LARGE")


def test_t21_contract_examples(client, app):
    from pathlib import Path

    ex = Path(__file__).resolve().parents[4] / "contracts" / "examples"
    for f in sorted((ex / "valid").glob("review.*.json")):
        body = json.loads(f.read_text())
        body["review_id"] = str(uuid.uuid4())
        if body.get("capture_id"):
            body["capture_id"] = seed(
                app, "octave" if body.get("bpm_verdict") in ("half", "double") else "green"
            )
            if body.get("true_bpm"):
                body["true_bpm"] = {"half": 42.85, "double": 171.4}.get(body["bpm_verdict"], body["true_bpm"])
            body.pop("true_key", None)
        r = post(client, body)
        assert r.status_code == 201, (f.name, r.text)
    for f in sorted((ex / "invalid").glob("review.*.json")):
        assert post(client, json.loads(f.read_text())).status_code == 400, f.name


def test_t22_unknown_capture(client, app):
    err(post(client, review(str(uuid.uuid4()))), 404, "NOT_FOUND")
    assert not reviews_rows(app)


@pytest.mark.parametrize("state", ["received", "analyzing"])
def test_t23_no_result_yet(client, app, state):
    cid = seed(app, "octave", state=state)
    err(post(client, review(cid, "double", "correct")), 409, "BAD_STATE")


@pytest.mark.parametrize("state", ["inboxed", "dismissed", "inserted", "insert_failed", "delivering"])
def test_t23_final_states_accepted(client, app, state):
    cid = seed(app, "octave", state=state)
    assert post(client, review(cid, "double", "correct")).status_code == 201


def test_audit_source_needs_a_green(client, app):
    cid = seed(app, "octave")
    err(post(client, review(cid, "double", "correct", source="audit")), 409, "BAD_STATE")


def test_t24_path_review_stored(client, app):
    r = post(client, review(None, "wrong", "skip", source="apply", path="/Volumes/x/gone.wav", true_bpm=90.0))
    assert r.status_code == 201
    assert reviews_rows(app)[0]["path"] == "/Volumes/x/gone.wav"


def test_t25_capture_id_wins(client, app):
    cid = seed(app, "octave")
    r = post(client, review(cid, "double", "correct", path="/Users/me/other.wav"))
    assert r.status_code == 201 and r.json()["capture_id"] == cid and "path ignored" in r.json()["note"]


@pytest.mark.parametrize(
    ("kind", "answers", "cleared"),
    [
        ("octave", {"bpm": "double"}, True),  # only bpm non-green
        ("octave", {"key": "correct"}, False),
        ("downbeat_yellow", {"bpm": "correct", "key": "correct"}, False),
        ("downbeat_yellow", {"downbeat_ok": True}, True),
        ("downbeat_yellow", {"downbeat_ok": False}, True),
        ("system_yellow", {"bpm": "correct"}, False),
        ("system_yellow", {"bpm": "correct", "key": "correct"}, True),
        ("failed", {"bpm": "wrong", "key": "wrong"}, True),
        ("failed", {"bpm": "wrong"}, False),
    ],
)
def test_t26_clears_by_dimension(client, app, kind, answers, cleared):
    cid = seed(app, kind)
    body = review(cid, answers.get("bpm", "skip"), answers.get("key", "skip"))
    if "downbeat_ok" in answers:
        body["downbeat_ok"] = answers["downbeat_ok"]
    assert post(client, body).status_code == 201, post(client, body).text
    assert row(app, cid)["needs_review"] == (0 if cleared else 1)
    nr = status(client)["needs_review"]
    assert nr["yellow"] + nr["red"] == (0 if cleared else 1)


def test_t26_later_wrong_does_not_unreview(client, app):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    assert row(app, cid)["needs_review"] == 0
    post(client, review(cid, "wrong", "skip", true_bpm=100.0))
    post(client, review(cid, "skip", "skip"))
    assert row(app, cid)["needs_review"] == 0


def test_t27_events(client, app):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    post(client, review(cid, "skip", "correct"))
    evs = [e for e in events(app, cid) if e["type"] == "review.changed"]
    assert len(evs) == 2 and json.loads(evs[0]["payload"]) == {"capture_id": cid}
    # observers get it through /events without an ack
    r = client.get(
        "/v1/events", params={"role": "observer", "instance": str(uuid.uuid4()), "after": 0, "timeout": 0}
    )
    assert r.status_code == 200


def test_t28_reviews_survive_restart(home, alerts_sent):
    from ..api.helpers import make_client
    from .conftest import _IdlePipeline

    with make_client(home, pipeline=_IdlePipeline()) as c:
        cid = seed(c.app, "green", capture_id=audit_id())
        post(c, review(cid, "double", "correct", source="audit"))
    with make_client(home, pipeline=_IdlePipeline()) as c:
        assert c.get("/v1/status").json()["audit"] == {"n": 1, "wrong_green": 1}
        assert row(c.app, cid)["audit"] == 0


def test_t29_concurrency(client, app):
    cid = seed(app, "octave")
    bodies = [review(cid, "double", "correct")] + [
        review(cid, "wrong", "correct", true_bpm=v) for v in (100.0, 110.0, 120.0, 130.0)
    ]
    results: list[int] = []

    def worker(i):
        results.append(post(client, bodies[i % 5]).status_code)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert results.count(201) == 20
    assert len(reviews_rows(app)) == 5
    assert len([e for e in events(app, cid) if e["type"] == "review.changed"]) == 5
    assert row(app, cid)["needs_review"] == 0


def test_t30_dismissed_still_reviewable(client, app):
    cid = seed(app, "octave", state="dismissed")
    assert row(app, cid)["needs_review"] == 1
    assert post(client, review(cid, "double", "skip")).status_code == 201
    assert row(app, cid)["needs_review"] == 0


def test_t31_audit_n_counts_captures(client, app):
    a, b = seed(app, "green", capture_id=audit_id()), seed(app, "green", capture_id=audit_id())
    post(client, review(a, "correct", "correct", source="audit"))
    post(client, review(a, "correct", "correct", source="audit"))
    post(client, review(b, "correct", "skip", source="audit"))
    assert status(client)["audit"] == {"n": 2, "wrong_green": 0}
    assert row(app, b)["audit"] == 1  # key still unanswered


def test_device_style_body_accepted(client, app):
    """F14/F8 client sends application/json with a charset sometimes; the F8 client body shape."""
    cid = seed(app, "octave")
    r = client.post(
        "/v1/reviews",
        content=json.dumps(review(cid, "double", "correct", source="needs_review")),
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    assert r.status_code == 201


# ---------------------------------------------------------------- review B1/S2: bare Apply, repeats


def test_review_b1_bare_apply_keeps_audit(client, app):
    cid = seed(app, "green", capture_id=audit_id())
    assert (
        post(client, review(cid, "correct", "correct", source="apply", downbeat_ok=True)).status_code == 201
    )
    assert row(app, cid)["audit"] == 1
    assert status(client)["audit"]["n"] == 0
    q = client.get("/v1/label/queue").json()
    assert cid in [i["capture_id"] for i in q["items"] if i["group"] == "audit"]


def test_review_b1_bare_apply_keeps_needs_review(client, app):
    cid = seed(app, "octave")
    body = review(cid, "correct", "correct", source="apply", true_bpm=85.7, true_key="D minor")
    assert post(client, body).status_code == 201
    assert row(app, cid)["needs_review"] == 1
    assert sum(status(client)["needs_review"].values()) == 1
    assert cid in [i["capture_id"] for i in client.get("/v1/label/queue").json()["items"]]


def test_review_b1_bare_apply_on_unlabelled_stays_unlabelled(client, app):
    cid = seed(app, "green")
    post(client, review(cid, "correct", "correct", source="apply"))
    items = client.get("/v1/label/queue").json()["items"]
    assert [(i["capture_id"], i["group"]) for i in items] == [(cid, "unlabelled")]


def test_apply_with_a_changed_value_clears(client, app):
    cid = seed(app, "octave")  # bpm and key yellow
    post(client, review(cid, "double", "relative", source="apply"))
    assert row(app, cid)["needs_review"] == 0


def test_s2_resend_with_new_id_is_one_review(client, app):
    cid = seed(app, "octave")
    ids = [
        post(client, review(cid, "double", "correct", source="needs_review")).json()["review_id"]
        for _ in range(3)
    ]
    assert len(set(ids)) == 1
    assert len(reviews_rows(app)) == 1
    assert len([e for e in events(app, cid) if e["type"] == "review.changed"]) == 1
    # a different answer is a new review
    assert post(client, review(cid, "half", "correct", source="needs_review")).json()["review_id"] != ids[0]
    assert len(reviews_rows(app)) == 2


def test_s2_path_resend_deduped(client, app):
    for _ in range(2):
        post(client, review(None, "wrong", "skip", source="apply", path="/Users/me/y.wav", true_bpm=90.0))
    assert len(reviews_rows(app)) == 1

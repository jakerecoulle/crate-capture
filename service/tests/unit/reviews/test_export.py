"""``crate-golden export`` and verdict resolution (T04, T06, T08-T12, T80-T87)."""

from __future__ import annotations

import csv
import json
import os
import stat

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from crate_capture import reviews as rv
from crate_capture.golden import export as ex
from crate_capture.golden import labels as lb
from crate_capture.golden import snapshot as sn
from crate_capture.golden.cli import main as golden_main
from crate_capture.scoring.keys import TONICS, Key, parse_key

from .helpers import PINNED, audit_id, make_result, post, repo_golden, review, seed

KEYS = [f"{t} {m}" for t in TONICS for m in ("major", "minor")]


# ----------------------------------------------------------------------------------- resolution (T04)


def shown(bpm=85.7, key="C major", level="yellow"):
    return {"bpm": bpm, "key": key, "level": level}


@pytest.mark.parametrize(
    ("body", "bpm"),
    [
        ({"bpm_verdict": "correct"}, 85.7),
        ({"bpm_verdict": "double"}, 171.4),
        ({"bpm_verdict": "half"}, 42.85),
        ({"bpm_verdict": "wrong", "true_bpm": 120.0}, 120.0),
        ({"bpm_verdict": "wrong"}, rv.UNRESOLVED),
        ({"bpm_verdict": "skip"}, None),
        ({"bpm_verdict": "double", "true_bpm": 171.0}, 171.0),
    ],
)
def test_t04_bpm_table(body, bpm):
    r = rv.resolve({"source": "label_page", "key_verdict": "skip", **body}, shown())
    assert r.bpm == bpm


@pytest.mark.parametrize(
    ("body", "key"),
    [
        ({"key_verdict": "correct"}, "C major"),
        ({"key_verdict": "relative"}, "A minor"),
        ({"key_verdict": "wrong", "true_key": "F# minor"}, "F# minor"),
        ({"key_verdict": "wrong"}, rv.UNRESOLVED),
        ({"key_verdict": "wrong", "atonal": True}, "none"),
        ({"key_verdict": "skip"}, None),
    ],
)
def test_t04_key_table(body, key):
    r = rv.resolve({"source": "label_page", "bpm_verdict": "skip", **body}, shown())
    assert r.key == key


@given(st.sampled_from(KEYS))
def test_t04_relative_property_all_keys(name):
    r = rv.resolve({"source": "audit", "bpm_verdict": "skip", "key_verdict": "relative"}, shown(key=name))
    k, rel = parse_key(name), parse_key(r.key)
    assert rel.mode != k.mode
    assert (rel.tonic - k.tonic) % 12 == (9 if k.mode == "major" else 3)
    assert rel.relative() == k  # involution
    assert r.key == rel.name  # canonical spelling (contract key_name)


@given(st.floats(min_value=20, max_value=400, allow_nan=False))
@settings(max_examples=200)
def test_t04_bpm_property(v):
    for verdict, f in (("correct", 1.0), ("double", 2.0), ("half", 0.5)):
        r = rv.resolve({"source": "review", "bpm_verdict": verdict, "key_verdict": "skip"}, shown(bpm=v))
        target = v * f
        if 20 <= round(target, 3) <= 400:
            assert r.bpm == pytest.approx(target, rel=1e-4)
        else:
            assert r.bpm is rv.UNRESOLVED  # outside the label range: no row rather than a bad one


def test_t05_double_uses_value_not_warp():
    sh = {"bpm": 85.7, "warp_bpm": 85.9, "key": None, "level": "yellow"}
    assert rv.resolve({"source": "review", "bpm_verdict": "double", "key_verdict": "skip"}, sh).bpm == 171.4


@pytest.mark.parametrize(
    ("body", "bpm", "key"),
    [
        (
            {"bpm_verdict": "correct", "key_verdict": "correct"},
            None,
            None,
        ),  # bare Apply: not a label (F14 A3)
        ({"bpm_verdict": "double", "key_verdict": "correct"}, 171.4, None),
        ({"bpm_verdict": "correct", "key_verdict": "wrong", "true_key": "E minor"}, None, "E minor"),
        # review B2(b): correct + the shown value attached is still a bare Apply
        (
            {"bpm_verdict": "correct", "true_bpm": 85.7, "key_verdict": "correct", "true_key": "C major"},
            None,
            None,
        ),
        ({"bpm_verdict": "wrong", "true_bpm": 120.0, "key_verdict": "skip"}, 120.0, None),
        ({"bpm_verdict": "skip", "key_verdict": "wrong", "atonal": True}, None, "none"),
    ],
)
def test_t08_apply_policy(body, bpm, key):
    r = rv.resolve({"source": "apply", **body}, shown())
    assert (r.bpm, r.key) == (bpm, key)


# --------------------------------------------------------------------------------------- export setup


@pytest.fixture
def out(tmp_path):
    d = tmp_path / "golden"
    d.mkdir()
    (d / "labels.csv").write_text(",".join(lb.LABEL_COLUMNS) + "\n")
    (d / "silver.csv").write_text(",".join(lb.SILVER_COLUMNS) + "\n")
    # the synthetic fixtures (G5 needs them); the repo file itself is never written (session guard)
    synth = [s for s in sn.read_snapshots(repo_golden() / "snapshots.jsonl") if s.set == "synthetic"]
    sn.write_snapshots(d / "snapshots.jsonl", synth)
    return d


def db(app):
    return app.state.ctx.cfg.db_path


def read_csv(path):
    with open(path, newline="") as f:
        return list(csv.DictReader(f))


def export(app, out, **kw):
    return ex.run_export(db(app), out, pinned=PINNED, **kw)


def accept_and_eval(out, capsys, *, force=None):
    """Score the exported corpus with ``crate-golden eval`` against an empty baseline at the pinned stamp
    (G2 may then report new wrong-greens: exit 1). Returns (exit code, stdout, verdict json)."""
    del force
    lb.write_baseline(
        out / "baseline.json",
        {"stamp": dict(PINNED), "clips": {}, "wrong_green": [], "accuracy": {}, "changes": []},
    )
    lb.write_corpus_sha(out)
    capsys.readouterr()
    code = golden_main(["eval", "--dir", str(out), "--json", str(out / "verdict.json")])
    text = capsys.readouterr()
    assert code in (0, 1), text  # never 2: the export produced a corpus F11's strict readers accept
    return code, text.out, json.loads((out / "verdict.json").read_text())


# ------------------------------------------------------------------------------------------- tests


def test_t06_gold_only_from_human_answers(client, app, out):
    labelled = seed(app, "octave", samplette={"tempo": 171.0, "key": "D minor"})
    post(client, review(labelled, "double", "skip"))
    seed(app, "green", samplette={"tempo": 120.0, "key": "D minor"})  # silver only
    seed(app, "green")  # nothing at all
    skipped = seed(app, "octave")
    post(client, review(skipped, "skip", "skip"))
    bare = seed(app, "green")
    post(client, review(bare, "correct", "correct", source="apply"))
    rep = export(app, out)
    gold = read_csv(out / "labels.csv")
    assert len(gold) == 1 and rep.gold_rows == 1
    assert gold[0]["bpm_true"] == "171.4" and gold[0]["key_true"] == "" and gold[0]["source"] == "label_page"
    # every gold row traces to a stored non-skip review of that clip
    snaps = {s.clip_id: s for s in sn.read_snapshots(out / "snapshots.jsonl")}
    with app.state.ctx.store.read() as conn:
        rows = conn.execute("SELECT capture_id, body FROM reviews").fetchall()
    for g in gold:
        cap = snaps[g["clip_id"]].capture_id
        assert any(r[0] == cap and rv.answered([json.loads(r[1])]) for r in rows)
    silver = read_csv(out / "silver.csv")
    # labelled clip: bpm is gold so silver keeps only the key; the silver-only capture keeps both
    assert sorted((s["bpm"], s["key"]) for s in silver) == [("", "D minor"), ("120", "D minor")]
    assert all(s["source"] == "samplette" for s in silver)


def test_t07_silver_never_in_gold(client, app, out):
    for _ in range(3):
        seed(app, "green", samplette={"tempo": 120.0, "key": "D minor"})
    export(app, out)
    assert read_csv(out / "labels.csv") == []
    assert len(read_csv(out / "silver.csv")) == 3


def test_t09_export_never_writes_calibration_state(client, app, out, capsys):
    cid = seed(app, "green", capture_id=audit_id())
    post(client, review(cid, "correct", "correct", source="audit"))
    accept_and_eval(out, capsys)  # bootstraps baseline.json + BASELINE.sha256 in the tmp corpus
    before = {n: (out / n).read_bytes() for n in ("baseline.json", "BASELINE.sha256")}
    calibrating = client.get("/v1/health").json()["calibrating"]
    export(app, out)
    assert {n: (out / n).read_bytes() for n in before} == before
    assert client.get("/v1/health").json()["calibrating"] == calibrating


def test_t10_round_trip_every_verdict(client, app, out, capsys):
    cases = [
        ("octave", dict(bpm="double", key="correct")),
        ("octave", dict(bpm="half", key="relative")),
        ("octave", dict(bpm="wrong", key="wrong", true_bpm=100.0, true_key="E minor")),
        ("octave", dict(bpm="correct", key="wrong", atonal=True)),
        ("green", dict(bpm="correct", key="correct", downbeat_ok=True)),
        ("green", dict(bpm="correct", key="skip", downbeat_ok=False)),
        ("key_yellow", dict(bpm="skip", key="relative", true_key="F major")),
    ]
    for kind, a in cases:
        cid = seed(app, kind)
        post(client, review(cid, a.pop("bpm"), a.pop("key"), **a))
    rep = export(app, out)
    assert rep.gold_rows == len(cases)
    code, text, verdict = accept_and_eval(out, capsys, force="test: wrong greens on purpose")
    assert code in (0, 1), text
    assert "provisional" in text.lower()


def test_t10_reader_rejects_a_corrupted_row(client, app, out):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    export(app, out)
    text = (out / "labels.csv").read_text().replace("171.4", "171,4")
    (out / "labels.csv").write_text(text)
    with pytest.raises(lb.LabelError):
        lb.read_labels(out / "labels.csv")


def test_t11_conflicting_answers_latest_wins(client, app, out, clock_step):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "correct"))
    clock_step()
    post(client, review(cid, "half", "skip"))
    rep = export(app, out)
    gold = read_csv(out / "labels.csv")
    assert len(gold) == 1
    assert gold[0]["bpm_true"] == "42.85"  # latest bpm answer
    assert gold[0]["key_true"] == "D minor"  # key from the earlier review is kept (per-dimension merge)
    assert any("bpm" in c for c in rep.conflicts)


def test_t11_latest_unresolved_drops_the_dimension(client, app, out, clock_step):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "correct"))
    clock_step()
    post(client, review(cid, "wrong", "skip"))  # changed mind, no value: R1-safe = no bpm label
    rep = export(app, out)
    gold = read_csv(out / "labels.csv")
    assert gold[0]["bpm_true"] == "" and gold[0]["key_true"] == "D minor"
    assert rep.unresolved


def test_t11_same_audio_one_clip(client, app, out):
    from .helpers import wav

    audio = wav(frames=4800, seed=4242)
    a = seed(app, "octave", audio=audio, created_at=1_800_000_000.0)
    b = seed(app, "octave", audio=audio, created_at=1_800_000_100.0)
    post(client, review(a, "double", "skip"))
    post(client, review(b, "skip", "correct"))
    rep = export(app, out)
    assert rep.snapshots == 1 and rep.gold_rows == 1
    g = read_csv(out / "labels.csv")[0]
    assert (g["bpm_true"], g["key_true"]) == ("171.4", "D minor")


def test_t11_newer_failed_capture_does_not_hide_older_gold(client, app, out):
    """Assurance minor: re-capturing the same audio and failing analysis keeps the labelled clip exported."""
    from .helpers import wav

    audio = wav(frames=4800, seed=4343)
    a = seed(app, "octave", audio=audio, created_at=1_800_000_000.0)
    post(client, review(a, "double", "correct"))
    seed(app, "failed", audio=audio, created_at=1_800_000_100.0)
    seed(app, "octave", audio=audio, created_at=1_800_000_200.0, stamp={**PINNED, "estimators_code": "0000"})
    rep = export(app, out)
    assert rep.snapshots == 1 and rep.gold_rows == 1
    assert rep.no_signals == [] and rep.stale == []
    assert read_csv(out / "labels.csv")[0]["bpm_true"] == "171.4"


def test_t12_atonal_exported_as_none(client, app, out):
    cid = seed(app, "green")
    post(client, review(cid, "skip", "wrong", atonal=True))
    export(app, out)
    assert read_csv(out / "labels.csv")[0]["key_true"] == "none"


def test_t24_unmatched_path_listed(client, app, out):
    post(client, review(None, "wrong", "skip", source="apply", path="/Users/me/x.wav", true_bpm=90.0))
    rep = export(app, out)
    assert rep.gold_rows == 0 and len(rep.unmatched) == 1


def test_t28_label_keyed_to_the_judged_analysis(client, app, out):
    """Downbeat answers are dropped when the stored analysis changed since the user judged it."""
    cid = seed(app, "green")
    post(client, review(cid, "correct", "correct", downbeat_ok=True))
    ctx = app.state.ctx
    with ctx.store.tx() as conn:
        res = json.loads(conn.execute("SELECT result FROM captures WHERE capture_id=?", (cid,)).fetchone()[0])
        res["signals"]["downbeat"]["anchor_s"] = 0.9
        conn.execute("UPDATE captures SET result=? WHERE capture_id=?", (json.dumps(res), cid))
    rep = export(app, out)
    g = read_csv(out / "labels.csv")[0]
    assert g["downbeat_ok"] == "" and g["bpm_true"] == "120.01"
    assert rep.dropped_downbeat


def test_t80_signals_copied_not_extracted(client, app, out, monkeypatch):
    import crate_capture.estimators.signals as est

    monkeypatch.setattr(
        est, "extract_signals", lambda *a, **k: (_ for _ in ()).throw(AssertionError("extracted"))
    )
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    export(app, out)
    snap = sn.read_snapshots(out / "snapshots.jsonl")[0]
    stored = json.loads(app.state.ctx.store.conn.execute("SELECT result FROM captures").fetchone()[0])[
        "signals"
    ]
    assert snap.signals == stored and snap.stamp == PINNED and snap.set == "gold"
    assert snap.capture_id == cid and snap.audio_sha256


def test_t81_idempotent_and_preserves_manual_rows(client, app, out):
    manual = "gold/manual0000000000,user,90,A minor,,2026-12-01T00:00:00Z\n"
    (out / "labels.csv").write_text((out / "labels.csv").read_text() + manual)
    snap = sn.Snapshot("gold/manual0000000000", "gold", dict(PINNED), None, 10.0, audio_sha256="ab" * 32)
    sn.write_snapshots(out / "snapshots.jsonl", [snap])
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    export(app, out)
    first = {n: (out / n).read_bytes() for n in ("labels.csv", "silver.csv", "snapshots.jsonl")}
    export(app, out)
    assert {n: (out / n).read_bytes() for n in first} == first
    assert manual.strip() in first["labels.csv"].decode()
    assert len(read_csv(out / "labels.csv")) == 2


def test_t81_crash_mid_write_leaves_labels_intact(client, app, out, monkeypatch):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    before = (out / "labels.csv").read_bytes()
    real = os.replace
    calls = []

    def flaky(a, b):
        calls.append(b)
        if str(b).endswith("silver.csv"):
            raise OSError("disk gone")
        return real(a, b)

    monkeypatch.setattr(ex.os, "replace", flaky)
    with pytest.raises(OSError):
        export(app, out)
    assert (out / "labels.csv").read_bytes() == before
    assert not list(out.glob("*.part"))


def test_t82_dry_run(client, app, out, capsys):
    cid = seed(app, "green", capture_id=audit_id())
    post(client, review(cid, "correct", "correct", source="audit"))
    before = {p.name: p.read_bytes() for p in out.iterdir()}
    rep = export(app, out, dry_run=True)
    assert {p.name: p.read_bytes() for p in out.iterdir()} == before
    text = "\n".join(rep.lines())
    assert "gold rows: 1" in text and "bpm 1 of 30 needed" in text and "dry run" in text


def test_t83_failed_and_stale_listed(client, app, out):
    failed = seed(app, "failed")
    post(client, review(failed, "wrong", "wrong", true_bpm=90.0, true_key="C major"))
    old = seed(app, "octave", stamp={**PINNED, "estimators_code": "0000"})
    post(client, review(old, "double", "skip"))
    nostamp = seed(app, "octave", stamp={"beat_this": "x"})
    post(client, review(nostamp, "double", "skip"))
    rep = export(app, out)
    assert rep.gold_rows == 0 and rep.snapshots == 0
    assert len(rep.no_signals) == 1 and len(rep.stale) == 2


def test_t85_unreviewed_greens_are_not_gold(client, app, out, capsys):
    for _ in range(30):
        seed(app, "green", samplette={"tempo": 120.0, "key": "D minor"})
    rep = export(app, out)
    assert rep.gold_rows == 0 and rep.gold_greens_bpm == 0
    code, text, _ = accept_and_eval(out, capsys)
    assert code == 0 and "provisional" in text.lower()


def test_t86_refuses_unsafe_targets(app, tmp_path):
    lib = app.state.ctx.cfg.library_dir
    with pytest.raises(ex.ExportError):
        ex.check_target(lib, library=lib)
    (lib / "sub").mkdir()
    with pytest.raises(ex.ExportError):
        ex.check_target(lib / "sub", library=lib)
    for parts in (("Music", "Ableton", "User Library"), ("Library", "Preferences", "Ableton")):
        d = tmp_path.joinpath(*parts)
        d.mkdir(parents=True)
        with pytest.raises(ex.ExportError):
            ex.check_target(d, library=lib)
    with pytest.raises(ex.ExportError):
        ex.check_target(tmp_path / "missing", library=lib)
    ro = tmp_path / "ro"
    ro.mkdir()
    ro.chmod(stat.S_IRUSR | stat.S_IXUSR)
    try:
        if not os.access(ro, os.W_OK):
            with pytest.raises(ex.ExportError):
                ex.check_target(ro, library=lib)
    finally:
        ro.chmod(stat.S_IRWXU)


def test_t86_cli_exit_2(app, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("CRATE_CAPTURE_HOME", str(app.state.ctx.cfg.state_dir))
    code = golden_main(["export", "--out", str(app.state.ctx.cfg.library_dir), "--db", str(db(app))])
    assert code == 2 and "library" in capsys.readouterr().err
    code = golden_main(["export", "--out", str(tmp_path / "nope"), "--db", str(db(app))])
    assert code == 2


def test_cli_export_writes(client, app, out, capsys):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "skip"))
    code = golden_main(["export", "--out", str(out), "--db", str(db(app))])
    assert code == 0
    assert "gold rows: 1" in capsys.readouterr().out


def test_t87_wrong_green_accounting_end_to_end(client, app, out, capsys):
    ids = [seed(app, "green", capture_id=audit_id()) for _ in range(30)]
    for cid in ids[:29]:
        post(client, review(cid, "correct", "correct", source="audit", downbeat_ok=True))
    post(client, review(ids[29], "double", "correct", source="audit", downbeat_ok=True))
    assert client.get("/v1/status").json()["audit"] == {"n": 30, "wrong_green": 1}
    rep = export(app, out)
    assert rep.gold_greens_bpm == 30 and rep.gold_greens_key == 30
    code, text, verdict = accept_and_eval(out, capsys, force="test: one audited wrong green")
    assert code in (0, 1), text
    assert "gold greens 30, wrong 1" in text


def test_t87_relative_key_and_octave_count_wrong(client, app, out, capsys):
    a = seed(app, "green", capture_id=audit_id())
    b = seed(app, "green", capture_id=audit_id())
    post(client, review(a, "correct", "relative", source="audit"))
    post(client, review(b, "half", "correct", source="audit"))
    export(app, out)
    code, text, _ = accept_and_eval(out, capsys, force="test")
    assert "gold greens 2, wrong 2" in text


def test_key_names_canonical():
    for name in KEYS:
        assert Key(parse_key(name).tonic, parse_key(name).mode).name == name


def test_t08_bare_apply_downbeat_is_not_gold():
    r = rv.resolve(
        {"source": "apply", "bpm_verdict": "correct", "key_verdict": "correct", "downbeat_ok": True}, shown()
    )
    assert (r.bpm, r.key, r.downbeat_ok) == (None, None, None)


def test_review_b2_bare_apply_probes_export_no_gold(client, app, out):
    """Reviewer probe P2: apply + correct/correct + downbeat_ok, and apply + correct + the shown values."""
    a = seed(app, "green")
    post(client, review(a, "correct", "correct", source="apply", downbeat_ok=True))
    b = seed(app, "green")
    post(client, review(b, "correct", "correct", source="apply", true_bpm=120.01, true_key="D minor"))
    rep = export(app, out)
    assert rep.gold_rows == 0 and rep.gold_greens_bpm == 0 and read_csv(out / "labels.csv") == []


def test_apply_with_a_changed_value_is_gold(client, app, out):
    cid = seed(app, "octave")
    post(client, review(cid, "double", "correct", source="apply", downbeat_ok=True))
    export(app, out)
    g = read_csv(out / "labels.csv")[0]
    assert (g["source"], g["bpm_true"], g["key_true"], g["downbeat_ok"]) == ("apply", "171.4", "", "")


def test_repeats_one_gold_row_per_clip_dimension_value(client, app, out):
    """F14 may resend: identical answers (new ids, other sources) = one row per (clip, dimension, value)."""
    cid = seed(app, "octave")
    for src in ("needs_review", "needs_review", "label_page", "label_page"):
        post(client, review(cid, "double", "correct", source=src))
    rep = export(app, out)
    assert rep.gold_rows == 1 and not rep.conflicts
    g = read_csv(out / "labels.csv")
    assert [(x["bpm_true"], x["key_true"]) for x in g] == [("171.4", "D minor")]


def test_b3_changed_back_answer_is_stored_and_wins(client, app, out, clock_step):
    """double -> correct -> double: the third answer is a new review and export gives 171.4, not 85.7."""
    cid = seed(app, "octave")
    first = post(client, review(cid, "double", "skip")).json()["review_id"]
    clock_step()
    post(client, review(cid, "correct", "skip"))
    clock_step()
    third = post(client, review(cid, "double", "skip")).json()
    assert third["review_id"] != first and not third.get("duplicate")
    export(app, out)
    assert read_csv(out / "labels.csv")[0]["bpm_true"] == "171.4"


def test_b3_correct_after_reanalysis_exports_the_new_shown_value(client, app, out, clock_step):
    cid = seed(app, "octave")  # shown 85.7
    post(client, review(cid, "correct", "skip"))
    new = make_result("green", cid)  # re-analysis: shown 120.01
    with app.state.ctx.store.tx() as conn:
        conn.execute(
            "UPDATE captures SET result=?, level=? WHERE capture_id=?", (json.dumps(new), "green", cid)
        )
    clock_step()
    r = post(client, review(cid, "correct", "skip")).json()
    assert not r.get("duplicate")
    export(app, out)
    assert read_csv(out / "labels.csv")[0]["bpm_true"] == "120.01"


def test_b3_correct_exports_the_value_shown_at_review_time(client, app, out):
    cid = seed(app, "octave")
    post(client, review(cid, "correct", "skip"))
    new = make_result("green", cid)
    with app.state.ctx.store.tx() as conn:
        conn.execute(
            "UPDATE captures SET result=?, level=? WHERE capture_id=?", (json.dumps(new), "green", cid)
        )
    export(app, out)
    assert read_csv(out / "labels.csv")[0]["bpm_true"] == "85.7"

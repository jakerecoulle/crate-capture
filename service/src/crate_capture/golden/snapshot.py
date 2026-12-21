"""Snapshots: one JSON line per (clip, analyzer stamp) holding ``signals/1`` and the scoring context.

Row format (``snapshot/1``, documented in ``service/golden/README.md``)::

    {"schema": "snapshot/1", "clip_id": "...", "set": "gold" | "synthetic" | "secondary",
     "stamp": {"beat_this", "skey", "essentia", "segmenter", "signals_schema", "estimators_code"},
     "context": {"clip_len_s": float, "capture_id": str | null, "audio_sha256": str | null},
     "signals": {...signals/1...} | null,       # null = analysis failed (scored red ANALYSIS_FAILED)
     "truth": {"bpm": float | null, "key": str | null, ...}   # synthetic and secondary only
    }

History (ruling A19): a clip may have several rows, one per stamp; the gate scores the row whose stamp is
the pinned one. ``(clip_id, stamp)`` must be unique. Gold rows never carry truth: their labels live in
``labels.csv``.

Reading and writing are pure. ``extract_*`` load the real models and are refused when ``CRATE_CI=1``.
"""

from __future__ import annotations

import json
import math
import os
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SCHEMA = "snapshot/1"
SETS = ("gold", "synthetic", "secondary")
STAMP_KEYS = ("beat_this", "skey", "essentia", "segmenter", "signals_schema", "estimators_code")
SEGMENTER_NONE = "none"
"""Segmenter stamp while F7's segmenter does not exist, or when a whole file is analysed as one segment."""


class SnapshotError(ValueError):
    """A snapshot line is not a valid ``snapshot/1`` row (exit 2)."""


def stamp_key(stamp: dict[str, str]) -> str:
    return json.dumps(stamp, sort_keys=True, separators=(",", ":"))


@dataclass(frozen=True)
class Snapshot:
    clip_id: str
    set: str
    stamp: dict[str, str]
    signals: dict[str, Any] | None
    clip_len_s: float
    capture_id: str | None = None
    audio_sha256: str | None = None
    truth: dict[str, Any] = field(default_factory=dict)

    def as_row(self) -> dict[str, Any]:
        row: dict[str, Any] = {
            "schema": SCHEMA,
            "clip_id": self.clip_id,
            "set": self.set,
            "stamp": dict(self.stamp),
            "context": {
                "clip_len_s": self.clip_len_s,
                "capture_id": self.capture_id,
                "audio_sha256": self.audio_sha256,
            },
            "signals": self.signals,
        }
        if self.truth:
            row["truth"] = dict(self.truth)
        return row


def _str_or_none(v: Any, what: str, where: str) -> str | None:
    if v is None or isinstance(v, str):
        return v
    raise SnapshotError(f"{where}: {what} must be a string or null")


def from_row(row: Any, where: str = "snapshot") -> Snapshot:
    if not isinstance(row, dict) or row.get("schema") != SCHEMA:
        raise SnapshotError(f"{where}: not a {SCHEMA} row")
    cid, st, stamp, ctx = row.get("clip_id"), row.get("set"), row.get("stamp"), row.get("context")
    if not isinstance(cid, str) or not cid.strip():
        raise SnapshotError(f"{where}: clip_id missing")
    where = f"{where} ({cid})"
    if st not in SETS:
        raise SnapshotError(f"{where}: set must be one of {SETS}, got {st!r}")
    if not isinstance(stamp, dict) or not all(isinstance(v, str) for v in stamp.values()):
        raise SnapshotError(f"{where}: stamp must be an object of strings")
    if not isinstance(ctx, dict):
        raise SnapshotError(f"{where}: context must be an object")
    if "signals" not in row or not (row["signals"] is None or isinstance(row["signals"], dict)):
        raise SnapshotError(f"{where}: signals must be an object or null")
    clip_len = ctx.get("clip_len_s")
    if isinstance(clip_len, bool) or not isinstance(clip_len, int | float) or not math.isfinite(clip_len):
        raise SnapshotError(f"{where}: context.clip_len_s must be a finite number")
    truth = row.get("truth") or {}
    if not isinstance(truth, dict):
        raise SnapshotError(f"{where}: truth must be an object")
    if st == "gold" and truth:
        raise SnapshotError(f"{where}: gold rows take their labels from labels.csv, not inline truth")
    if st == "gold" and not isinstance(ctx.get("audio_sha256"), str):
        raise SnapshotError(f"{where}: gold rows need context.audio_sha256 (duplicate detection, A12)")
    return Snapshot(
        clip_id=cid,
        set=st,
        stamp=dict(stamp),
        signals=row["signals"],
        clip_len_s=float(clip_len),
        capture_id=_str_or_none(ctx.get("capture_id"), "context.capture_id", where),
        audio_sha256=_str_or_none(ctx.get("audio_sha256"), "context.audio_sha256", where),
        truth=dict(truth),
    )


def read_snapshots(path: str | Path, *, missing_ok: bool = False) -> list[Snapshot]:
    """Read a ``.jsonl`` file. Blank lines are skipped; a repeated ``(clip_id, stamp)`` is an error."""
    p = Path(path)
    if not p.is_file():
        if missing_ok:
            return []
        raise SnapshotError(f"{p}: not found")
    out: list[Snapshot] = []
    seen: set[tuple[str, str]] = set()
    for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            raise SnapshotError(f"{p.name}:{i}: {exc}") from exc
        s = from_row(row, f"{p.name}:{i}")
        k = (s.clip_id, stamp_key(s.stamp))
        if k in seen:
            raise SnapshotError(f"{p.name}:{i}: duplicate clip_id+stamp {s.clip_id!r}")
        seen.add(k)
        out.append(s)
    return out


def write_snapshots(path: str | Path, snaps: Iterable[Snapshot]) -> int:
    """Atomic (tmp + rename), sorted by (set, clip_id, stamp), compact JSON: byte-identical re-runs."""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    rows = sorted(snaps, key=lambda s: (s.set, s.clip_id, stamp_key(s.stamp)))
    tmp = p.with_name(p.name + ".part")
    with tmp.open("w", encoding="utf-8") as f:
        for s in rows:
            f.write(json.dumps(s.as_row(), sort_keys=True, separators=(",", ":")) + "\n")
    os.replace(tmp, p)
    return len(rows)


def merge_snapshots(existing: list[Snapshot], new: list[Snapshot]) -> list[Snapshot]:
    """Keep history (A19): a new row replaces only the row with the same clip id AND stamp."""
    by_key = {(s.clip_id, stamp_key(s.stamp)): s for s in existing}
    by_key.update({(s.clip_id, stamp_key(s.stamp)): s for s in new})
    return list(by_key.values())


# --------------------------------------------------------------------------------------------- stamps


def segmenter_version() -> str:
    try:  # F7 owns crate_capture.audio.segment; until it exists the harness analyses whole files
        from crate_capture.audio import segment  # type: ignore[attr-defined]
    except ImportError:
        return SEGMENTER_NONE
    return str(getattr(segment, "VERSION", SEGMENTER_NONE))


def estimators_code_hash() -> str:
    """sha256 over the estimator source (``estimators/**/*.py``), the ``[estimators]`` table of the packaged
    thresholds.toml and the model manifest (leader ruling B4). Any change makes every snapshot stale: CI never
    extracts, so this is the only way it can tell that committed signals no longer match the code."""
    import hashlib
    import tomllib

    from crate_capture import estimators
    from crate_capture.estimators import fetch
    from crate_capture.scoring.thresholds import default_path

    h = hashlib.sha256()
    root = Path(estimators.__file__).parent
    for f in sorted(root.rglob("*.py")):
        h.update(f.relative_to(root).as_posix().encode() + b"\0")
        h.update(f.read_bytes().replace(b"\r\n", b"\n") + b"\0")
    table = tomllib.loads(default_path().read_text(encoding="utf-8")).get("estimators", {})
    h.update(json.dumps(table, sort_keys=True, separators=(",", ":")).encode() + b"\0")
    h.update(fetch.manifest_path().read_bytes().replace(b"\r\n", b"\n"))
    return h.hexdigest()[:16]


def pinned_stamp() -> dict[str, str]:
    """The stamp the installed code writes (G1), from package versions, code constants and the model manifest.
    No weights are loaded and torch is not imported, so it is safe on CI."""
    from importlib.metadata import version

    from crate_capture.estimators import fetch
    from crate_capture.estimators.signals import SCHEMA as SIGNALS_SCHEMA
    from crate_capture.estimators.skey import SKEY_COMMIT

    sha = fetch.load_manifest()["beat_this_final0"].sha256
    return {
        "beat_this": f"{version('beat-this')}+final0.{sha[:8]}",
        "skey": SKEY_COMMIT,
        "essentia": _essentia_version(),
        "segmenter": segmenter_version(),
        "signals_schema": SIGNALS_SCHEMA,
        "estimators_code": estimators_code_hash(),
    }


def _essentia_version() -> str:
    """Same string as ``essentia.__version__`` without importing essentia (F4 stamps that value)."""
    from importlib.metadata import version

    v = version("essentia")  # e.g. 2.1b6.dev1389
    import re

    m = re.match(r"^(\d+)\.(\d+)b(\d+)(?:\.dev\d+)?$", v)
    return f"{m.group(1)}.{m.group(2)}-beta{m.group(3)}-dev" if m and ".dev" in v else v


# ----------------------------------------------------------------------------------- local extraction


def clean_capture_health() -> dict[str, Any]:
    """Health of a clean capture: no dropouts, rate unknown, a timeline present, one track.

    File-based snapshots assume this so the clip level reflects the analysis, not the absent capture
    timeline (``TIMELINE_MISSING`` would cap every file at yellow)."""
    return {
        "dropped_quanta": 0,
        "playback_rate": None,
        "timeline_present": True,
        "region_spans_tracks": False,
    }


def sha256_file(path: Path) -> str:
    import hashlib

    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def extract_file(
    path: Path,
    clip_id: str,
    set_: str,
    *,
    models: Any,
    truth: dict[str, Any] | None = None,
    t_meta: float | None = None,
    k_meta: str | None = None,
    any_format: bool = False,
) -> Snapshot:
    """Analyse one whole file as one segment (local only: ``models`` holds real weights)."""
    from crate_capture.audio.io import ANY_SNDFILE, WAV_ONLY, load_audio
    from crate_capture.estimators.signals import extract_signals

    refuse_on_ci()
    a = load_audio(path, formats=ANY_SNDFILE if any_format else WAV_ONLY)
    sig = extract_signals(
        a.samples, a.sr, models=models, health=clean_capture_health(), t_meta=t_meta, k_meta=k_meta
    )
    stamp = {
        **sig.pop("estimators", {}),
        "segmenter": SEGMENTER_NONE,
        "estimators_code": estimators_code_hash(),
    }
    return Snapshot(
        clip_id=clip_id,
        set=set_,
        stamp=stamp,
        signals=sig,
        clip_len_s=round(float(a.duration_s), 6),
        audio_sha256=sha256_file(path),
        truth=dict(truth or {}),
    )


def refuse_on_ci() -> None:
    """Extraction never runs on CI: CRATE_CI=1, GITHUB_ACTIONS=true or CI=true (generic CI marker)."""
    if (
        os.environ.get("CRATE_CI") == "1"
        or os.environ.get("GITHUB_ACTIONS") == "true"
        or os.environ.get("CI", "").lower() in ("true", "1")
    ):
        raise RuntimeError(
            "crate-golden snapshot runs the real models: refused on CI (CRATE_CI / GITHUB_ACTIONS / CI)"
        )


def synthetic_truth(fixture_json: Path) -> dict[str, Any]:
    t = json.loads(fixture_json.read_text())
    return {"bpm": t.get("true_bpm"), "key": t.get("true_key"), "note": t.get("note", "")}


def iter_synthetic(fx_dir: Path) -> Iterator[tuple[Path, str, dict[str, Any]]]:
    for wav in sorted(fx_dir.glob("*.wav")):
        yield wav, f"synthetic/{wav.stem}", synthetic_truth(wav.with_suffix(".json"))


def giantsteps_key_label(raw: str) -> str | None:
    """``keys_gs+`` label -> canonical key name; None when ambiguous (``X | Y``), ``other`` or unparsable.

    A mode flavour is dropped (``F minor dorian`` -> ``F minor``), as in the F4 bench."""
    from crate_capture.scoring.keys import parse_key

    raw = raw.strip()
    parts = raw.split()
    if not raw or "|" in raw or len(parts) < 2 or parts[1] not in ("major", "minor"):
        return None
    k = parse_key(" ".join(parts[:2]))
    return k.name if k else None


def iter_giantsteps(key_root: Path, tempo_root: Path | None) -> Iterator[tuple[Path, str, dict[str, Any]]]:
    """GiantSteps Key previews with truth. Read-only on the dataset.

    BPM truth: the GiantSteps Tempo v2 annotation when the track is in that set (``gs_tempo_v2``), else the
    Beatport listing (``beatport``, an integer for the whole track; noisier). ``meta_bpm``/``meta_key`` are
    Beatport's values, used by ``calibrate`` for the with-metadata scenario."""
    v2: dict[str, float] = {}
    if tempo_root is not None:
        for f in (tempo_root / "annotations_v2" / "tempo").glob("*.bpm"):
            try:
                v2[f.name.split(".")[0]] = float(f.read_text().split()[0])
            except (ValueError, IndexError):
                continue
    for mp3 in sorted((key_root / "audio").glob("*.mp3")):
        stem = mp3.name.removesuffix(".mp3")
        tid = stem.split()[0]
        lab = key_root / "keys_gs+" / f"{stem}.txt"
        raw = lab.read_text().strip() if lab.is_file() else ""
        meta: dict[str, Any] = {}
        mf = key_root / "meta" / f"{stem}.json"
        if mf.is_file():
            try:
                meta = json.loads(mf.read_text())
            except json.JSONDecodeError:
                meta = {}
        mb = meta.get("bpm")
        meta_bpm = float(mb) if isinstance(mb, int | float) and not isinstance(mb, bool) and mb > 0 else None
        if tid in v2:
            bpm, bsrc = v2[tid], "gs_tempo_v2"
        else:
            bpm, bsrc = (meta_bpm, "beatport") if meta_bpm else (None, None)
        genres = meta.get("genres") or [{}]
        truth = {
            "bpm": bpm,
            "bpm_source": bsrc,
            "key": giantsteps_key_label(raw),
            "key_raw": raw,
            "meta_bpm": meta_bpm,
            "meta_key": meta.get("key") if isinstance(meta.get("key"), str) else None,
            "genre": genres[0].get("name") if isinstance(genres[0], dict) else None,
        }
        yield mp3, f"giantsteps_key/{tid}", truth

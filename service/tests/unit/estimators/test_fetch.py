"""Model fetch: sha-verified, mirror fallback, no partials, idempotent (F4-M*). No network: fake opener."""

import hashlib
import io as pyio
import socket

import pytest

from crate_capture.estimators import fetch
from crate_capture.estimators.fetch import ModelError, ModelSpec

PAYLOAD = b"pretend checkpoint " * 1000
SHA = hashlib.sha256(PAYLOAD).hexdigest()


def spec(**kw):
    d = dict(
        name="m", file="m.ckpt", sha256=SHA, size=len(PAYLOAD),
        urls=("https://primary.example/m.ckpt", "https://mirror.example/m.ckpt"),
    )  # fmt: skip
    d.update(kw)
    return ModelSpec(**d)


class Opener:
    def __init__(self, responses):
        self.responses = responses  # url -> bytes | Exception
        self.calls = []

    def __call__(self, url):
        self.calls.append(url)
        r = self.responses.get(url, OSError("404"))
        if isinstance(r, Exception):
            raise r
        return pyio.BytesIO(r)


def test_manifest_valid():
    m = fetch.load_manifest()
    s = m["beat_this_final0"]
    assert len(s.sha256) == 64 and all(c in "0123456789abcdef" for c in s.sha256)
    assert s.urls and all(u.startswith("https://") for u in s.urls)
    assert s.file == "beat_this-final0.ckpt" and s.size > 0


@pytest.mark.parametrize(
    "body,msg",
    [
        ('[x]\nfile="a"\nsha256="ABC"\nurls=["https://a"]\n', "sha256"),
        (f'[x]\nfile="a"\nsha256="{SHA}"\nurls=["http://a"]\n', "https"),
        (f'[x]\nfile="../a"\nsha256="{SHA}"\nurls=["https://a"]\n', "plain file"),
    ],
)
def test_manifest_rejects_bad(tmp_path, body, msg):
    p = tmp_path / "manifest.toml"
    p.write_text(body)
    with pytest.raises(ModelError, match=msg):
        fetch.load_manifest(p)


def test_fetch_verifies_and_stores(tmp_path):
    op = Opener({"https://primary.example/m.ckpt": PAYLOAD})
    p = fetch.ensure_model(spec(), tmp_path, op, use_local=False)
    assert p == tmp_path / "m.ckpt" and p.read_bytes() == PAYLOAD
    assert list(tmp_path.iterdir()) == [p]


def test_tampered_primary_falls_to_mirror_and_never_keeps_bad(tmp_path):
    op = Opener({"https://primary.example/m.ckpt": b"evil" * 10, "https://mirror.example/m.ckpt": PAYLOAD})
    p = fetch.ensure_model(spec(), tmp_path, op, use_local=False)
    assert p.read_bytes() == PAYLOAD and op.calls == list(spec().urls)


def test_wrong_sha_everywhere_refuses_and_leaves_nothing(tmp_path):
    op = Opener({u: b"evil" for u in spec().urls})
    with pytest.raises(ModelError, match="sha256 mismatch"):
        fetch.ensure_model(spec(), tmp_path, op, use_local=False)
    assert list(tmp_path.iterdir()) == []


def test_primary_404_uses_mirror(tmp_path):
    op = Opener({"https://mirror.example/m.ckpt": PAYLOAD})
    assert fetch.ensure_model(spec(), tmp_path, op, use_local=False).is_file()


def test_both_fail_no_partial(tmp_path):
    op = Opener(
        {"https://primary.example/m.ckpt": TimeoutError("t"), "https://mirror.example/m.ckpt": OSError("x")}
    )
    with pytest.raises(ModelError, match="could not fetch"):
        fetch.ensure_model(spec(), tmp_path, op, use_local=False)
    assert list(tmp_path.iterdir()) == []


def test_truncated_download_rejected(tmp_path):
    op = Opener({u: PAYLOAD[:-100] for u in spec().urls})
    with pytest.raises(ModelError):
        fetch.ensure_model(spec(), tmp_path, op, use_local=False)
    assert not (tmp_path / "m.ckpt").exists()


def test_oversize_download_rejected(tmp_path):
    op = Opener({u: PAYLOAD + b"x" * 5000 for u in spec().urls})
    with pytest.raises(ModelError):
        fetch.ensure_model(spec(), tmp_path, op, use_local=False)


def test_disk_error_mid_write_cleans_partial(tmp_path, monkeypatch):
    real = fetch._stream_to

    def boom(part, src, s):
        part.write_bytes(b"half")
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(fetch, "_stream_to", boom)
    with pytest.raises(ModelError):
        fetch.ensure_model(spec(), tmp_path, Opener({u: PAYLOAD for u in spec().urls}), use_local=False)
    assert list(tmp_path.iterdir()) == []
    monkeypatch.setattr(fetch, "_stream_to", real)


def test_idempotent_no_redownload(tmp_path):
    (tmp_path / "m.ckpt").write_bytes(PAYLOAD)
    op = Opener({})
    fetch.ensure_model(spec(), tmp_path, op, use_local=False)
    assert op.calls == []


def test_corrupt_existing_file_refetched(tmp_path):
    flipped = bytearray(PAYLOAD)
    flipped[10] ^= 1
    (tmp_path / "m.ckpt").write_bytes(bytes(flipped))
    op = Opener({"https://primary.example/m.ckpt": PAYLOAD})
    assert fetch.ensure_model(spec(), tmp_path, op, use_local=False).read_bytes() == PAYLOAD
    assert op.calls == ["https://primary.example/m.ckpt"]


def test_local_candidate_used_before_network(tmp_path):
    src = tmp_path / "cache" / "m.ckpt"
    src.parent.mkdir()
    src.write_bytes(PAYLOAD)
    op = Opener({})
    p = fetch.ensure_model(spec(local_candidates=(str(src),)), tmp_path / "models", op)
    assert p.read_bytes() == PAYLOAD and op.calls == []


def test_verify_file(tmp_path):
    p = tmp_path / "m.ckpt"
    with pytest.raises(ModelError, match="missing"):
        fetch.verify_file(p, SHA)
    p.write_bytes(b"x")
    with pytest.raises(ModelError, match="mismatch"):
        fetch.verify_file(p, SHA)
    p.write_bytes(PAYLOAD)
    fetch.verify_file(p, SHA)


def test_beat_this_wrapper_never_downloads(tmp_path, monkeypatch):
    """F4-M07: a missing checkpoint is an error before beat_this can treat the path as a name."""
    import torch.hub

    def no_net(*a, **k):
        raise AssertionError("network download attempted")

    monkeypatch.setattr(torch.hub, "load_state_dict_from_url", no_net)
    monkeypatch.setattr(torch.hub, "download_url_to_file", no_net)
    monkeypatch.setattr(socket, "socket", no_net)
    from crate_capture.estimators.beat_this import BeatThis

    with pytest.raises(ModelError, match="missing"):
        BeatThis(tmp_path / "final0", SHA)
    (tmp_path / "final0").write_bytes(b"not it")
    with pytest.raises(ModelError, match="mismatch"):
        BeatThis(tmp_path / "final0", SHA)


def test_cli_exit_codes(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(fetch, "load_manifest", lambda: {"m": spec()})
    monkeypatch.setattr(fetch, "_default_opener", Opener({}))
    monkeypatch.setattr(fetch, "fetch_all", lambda d: (_ for _ in ()).throw(ModelError("nope")))
    assert fetch.main(["--models-dir", str(tmp_path)]) == 1
    assert capsys.readouterr().out == ""


def test_default_models_dir_env(monkeypatch, tmp_path):
    monkeypatch.setenv("CRATE_CAPTURE_MODELS_DIR", str(tmp_path))
    assert fetch.default_models_dir() == tmp_path

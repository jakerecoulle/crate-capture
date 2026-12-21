"""Fetch and verify model files listed in ``service/models/manifest.toml`` (story #18).

``fetch-models`` is the only code that touches the network. It writes a unique ``.<file>.*.part`` next to the
target, hashes while downloading, and renames only after the sha256 matches; a bad or partial
file is deleted, never loaded. Analysis calls ``verify_file`` and fails rather than downloading.

CLI: ``python -m crate_capture.estimators.fetch [--models-dir DIR]``. F6 maps
``crate-capture fetch-models`` to ``main()``.
"""

from __future__ import annotations

import argparse
import hashlib
import logging
import os
import re
import sys
import tempfile
import tomllib
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

log = logging.getLogger(__name__)

_REPO_MANIFEST = Path(__file__).resolve().parents[3] / "models" / "manifest.toml"
_PACKAGED_MANIFEST = Path(__file__).resolve().parents[1] / "_models" / "manifest.toml"
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
CHUNK = 1 << 20
TIMEOUT_S = 60


class ModelError(RuntimeError):
    """A model file is missing, corrupt, or could not be fetched."""


@dataclass(frozen=True)
class ModelSpec:
    name: str
    file: str
    sha256: str
    size: int | None
    urls: tuple[str, ...]
    local_candidates: tuple[str, ...] = ()
    version: str = ""


Opener = Callable[[str], BinaryIO]


def manifest_path() -> Path:
    env = os.environ.get("CRATE_CAPTURE_MANIFEST")
    for p in (Path(env) if env else None, _PACKAGED_MANIFEST, _REPO_MANIFEST):
        if p is not None and p.is_file():
            return p
    raise ModelError("models/manifest.toml not found (set CRATE_CAPTURE_MANIFEST)")


def load_manifest(path: Path | None = None) -> dict[str, ModelSpec]:
    data = tomllib.loads((path or manifest_path()).read_text())
    specs: dict[str, ModelSpec] = {}
    for name, d in data.items():
        sha = str(d["sha256"])
        urls = tuple(d.get("urls", ()))
        if not _SHA_RE.match(sha):
            raise ModelError(f"{name}: sha256 must be 64 lowercase hex")
        if not urls or any(not u.startswith("https://") for u in urls):
            raise ModelError(f"{name}: urls must be non-empty and https only")
        if "/" in d["file"] or d["file"].startswith("."):
            raise ModelError(f"{name}: file must be a plain file name")
        specs[name] = ModelSpec(
            name=name,
            file=d["file"],
            sha256=sha,
            size=d.get("size"),
            urls=urls,
            local_candidates=tuple(d.get("local_candidates", ())),
            version=d.get("version", ""),
        )
    return specs


def default_models_dir() -> Path:
    env = os.environ.get("CRATE_CAPTURE_MODELS_DIR")
    if env:
        return Path(env).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "crate-capture" / "models"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "crate-capture" / "models"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            h.update(chunk)
    return h.hexdigest()


def verify_file(path: Path, sha256: str) -> None:
    """Raise ``ModelError`` unless ``path`` exists and matches ``sha256``."""
    if not Path(path).is_file():
        raise ModelError(f"model file missing: {path}")
    got = sha256_file(Path(path))
    if got != sha256:
        raise ModelError(f"sha256 mismatch for {path}: got {got[:12]}…, want {sha256[:12]}…")


def model_path(spec: ModelSpec, models_dir: Path | None = None) -> Path:
    return (models_dir or default_models_dir()) / spec.file


def _default_opener(url: str) -> BinaryIO:
    req = urllib.request.Request(url, headers={"User-Agent": "crate-capture-fetch"})
    return urllib.request.urlopen(req, timeout=TIMEOUT_S)  # noqa: S310 (https only, checked)


def _candidates(spec: ModelSpec) -> list[Path]:
    out = [Path(c).expanduser() for c in spec.local_candidates]
    torch_home = os.environ.get("TORCH_HOME")
    if torch_home:
        name = Path(spec.local_candidates[0]).name if spec.local_candidates else spec.file
        out.append(Path(torch_home) / "hub" / "checkpoints" / name)
    return out


def _stream_to(part: Path, src: BinaryIO, spec: ModelSpec) -> str:
    h = hashlib.sha256()
    n = 0
    with open(part, "wb") as f:
        while chunk := src.read(CHUNK):
            f.write(chunk)
            h.update(chunk)
            n += len(chunk)
            if spec.size is not None and n > spec.size:
                raise ModelError(f"{spec.name}: download larger than the manifest size {spec.size}")
    return h.hexdigest()


def ensure_model(
    spec: ModelSpec,
    models_dir: Path | None = None,
    opener: Opener = _default_opener,
    use_local: bool = True,
) -> Path:
    """Make ``models_dir/<file>`` exist with the manifest sha. Idempotent; never leaves a partial.

    Order: existing valid file -> local candidate copies -> each url in order.
    """
    target = model_path(spec, models_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_file():
        if sha256_file(target) == spec.sha256:
            return target
        log.warning("model file corrupt; re-fetching", extra={"path": str(target)})
        target.unlink()
    errors: list[str] = []

    sources: list[tuple[str, Callable[[], BinaryIO]]] = []
    if use_local:
        for c in _candidates(spec):
            if c.is_file():
                sources.append((str(c), lambda c=c: open(c, "rb")))  # noqa: SIM115
    sources += [(u, lambda u=u: opener(u)) for u in spec.urls]

    for label, open_src in sources:
        # unique part file: two concurrent fetch-models runs never truncate each other's download
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".part")
        os.close(fd)
        part = Path(tmp)
        try:
            with open_src() as src:
                digest = _stream_to(part, src, spec)
            if digest != spec.sha256:
                raise ModelError(f"sha256 mismatch from {label}: got {digest[:12]}…")
            os.replace(part, target)
            log.info("model ready", extra={"model": spec.name, "source": label})
            return target
        except Exception as e:  # network, disk full, mismatch: try the next source
            errors.append(f"{label}: {e}")
            log.warning("model source failed", extra={"model": spec.name, "source": label, "error": str(e)})
        finally:
            part.unlink(missing_ok=True)
    raise ModelError(f"could not fetch {spec.name}: " + " | ".join(errors))


def fetch_all(models_dir: Path | None = None, opener: Opener = _default_opener) -> dict[str, Path]:
    return {name: ensure_model(spec, models_dir, opener) for name, spec in load_manifest().items()}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="crate-capture fetch-models", description=__doc__.splitlines()[0])
    ap.add_argument("--models-dir", type=Path, default=None)
    args = ap.parse_args(argv)
    try:
        paths = fetch_all(args.models_dir)
    except ModelError as e:
        print(f"fetch-models: {e}", file=sys.stderr)
        return 1
    for name, p in paths.items():
        print(f"{name}: {p}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

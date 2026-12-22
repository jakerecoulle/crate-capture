"""Fail if SQLite state (*.db, *.sqlite, *.sqlite3) or a stray pytest home exists under service/.

Checks both tracked files and the working tree (untracked and ignored too), so it catches a test that wrote
state into the repo during the CI run, not only state that was committed (F12 review B1).

    python3 scripts/ci/no_stray_state.py [root]       # root defaults to the repo root
    python3 scripts/ci/no_stray_state.py --self-test
"""

from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

SUFFIXES = (".db", ".sqlite", ".sqlite3")
SKIP_DIRS = {".venv", "node_modules", ".git", ".pytest_cache", ".ruff_cache", ".hypothesis", "__pycache__"}


def _bad(rel: str) -> bool:
    return rel.endswith(SUFFIXES) or "<pytest_fixture" in rel


def stray(root: Path) -> list[str]:
    svc = root / "service"
    found: set[str] = set()
    try:
        out = subprocess.run(
            ["git", "ls-files", "-z", "--", "service"], cwd=root, capture_output=True, check=True
        ).stdout.decode()
        found |= {p for p in out.split("\0") if p and _bad(p)}
    except (OSError, subprocess.CalledProcessError):
        pass  # not a git checkout (self-test): the walk below still runs
    if svc.is_dir():
        stack = [svc]
        while stack:
            d = stack.pop()
            for p in d.iterdir():
                rel = p.relative_to(root).as_posix()
                if p.is_dir() and not p.is_symlink():
                    if p.name in SKIP_DIRS:
                        continue
                    if "<pytest_fixture" in p.name:
                        found.add(rel + "/")
                        continue
                    stack.append(p)
                elif _bad(rel):
                    found.add(rel)
    return sorted(found)


def self_test() -> None:
    with tempfile.TemporaryDirectory() as t:
        root = Path(t)
        (root / "service" / "src").mkdir(parents=True)
        (root / "service" / "src" / "ok.py").write_text("")
        (root / "service" / ".venv" / "lib").mkdir(parents=True)
        (root / "service" / ".venv" / "lib" / "x.sqlite").write_text("")  # dependency data: ignored
        assert stray(root) == [], stray(root)
        (root / "service" / "state.sqlite").write_text("")
        (root / "service" / "<pytest_fixture(<function home>)>").mkdir()
        (root / "service" / "a" / "b").mkdir(parents=True)
        (root / "service" / "a" / "b" / "c.db").write_text("")
        got = stray(root)
        assert got == ["service/<pytest_fixture(<function home>)>/", "service/a/b/c.db", "service/state.sqlite"], got
    print("no_stray_state self-test ok")


def main() -> int:
    if sys.argv[1:] == ["--self-test"]:
        self_test()
        return 0
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]
    bad = stray(root)
    for p in bad:
        print(f"::error file={p}::stray test state under service/: {p}")
    if bad:
        print(f"{len(bad)} stray state file(s) under service/ (SQLite DBs or pytest homes): remove them")
        return 1
    print("no stray state under service/")
    return 0


if __name__ == "__main__":
    sys.exit(main())

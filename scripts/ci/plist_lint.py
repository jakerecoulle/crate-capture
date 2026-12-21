"""Lint the launchd plist template (F1; the template itself is F15's).

Renders `${VAR}` / `$VAR` / `{{VAR}}` placeholders with dummy absolute paths, parses with
plistlib, and checks the keys launchd needs. `--self-test` proves the linter rejects bad input.
Usage: plist_lint.py [--self-test] [TEMPLATE ...]
"""

import plistlib
import re
import sys
from pathlib import Path

DEFAULT = Path("scripts/launchd/com.cratecapture.service.plist.tmpl")
FIXTURES = Path(__file__).parent / "fixtures" / "plist"
PLACEHOLDER = re.compile(r"\$\{(\w+)\}|\$(\w+)|\{\{\s*(\w+)\s*\}\}")


def render(text: str) -> str:
    def sub(m: re.Match) -> str:
        name = next(g for g in m.groups() if g)
        return "/tmp/ci-home" if name.upper() == "HOME" else f"/tmp/ci-{name.lower()}"

    return PLACEHOLDER.sub(sub, text)


def problems(path: Path) -> list[str]:
    try:
        data = plistlib.loads(render(path.read_text()).encode())
    except Exception as e:  # noqa: BLE001 - any parse error is a lint failure
        return [f"parse error: {e}"]
    out = []
    if not isinstance(data, dict):
        return ["top level is not a dict"]
    if not isinstance(data.get("Label"), str) or not data["Label"]:
        out.append("missing Label")
    args = data.get("ProgramArguments")
    if not (isinstance(args, list) and args and all(isinstance(a, str) for a in args)):
        out.append("ProgramArguments must be a non-empty list of strings")
    return out


def self_test() -> int:
    failed = 0
    for f in sorted(FIXTURES.glob("*.tmpl")):
        expect_ok = f.name.startswith("good")
        got = problems(f)
        ok = (not got) == expect_ok
        print(f"self-test {'ok  ' if ok else 'FAIL'} {f.name}: {got or 'valid'}")
        failed += not ok
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    if argv and argv[0] == "--self-test":
        return self_test()
    paths = [Path(a) for a in argv] or [DEFAULT]
    rc = 0
    for p in paths:
        if not p.exists():
            print(f"::notice::{p} not found (F15 adds it); only the self-test ran")
            continue
        got = problems(p)
        for msg in got:
            print(f"::error file={p}::{msg}")
        print(f"{p}: {'FAIL' if got else 'ok'}")
        rc |= bool(got)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

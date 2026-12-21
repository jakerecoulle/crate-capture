"""Deliberate-failure tests for ci_ok.verdict (runs in the ci-ok job before the real verdict)."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from ci_ok import ALWAYS, EXPECT_KEY, sign_off_notes, verdict  # noqa: E402


def needs(**results: str) -> dict:
    base = {job: {"result": "success"} for job in ["changes", *EXPECT_KEY, *ALWAYS]}
    base.update({k.replace("_", "-"): {"result": v} for k, v in results.items()})
    return base


ALL = {key: "true" for key in EXPECT_KEY.values()}
NONE = {key: "false" for key in EXPECT_KEY.values()}
ALL_SKIPPED = needs(**{j.replace("-", "_"): "skipped" for j in EXPECT_KEY})  # golden still ran

CASES = [
    ("all green", needs(), ALL, True),
    ("docs-only: all skipped, none expected", ALL_SKIPPED, NONE, True),
    ("expected device skipped", needs(device="skipped"), ALL, False),
    ("expected capture-e2e skipped", needs(capture_e2e="skipped"), ALL, False),
    ("service failure", needs(service="failure"), ALL, False),
    ("extension cancelled", needs(extension="cancelled"), ALL, False),
    ("changes failed", needs(changes="failure"), ALL, False),
    ("job missing from needs", {k: v for k, v in needs().items() if k != "device"}, ALL, False),
    ("golden skipped (docs-only PR)", needs(golden="skipped"), NONE, False),
    ("golden failure", needs(golden="failure"), NONE, False),
    ("golden missing from needs", {k: v for k, v in needs().items() if k != "golden"}, NONE, False),
]


def main() -> int:
    bad = 0
    for name, exp, want in (
        ("BASELINE.sha256 changed: sign-off flagged", {"golden_baseline": "true"}, 1),
        ("BASELINE.sha256 unchanged: no flag", {"golden_baseline": "false"}, 0),
    ):
        ok = len(sign_off_notes(exp)) == want
        bad += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name}")
    for name, n, e, want_pass in CASES:
        got_pass = not verdict(n, e)
        ok = got_pass == want_pass
        bad += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {'pass' if got_pass else 'fail'}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())

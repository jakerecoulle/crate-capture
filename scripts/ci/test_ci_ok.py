"""Deliberate-failure tests for ci_ok.verdict (runs in the ci-ok job before the real verdict)."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import json  # noqa: E402
import os  # noqa: E402
import tempfile  # noqa: E402

from ci_ok import ALWAYS, EXPECT_KEY, load_event, sign_off_problems, verdict  # noqa: E402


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
    def pr(*labels: str) -> dict:
        return {"pull_request": {"number": 1, "labels": [{"name": n} for n in labels]}}

    changed, same = {"golden_corpus": "true"}, {"golden_corpus": "false"}
    push = {"ref": "refs/heads/main", "commits": []}
    for name, exp, event, want_fail in (
        ("corpus changed, PR without label: fail", changed, pr(), True),
        ("corpus changed, PR with other label: fail", changed, pr("bug"), True),
        ("corpus changed, PR with golden-signoff: pass", changed, pr("golden-signoff"), False),
        ("corpus unchanged, PR without label: pass", same, pr(), False),
        ("push to main (golden job compares HEAD^): no label check", changed, push, False),
    ):
        # through a real event file, as on the runner
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(event, f)
        os.environ["GITHUB_EVENT_PATH"] = f.name
        got_fail = bool(sign_off_problems(exp, load_event()))
        os.unlink(f.name)
        ok = got_fail == want_fail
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

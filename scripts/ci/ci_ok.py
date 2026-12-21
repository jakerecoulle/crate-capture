"""Aggregate CI verdict: the only required check (F1, test plan B04/B05, review major 2).

$NEEDS is `toJSON(needs)`; $EXPECTED is `toJSON(needs.changes.outputs)` (which jobs must run).
Pass when `changes` succeeded and every job is `success`, or `skipped` while not expected.
`failure`, `cancelled`, and `skipped` for an expected job fail.
"""

import json
import os
import sys

# job name -> key in the `changes` outputs
EXPECT_KEY = {
    "service": "service",
    "contracts": "contracts",
    "extension": "extension",
    "capture-e2e": "e2e",
    "device": "device",
    "plist-lint": "plist",
}
# Jobs with no path filter that must always run and pass (F11 golden gate, ruling A20 / review S3):
# "skipped" fails, and dropping one from ci-ok's needs fails.
ALWAYS = ("golden",)


def verdict(needs: dict, expected: dict) -> list[str]:
    problems = []
    changes = needs.get("changes", {}).get("result", "missing")
    if changes != "success":
        problems.append(f"changes: {changes} (must be success)")
    for job, info in sorted(needs.items()):
        if job == "changes":
            continue
        result = info.get("result")
        must_run = job in ALWAYS or expected.get(EXPECT_KEY.get(job, job)) == "true"
        if result == "success":
            continue
        if result == "skipped" and not must_run:
            continue
        reason = "skipped but its component changed (must run)" if result == "skipped" else result
        problems.append(f"{job}: {reason}")
    for job in (*EXPECT_KEY, *ALWAYS):
        if job not in needs:
            problems.append(f"{job}: missing from ci-ok needs")
    return problems


def main() -> int:
    needs = json.loads(os.environ["NEEDS"])
    expected = json.loads(os.environ.get("EXPECTED") or "{}")
    for job, info in sorted(needs.items()):
        key = EXPECT_KEY.get(job)
        print(f"{job:12} {info.get('result'):10} expected={expected.get(key, '-') if key else '-'}")
    problems = verdict(needs, expected)
    for p in problems:
        print(f"::error::{p}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())

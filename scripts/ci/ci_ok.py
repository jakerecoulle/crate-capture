"""Aggregate CI verdict: the only required check (F1, test plan B04/B05).

Reads the JSON of `needs` from $NEEDS. Pass when the `changes` job succeeded and every other
job is `success` or `skipped` (path-filtered out). `failure` and `cancelled` fail.
"""

import json
import os
import sys

OK = {"success", "skipped"}


def verdict(needs: dict) -> list[str]:
    problems = []
    if needs.get("changes", {}).get("result") != "success":
        problems.append(f"changes: {needs.get('changes', {}).get('result', 'missing')} (must be success)")
    for job, info in sorted(needs.items()):
        result = info.get("result")
        if job != "changes" and result not in OK:
            problems.append(f"{job}: {result}")
    return problems


def main() -> int:
    needs = json.loads(os.environ["NEEDS"])
    for job, info in sorted(needs.items()):
        print(f"{job:12} {info.get('result')}")
    problems = verdict(needs)
    for p in problems:
        print(f"::error::{p}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())

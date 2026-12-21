"""Regenerate ``known_wrong.jsonl``, ``known_wrong_labels.csv`` and ``known_wrong_baseline.json``.

Run when the pinned stamp changes (G1 would otherwise fail the mutation run for the wrong reason):

    cd service && uv run --frozen python -m tests.golden.make_known_wrong
"""

from __future__ import annotations

import csv
import io
from pathlib import Path

from crate_capture.golden import labels as lb
from crate_capture.golden.snapshot import pinned_stamp, write_snapshots
from tests.golden.crafted import known_wrong

HERE = Path(__file__).parent


def main() -> None:
    stamp = pinned_stamp()
    rows = known_wrong(stamp)
    write_snapshots(HERE / "known_wrong.jsonl", [s for s, _ in rows])
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=lb.LABEL_COLUMNS, lineterminator="\n")
    w.writeheader()
    for _, lab in sorted(rows, key=lambda r: r[0].clip_id):
        w.writerow(lab)
    (HERE / "known_wrong_labels.csv").write_text(buf.getvalue())
    lb.write_baseline(
        HERE / "known_wrong_baseline.json",
        {
            "stamp": stamp,
            "thresholds_version": "none",
            "clips": {},
            "wrong_green": [],
            "accuracy": {},
            "changes": [],
        },
    )
    print(f"{len(rows)} known-wrong clips")


if __name__ == "__main__":
    main()

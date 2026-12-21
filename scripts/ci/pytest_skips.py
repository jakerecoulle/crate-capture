"""Fail when a pytest JUnit report has more skips than allowed (F1 test plan J05).

A mass skip (missing import, wrong marker) must not turn the service job green.
Usage: pytest_skips.py REPORT.xml MAX_SKIPS
"""

import sys
import xml.etree.ElementTree as ET


def count(path: str) -> tuple[int, int]:
    root = ET.parse(path).getroot()
    suites = [root] if root.tag == "testsuite" else root.findall("testsuite")
    tests = sum(int(s.get("tests", 0)) for s in suites)
    skipped = sum(int(s.get("skipped", 0)) for s in suites)
    return tests, skipped


def main() -> int:
    path, limit = sys.argv[1], int(sys.argv[2])
    tests, skipped = count(path)
    print(f"pytest: {tests} tests, {skipped} skipped (limit {limit})")
    if tests == 0:
        print("::error::pytest collected 0 tests")
        return 1
    if skipped > limit:
        print(f"::error::{skipped} skipped tests > limit {limit}; raise PYTEST_MAX_SKIPS if intended")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Load and validate the shared JSON Schemas in ``contracts/schemas`` (spec §3).

Schemas are the single source of truth for every message between the extension, the
service and the device. Types elsewhere are hand-written; this module only validates.

Lookup order for the schema folder:
1. ``$CRATE_CAPTURE_CONTRACTS`` (tests, tools);
2. the copy packaged inside the wheel (``crate_capture/_schemas``), used by release installs;
3. the repo's ``contracts/schemas`` (editable/dev installs).
"""

from __future__ import annotations

import json
import os
from functools import cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

SCHEMAS: tuple[str, ...] = (
    "capture-meta",
    "capture",
    "result",
    "signals",
    "event",
    "ack",
    "analyze-request",
    "review",
    "error",
    "status",
)
"""Message schemas. ``common`` holds shared ``$defs`` only and is not a message type."""

_ID_BASE = "https://crate-capture.local/schemas/"
_PACKAGED = Path(__file__).parent / "_schemas"
_REPO = Path(__file__).resolve().parents[3] / "contracts" / "schemas"


class ContractError(ValueError):
    """An instance does not match its schema. ``errors`` lists every violation."""

    def __init__(self, name: str, errors: list[str]):
        self.name = name
        self.errors = errors
        super().__init__(f"{name}: " + "; ".join(errors))


def schemas_dir() -> Path:
    env = os.environ.get("CRATE_CAPTURE_CONTRACTS")
    for candidate in (Path(env) if env else None, _PACKAGED, _REPO):
        if candidate is not None and (candidate / "common.v1.json").is_file():
            return candidate
    raise FileNotFoundError("contracts/schemas not found (set CRATE_CAPTURE_CONTRACTS)")


def _filename(name: str, version: int) -> str:
    return f"{name}.v{version}.json"


@cache
def _registry(folder: Path) -> Registry:
    resources = []
    for path in sorted(folder.glob("*.v*.json")):
        resources.append((_ID_BASE + path.name, Resource.from_contents(json.loads(path.read_text()))))
    return Registry().with_resources(resources)


def load_schema(name: str, version: int = 1) -> dict[str, Any]:
    if name not in SCHEMAS and name != "common":
        raise KeyError(f"unknown schema {name!r}")
    path = schemas_dir() / _filename(name, version)
    if not path.is_file():
        raise KeyError(f"schema {name!r} has no version {version}")
    return json.loads(path.read_text())


@cache
def _validator(folder: Path, name: str, version: int) -> Draft202012Validator:
    schema = load_schema(name, version)
    return Draft202012Validator(schema, registry=_registry(folder))


def validator(name: str, version: int = 1) -> Draft202012Validator:
    return _validator(schemas_dir(), name, version)


def errors(name: str, instance: Any, version: int = 1) -> list[str]:
    """Every violation as ``"<json path>: <message>"``; empty when valid."""
    found = sorted(validator(name, version).iter_errors(instance), key=lambda e: list(e.absolute_path))
    return [f"{e.json_path}: {e.message}" for e in found]


def validate(name: str, instance: Any, version: int = 1) -> None:
    """Raise :class:`ContractError` if ``instance`` does not match ``name`` v``version``."""
    problems = errors(name, instance, version)
    if problems:
        raise ContractError(name, problems)

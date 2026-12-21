"""Every valid example validates, every invalid one fails (spec §3, F0 acceptance)."""

import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from crate_capture import contracts

EXAMPLES = Path(__file__).resolve().parents[3] / "contracts" / "examples"


def _cases(kind: str) -> list[Path]:
    return sorted((EXAMPLES / kind).glob("*.json"))


def _schema_of(path: Path) -> str:
    return path.name.split(".", 1)[0]


def _load(path: Path):
    return json.loads(path.read_text())


@pytest.mark.parametrize("path", _cases("valid"), ids=lambda p: p.stem)
def test_valid_example_passes(path):
    assert contracts.errors(_schema_of(path), _load(path)) == []


@pytest.mark.parametrize("path", _cases("invalid"), ids=lambda p: p.stem)
def test_invalid_example_fails(path):
    with pytest.raises(contracts.ContractError) as info:
        contracts.validate(_schema_of(path), _load(path))
    # each invalid example breaks exactly one rule, so it cannot pass "by accident"
    assert len(info.value.errors) == 1, info.value.errors


@pytest.mark.parametrize("name", contracts.SCHEMAS)
def test_every_schema_has_valid_and_invalid_examples(name):
    assert any(_schema_of(p) == name for p in _cases("valid")), f"no valid example for {name}"
    assert any(_schema_of(p) == name for p in _cases("invalid")), f"no invalid example for {name}"


def test_example_names_map_to_known_schemas():
    for path in _cases("valid") + _cases("invalid"):
        assert _schema_of(path) in contracts.SCHEMAS, path.name


@pytest.mark.parametrize("name", [*contracts.SCHEMAS, "common"])
def test_schema_is_valid_draft_2020_12_and_id_matches_file(name):
    schema = contracts.load_schema(name)
    Draft202012Validator.check_schema(schema)
    assert schema["$id"].endswith(f"/{name}.v1.json")


def test_every_schema_file_is_registered():
    files = {p.name.split(".")[0] for p in contracts.schemas_dir().glob("*.v1.json")}
    assert files == {*contracts.SCHEMAS, "common"}


def test_unknown_schema_and_version_raise():
    with pytest.raises(KeyError):
        contracts.load_schema("nope")
    with pytest.raises(KeyError):
        contracts.load_schema("result", version=9)


def test_unknown_fields_are_ignored_by_readers():
    meta = _load(EXAMPLES / "valid" / "capture-meta.samplette.json")
    meta = copy.deepcopy(meta)
    meta["audio"]["future"] = True
    meta["timeline"][0]["future"] = "x"
    contracts.validate("capture-meta", meta)


def test_env_override(tmp_path, monkeypatch):
    for p in contracts.schemas_dir().glob("*.json"):
        (tmp_path / p.name).write_text(p.read_text())
    monkeypatch.setenv("CRATE_CAPTURE_CONTRACTS", str(tmp_path))
    assert contracts.schemas_dir() == tmp_path
    contracts.validate("error", {"error": {"code": "XX", "message": "", "retryable": True}})

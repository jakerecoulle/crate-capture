# crate-capture top-level tasks. Python always via uv + Python 3.12 (never the system python3).
SHELL := /bin/bash
UV    ?= uv
SVC   := service

.PHONY: help install lock lock-check test test-contract lint format dev golden smoke m1 fixtures

help:
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

install: ## Create service/.venv exactly from uv.lock
	cd $(SVC) && $(UV) sync --frozen

lock: ## Re-resolve service/uv.lock after editing pyproject.toml
	cd $(SVC) && $(UV) lock

lock-check: ## Fail if uv.lock is out of date with pyproject.toml
	cd $(SVC) && $(UV) lock --check

test-contract: ## Contract schemas + examples + vendored S-KEY
	cd $(SVC) && $(UV) run --frozen pytest -q tests/contract

test: ## Service unit + contract tests (no slow, no mac-only)
	cd $(SVC) && $(UV) run --frozen pytest -q -m "not slow and not mac"

lint: ## ruff check + format check
	cd $(SVC) && $(UV) run --frozen ruff check . && $(UV) run --frozen ruff format --check .

format: ## ruff format
	cd $(SVC) && $(UV) run --frozen ruff format .

golden: ## Golden gate G1-G7 on committed snapshots (F11; no audio, no weights)
	cd $(SVC) && CRATE_CI=1 $(UV) run --frozen crate-golden eval

# Owned by later features; they replace these stubs.
dev smoke m1 fixtures:
	@echo "make $@: not implemented yet (see .team/design/implementation.md §6)"; exit 1

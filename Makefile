# crate-capture v2 tasks. Needs Node >= 22.12 (and python3 >= 3.9 only to rebuild the committed .amxd).
# Setup never writes outside this repo: the human drags the device into Live (SETUP.md).
SHELL := /bin/bash
NODE  ?= node
EXT   := extension
DEV   := device

.PHONY: help release release-check setup doctor doctor-offline build extension device test test-device test-extension e2e cloud cloud-test cloud-e2e phone phone-test mac-capture mac-test

help:
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-15s %s\n", $$1, $$2}'

setup: ## Check Node, build the extension and the .amxd, print what the human does next (RELAY_URL=https://… or off overrides the phone relay)
	@$(NODE) -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a==22&&b<12)) { console.error("FAIL node: Node "+process.versions.node+" is too old; install Node 22.12 or newer (brew install node)"); process.exit(1) }'
	@if [ -n "$(RELAY_URL)" ]; then $(NODE) scripts/setup/relay_url.mjs "$(RELAY_URL)"; fi
	@$(MAKE) --no-print-directory build
	@$(NODE) -e 'import("./scripts/setup/lib.mjs").then((m) => console.log(m.nextSteps()))'

release: extension ## Build dist/CrateCapture-<version>.zip + .sha256 (VERSION=x.y.z; MAC_APP="mac/build/Mac Capture.app" adds the helper)
	$(NODE) scripts/release/build.mjs --skip-extension-build $(if $(VERSION),--version $(VERSION)) $(if $(MAC_APP),--mac-app "$(MAC_APP)")

release-check: ## Unzip the release zip in a temp dir, quarantine it, run the device from it (port 47909, fake Live)
	$(NODE) scripts/release/check_zip.mjs $(if $(ZIP),$(ZIP))

doctor: ## Check the install, including the device answering on 127.0.0.1:47823 (Live open)
	@$(NODE) scripts/setup/doctor.mjs

doctor-offline: ## Same checks without Live (skips the port check)
	@$(NODE) scripts/setup/doctor.mjs --skip-live

build: extension device ## Build the extension and the device

extension: ## npm ci + wxt build -> extension/.output/chrome-mv3
	cd $(EXT) && npm ci --no-audit --no-fund && npx wxt build

device: ## Rebuild device/CrateCapture.amxd + device/lom.js (python3; else keep the committed files)
	@# /usr/bin/python3 without the Command Line Tools is a stub that opens an install dialog: skip it.
	@if command -v python3 >/dev/null \
	  && ! { [[ "$$(command -v python3)" == /usr/bin/python3 && "$$(uname)" == Darwin ]] && ! xcode-select -p >/dev/null 2>&1; } \
	  && python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then \
	  python3 $(DEV)/tools/device_patcher.py build; \
	else \
	  echo "python3 >= 3.9 not found: using the committed device/CrateCapture.amxd"; \
	fi

test: test-device test-extension ## Node tests (device + setup scripts) and extension vitest

test-device: ## node --test over device/test/**/*.test.mjs and scripts/**/*.test.mjs
	$(NODE) --test $$(find $(DEV)/test scripts -name '*.test.mjs' -type f | sort)

test-extension: ## Extension vitest (run make extension once first for node_modules)
	cd $(EXT) && npx vitest run

e2e: ## Extension e2e: headless Chromium, muted, against the fake device (ports 47893-47911)
	cd $(EXT) && npm run e2e

cloud: ## npm ci for the relay Worker (cloud/)
	cd cloud && npm ci --no-audit --no-fund

cloud-test: ## Relay unit tests (vitest in workerd) + reference crypto tests; run make cloud once first
	cd cloud && npm test && node --test test/e2e-crypto.test.mjs

cloud-e2e: ## Relay end to end: wrangler dev on 127.0.0.1:47905 + a Node device and phone
	cd cloud && npm run e2e

phone: ## Phone PWA: npm ci + vite build -> phone/dist (served by the cloud Worker)
	cd phone && npm ci --no-audit --no-fund && npm run build

phone-test: ## Phone PWA: typecheck, vitest, then Playwright (mobile Chromium, muted, fake mic/camera) on the fake relay :47910
	cd phone && npm ci --no-audit --no-fund && npx tsc --noEmit && npx vitest run && npm run e2e

# Mac Capture (#203, docs/mac-capture.md): macOS 13+, Swift 5.9+. The build works with the Command Line Tools or
# Xcode; the tests need Xcode (the Command Line Tools have no test frameworks). build-app.sh picks Xcode itself.
MAC_DEV := $(shell test "$$(xcode-select -p 2>/dev/null)" = /Library/Developer/CommandLineTools && test -d /Applications/Xcode.app && echo /Applications/Xcode.app/Contents/Developer)

mac-capture: ## Build "mac/build/Mac Capture.app" (ad-hoc signed, no quarantine): drag it to Applications
	mac/scripts/build-app.sh $(if $(VERSION),--version $(VERSION))

mac-test: ## Mac Capture unit tests (swift test; one test runs the fake device on port 47903, silent)
	cd mac && $(if $(MAC_DEV),DEVELOPER_DIR=$(MAC_DEV)) swift test

#!/usr/bin/env bash
# F1 (#6, #83): require the aggregate `ci-ok` check before merging into main.
#
#   scripts/ci/branch_protection.sh            probe only (read-only): is protection available, what is set
#   scripts/ci/branch_protection.sh --apply    set protection, then read it back and compare
#
# Only `ci-ok` is required: path-filtered jobs report "skipped" to ci-ok instead of leaving a
# required check "Expected" forever (test plan B04).
# Settings applied: required check ci-ok (strict=false), 0 approvals (solo owner can merge),
# admins not enforced (owner can bypass in an emergency), no force-push, no deletion.
# Token: `gh auth login` with the `repo` scope; --apply needs admin on the repo.
# Exit codes: 0 ok, 1 error / readback mismatch, 2 usage, 3 protection unavailable on this plan.
set -euo pipefail

BRANCH="${BRANCH:-main}"
CHECK="ci-ok"
MODE="probe"

case "${1:-}" in
  "") ;;
  --apply) MODE="apply" ;;
  -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
  *) echo "usage: $0 [--apply]" >&2; exit 2 ;;
esac

command -v gh >/dev/null || { echo "gh CLI not found" >&2; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "gh is not authenticated: run 'gh auth login'" >&2; exit 1; }
REPO="${REPO:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
URL="repos/${REPO}/branches/${BRANCH}/protection"

fallback() {
  cat >&2 <<MSG
Branch protection is NOT available for ${REPO} on this GitHub plan:
  $1
Fallback in force (merge gate without GitHub enforcement):
  - CI still runs on every PR; the aggregate check is '${CHECK}'.
  - Leader's merge rule: never merge a PR whose '${CHECK}' is not green (gh pr checks <n>).
  - Options to get enforcement (need the user): GitHub Pro, or making the repo public.
MSG
}

# GET returns 404 "Branch not protected" when nothing is set and 403 when the plan forbids it.
probe() {
  local out
  if out=$(gh api "$URL" 2>&1); then
    echo "$out"
    return 0
  fi
  if grep -q "Upgrade to GitHub Pro" <<<"$out"; then
    fallback "$(grep -o 'Upgrade to GitHub Pro[^"]*' <<<"$out" | head -n1)"
    return 3
  fi
  if grep -q "Branch not protected" <<<"$out"; then
    echo "{}"
    return 0
  fi
  echo "$out" >&2
  return 1
}

contexts() { jq -c '[.required_status_checks.contexts // [] | .[]] | sort'; }

current=$(probe) || exit $?
echo "${REPO}@${BRANCH}: required checks now: $(contexts <<<"$current")"

if [[ "$MODE" == "probe" ]]; then
  echo "probe only; run with --apply to require '${CHECK}'"
  exit 0
fi

payload=$(jq -n --arg check "$CHECK" '{
  required_status_checks: {strict: false, contexts: [$check]},
  enforce_admins: false,
  required_pull_request_reviews: null,
  restrictions: null,
  allow_force_pushes: false,
  allow_deletions: false
}')
echo "applying: $payload"
gh api -X PUT "$URL" -H "Accept: application/vnd.github+json" --input - <<<"$payload" >/dev/null

after=$(probe) || exit $?
got=$(contexts <<<"$after")
want=$(jq -cn --arg c "$CHECK" '[$c]')
echo "readback required checks: $got"
if [[ "$got" != "$want" ]]; then
  echo "readback mismatch: want $want" >&2
  exit 1
fi
echo "ok: ${REPO}@${BRANCH} requires ${want}"

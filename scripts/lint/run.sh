#!/usr/bin/env sh
# Shared entry for git hooks and manual runs. One implementation, so there is one place to fix.
# Usage: scripts/lint/run.sh pre-commit | pre-push | check
#   pre-commit  guard-baseline (staged baseline vs HEAD), then ratchet on staged files
#   pre-push    verify-vendor, guard-baseline against the merge base, whole-repo ratchet (stale only warns)
#   check       like pre-push but stale baseline entries FAIL (the CI form)
# Exit: 0 pass, 1 policy failure, 2 setup or tool error (missing tool, missing config).
set -u

KIT="${TRUST_KIT_DIR:-tools/trust-kit}"
MODE="${1:-}"

case "$MODE" in
  pre-commit | pre-push | check) ;;
  *)
    echo "usage: $0 pre-commit | pre-push | check" >&2
    exit 2
    ;;
esac

# Git hooks and fresh shells can miss directories a package manager added to PATH (Windows).
if [ -n "${LOCALAPPDATA:-}" ] && [ -d "$LOCALAPPDATA/Microsoft/WinGet/Links" ]; then
  PATH="$PATH:$LOCALAPPDATA/Microsoft/WinGet/Links"
  export PATH
fi

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "trust-gate: required tool '$1' is not on PATH. Install it, then rerun." >&2
    exit 2
  fi
}
need git
need node

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "trust-gate: not inside a git repository." >&2
  exit 2
}
cd "$ROOT" || exit 2

if [ ! -f "$KIT/ratchet.mjs" ]; then
  echo "trust-gate: $KIT/ratchet.mjs is missing. Run the ratchet-gate installer or sync the kit." >&2
  exit 2
fi

status=0
run() {
  "$@"
  code=$?
  if [ "$code" -ne 0 ]; then
    [ "$code" -gt "$status" ] && status="$code"
    return "$code"
  fi
  return 0
}

CONFIGS=""
for f in trust-kit.config.json trust-kit.*.config.json; do
  [ -f "$f" ] || continue
  case "$f" in trust-kit.commit.config.json) continue ;; esac
  CONFIGS="$CONFIGS $f"
done
if [ -z "$CONFIGS" ]; then
  echo "trust-gate: no trust-kit*.config.json found in $ROOT. Nothing to run is an error, not a pass." >&2
  exit 2
fi

if [ "$MODE" != "pre-commit" ]; then
  run node "$KIT/verify-vendor.mjs"
fi

# Pre-push on the main branch: the configured baseRef (often origin/main, or a local branch when there is no remote)
# can equal HEAD, which makes the history guard compare HEAD with itself and pass a hand-raised baseline.
# The upstream tip is the right base for "what am I about to push". An explicit TRUST_BASE_SHA always wins.
if [ "$MODE" = "pre-push" ] && [ -z "${TRUST_BASE_SHA:-}" ]; then
  if upstream_base="$(git merge-base HEAD '@{upstream}' 2>/dev/null)" && [ -n "$upstream_base" ]; then
    TRUST_BASE_SHA="$upstream_base"
    export TRUST_BASE_SHA
  else
    echo "trust-gate: WARN no upstream branch, so the pre-push guard uses the configured baseRef; if that is a local branch it compares HEAD with itself. CI is then the only check that catches a hand-raised baseline." >&2
  fi
fi

for cfg in $CONFIGS; do
  case "$MODE" in
    pre-commit)
      # ORDER MATTERS: the ratchet re-stages the baseline, so the guard must read it first.
      run node "$KIT/guard-baseline.mjs" --mode=pre-commit --config="$cfg"
      run node "$KIT/ratchet.mjs" --mode=pre-commit --config="$cfg"
      ;;
    pre-push)
      run node "$KIT/guard-baseline.mjs" --mode=ci --config="$cfg"
      run node "$KIT/ratchet.mjs" --mode=pre-push --config="$cfg"
      ;;
    check)
      run node "$KIT/guard-baseline.mjs" --mode=ci --config="$cfg"
      run node "$KIT/ratchet.mjs" --mode=check --config="$cfg"
      ;;
  esac
done

exit "$status"

#!/usr/bin/env bash
# coverage-compare.sh
# Produces a before/after coverage comparison for AndreEdgeInference.sol.
#
# Strategy:
#   1. Back up the current (extended) test file.
#   2. Restore the original 28-test file from the initial git commit.
#   3. Run `hardhat coverage` → save coverage.json as coverage-before.json.
#   4. Restore the extended 45-test file.
#   5. Run `hardhat coverage` → save coverage.json as coverage-after.json.
#   6. Invoke coverage-report.js to produce coverage/COVERAGE_REPORT.md.
#
# Usage: npm run coverage:compare  (from the contracts/ directory)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GIT_ROOT="$(cd "$ROOT/.." && pwd)"   # repo root is one level above contracts/
TEST_FILE="$ROOT/test/AndreEdgeInference.test.ts"
BACKUP="$ROOT/test/.current-test-backup.ts"

# Ensure the coverage output directory exists.
mkdir -p "$ROOT/coverage"

# ── Step 1: back up the current (extended) test file ──────────────────────────
echo "▶  Backing up current (45-test) test file..."
cp "$TEST_FILE" "$BACKUP"

# ── Step 2: restore the original test file from the initial commit ────────────
echo "▶  Restoring original (28-test) file from git HEAD..."
# Write to a temp file first — never redirect directly to $TEST_FILE,
# because '>' truncates the file before the command runs, which would
# corrupt the test file if git show fails.
git -C "$GIT_ROOT" show HEAD:contracts/test/AndreEdgeInference.test.ts > "$TEST_FILE.tmp"
mv "$TEST_FILE.tmp" "$TEST_FILE"

# ── Step 3: run coverage on the BEFORE state ──────────────────────────────────
echo "▶  Running coverage — BEFORE state (28 tests)..."
cd "$ROOT" && npx hardhat coverage --solcoverjs .solcover.js 2>&1 | \
  grep -E "(Statements|Branches|Functions|Lines|passing|failing)" || true

cp "$ROOT/coverage.json" "$ROOT/coverage/coverage-before.json"
# Also snapshot the BEFORE test source so coverage-report.js can compute quality deltas.
cp "$TEST_FILE" "$ROOT/coverage/test-before.ts.bak"
echo "   Saved → coverage/coverage-before.json"

# ── Step 4: restore the extended test file ────────────────────────────────────
echo "▶  Restoring extended (45-test) test file..."
cp "$BACKUP" "$TEST_FILE"
rm "$BACKUP"

# ── Step 5: run coverage on the AFTER state ───────────────────────────────────
echo "▶  Running coverage — AFTER state (45 tests)..."
cd "$ROOT" && npx hardhat coverage --solcoverjs .solcover.js 2>&1 | \
  grep -E "(Statements|Branches|Functions|Lines|passing|failing)" || true

cp "$ROOT/coverage.json" "$ROOT/coverage/coverage-after.json"
echo "   Saved → coverage/coverage-after.json"

# ── Step 6: generate the Markdown report ──────────────────────────────────────
echo "▶  Generating Markdown report..."
node "$ROOT/scripts/coverage-report.js"

echo ""
echo "✅  Report written to coverage/COVERAGE_REPORT.md"

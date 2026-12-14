#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
FETCH_SCRIPT="${SCRIPT_DIR}/fetch_sqlite.sh"
SQLITE_DIR="${REPO_ROOT}/externals/sqlite"

TMPFILE="$(mktemp)"
trap 'rm -f "${TMPFILE}"' EXIT
printf 'stream-db checksum smoke test\n' > "${TMPFILE}"

GOOD_HASH="$(python3 -c 'import hashlib, sys; print(hashlib.sha3_256(open(sys.argv[1], "rb").read()).hexdigest())' "${TMPFILE}")"
BAD_HASH="0000000000000000000000000000000000000000000000000000000000000000"

# 1. Valid SHA3-256 passes
"${FETCH_SCRIPT}" --verify-sha3 "${TMPFILE}" "${GOOD_HASH}"

# 2. Mismatched SHA3-256 fails non-zero
if "${FETCH_SCRIPT}" --verify-sha3 "${TMPFILE}" "${BAD_HASH}" 2>/dev/null; then
    echo "FAIL: --verify-sha3 unexpectedly succeeded on bad hash" >&2
    exit 1
fi

# 3. Extracted files & VERSION.txt exist and match 3.55.0
test -f "${SQLITE_DIR}/sqlite3.c"
test -f "${SQLITE_DIR}/sqlite3.h"
test -f "${SQLITE_DIR}/VERSION.txt"
grep -q 'SQLITE_VERSION.*"3\.55\.0"' "${SQLITE_DIR}/sqlite3.h"

# 4. Idempotency: re-running with an unreachable URL skips download and succeeds
OUT="$(SQLITE_URL="http://127.0.0.1:1/unreachable.zip" "${FETCH_SCRIPT}")"
echo "${OUT}" | grep -q "already up-to-date"

echo "PASS: fetch_sqlite_test.sh"

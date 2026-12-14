#!/usr/bin/env bash
set -euo pipefail

SQLITE_VERSION="3.55.0"
SQLITE_YEAR="2026"
SQLITE_ARCHIVE="sqlite-amalgamation-3550000.zip"
SQLITE_URL="${SQLITE_URL:-https://www.sqlite.org/${SQLITE_YEAR}/${SQLITE_ARCHIVE}}"
SQLITE_SHA3_256="d1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${REPO_ROOT}/externals/sqlite"
VERSION_FILE="${OUT_DIR}/VERSION.txt"

verify_sha3() {
    local file="$1"
    local expected="$2"
    python3 - "$file" "$expected" <<'PY'
import hashlib, sys

path, expected = sys.argv[1], sys.argv[2].lower()
h = hashlib.sha3_256()
with open(path, "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
actual = h.hexdigest()
if actual != expected:
    sys.stderr.write(f"SHA3-256 mismatch for {path}: expected {expected}, got {actual}\n")
    sys.exit(1)
PY
}

sha256_file() {
    python3 - "$1" <<'PY'
import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
print(h.hexdigest())
PY
}

detect_emcc_version() {
    if command -v emcc >/dev/null 2>&1; then
        emcc --version 2>/dev/null | head -n 1 || echo "unknown"
        return
    fi
    local emsdk_env="${HOME}/.local/share/emsdk/emsdk_env.sh"
    if [[ -f "${emsdk_env}" ]]; then
        # shellcheck disable=SC1090
        if source "${emsdk_env}" >/dev/null 2>&1 && command -v emcc >/dev/null 2>&1; then
            emcc --version 2>/dev/null | head -n 1 || echo "unknown"
            return
        fi
    fi
    echo "unknown"
}

if [[ "${1:-}" == "--verify-sha3" ]]; then
    if [[ $# -ne 3 ]]; then
        echo "Usage: $0 --verify-sha3 <file> <expected_sha3_256>" >&2
        exit 2
    fi
    verify_sha3 "$2" "$3"
    exit 0
fi

# Idempotency check: skip download if files & VERSION.txt already match pinned checksums.
if [[ -f "${OUT_DIR}/sqlite3.c" && -f "${OUT_DIR}/sqlite3.h" && -f "${VERSION_FILE}" ]]; then
    c_sha="$(sha256_file "${OUT_DIR}/sqlite3.c")"
    h_sha="$(sha256_file "${OUT_DIR}/sqlite3.h")"
    if grep -qxF "SQLITE_VERSION=${SQLITE_VERSION}" "${VERSION_FILE}" && \
       grep -qxF "ARCHIVE_SHA3_256=${SQLITE_SHA3_256}" "${VERSION_FILE}" && \
       grep -qxF "SQLITE3_C_SHA256=${c_sha}" "${VERSION_FILE}" && \
       grep -qxF "SQLITE3_H_SHA256=${h_sha}" "${VERSION_FILE}"; then
        echo "SQLite ${SQLITE_VERSION} amalgamation is already up-to-date in externals/sqlite/."
        exit 0
    fi
fi

TMPDIR="$(mktemp -d)"
trap 'rm -rf "${TMPDIR}"' EXIT

ZIP_PATH="${TMPDIR}/${SQLITE_ARCHIVE}"
echo "Fetching ${SQLITE_URL}..."
curl -fsSL "${SQLITE_URL}" -o "${ZIP_PATH}"

echo "Verifying SHA3-256..."
verify_sha3 "${ZIP_PATH}" "${SQLITE_SHA3_256}"

echo "Extracting sqlite3.c and sqlite3.h..."
python3 - "${ZIP_PATH}" "${TMPDIR}/extract" <<'PY'
import os, sys, zipfile

zip_path, dst_dir = sys.argv[1], sys.argv[2]
os.makedirs(dst_dir, exist_ok=True)
found = set()
with zipfile.ZipFile(zip_path) as zf:
    for info in zf.infolist():
        base = os.path.basename(info.filename)
        if base in ("sqlite3.c", "sqlite3.h"):
            with zf.open(info) as src, open(os.path.join(dst_dir, base), "wb") as dst:
                dst.write(src.read())
            found.add(base)
if found != {"sqlite3.c", "sqlite3.h"}:
    sys.stderr.write(f"Archive missing expected amalgamation files: got {sorted(found)}\n")
    sys.exit(1)
PY

mkdir -p "${OUT_DIR}"
cp "${TMPDIR}/extract/sqlite3.c" "${OUT_DIR}/sqlite3.c"
cp "${TMPDIR}/extract/sqlite3.h" "${OUT_DIR}/sqlite3.h"

C_SHA256="$(sha256_file "${OUT_DIR}/sqlite3.c")"
H_SHA256="$(sha256_file "${OUT_DIR}/sqlite3.h")"
EMCC_VER="$(detect_emcc_version)"

cat > "${VERSION_FILE}" <<EOF
SQLITE_VERSION=${SQLITE_VERSION}
ARCHIVE_NAME=${SQLITE_ARCHIVE}
ARCHIVE_URL=${SQLITE_URL}
ARCHIVE_SHA3_256=${SQLITE_SHA3_256}
SQLITE3_C_SHA256=${C_SHA256}
SQLITE3_H_SHA256=${H_SHA256}
COMPILE_FLAGS=-O2 -pthread -DSQLITE_THREADSAFE=0 -DSQLITE_OS_OTHER=1 -DSQLITE_TEMP_STORE=3 -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION=1
EMCC_VERSION=${EMCC_VER}
EOF

echo "SQLite ${SQLITE_VERSION} extracted and verified in externals/sqlite/."

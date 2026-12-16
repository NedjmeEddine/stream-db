# `stream-db` — Architecture & TDD Milestone Plan

`stream-db` is a local-first, read-heavy SQLite runtime for the browser powered by `wasm-block-streamer` (`externals/vfs-streamer`). SQLite databases are packed into immutable content-addressed blocks, served over static HTTP 206 (CDN / object storage / Go server), cached locally in OPFS + `SharedArrayBuffer`, and queried in-browser with predictive prefetching.

---

## 1. Core Architecture & Resolved Decisions

### Single-WASM In-Process SQLite + VFS
We compile the pinned **SQLite 3.55.0 amalgamation (`sqlite3.c`, >8.4 MB of C)** directly alongside `vfs_client.c`, `vfs_hal.c`, `vfs_policy.c`, `vfs_fs.c`, and `src/sqlite_vfs/stream_vfs.c` into a **single Emscripten WASM module** (`web/streamdb.js` + `web/streamdb.wasm`) hosted in Worker A:

- **Zero IPC hops on page reads:** Every SQLite `xRead(file, buf, amt, offset)` calls `vfs_fs_pread()` directly inside C/WASM. L1 SAB cache hits never cross into JS.
- **Static-CDN-first deployment:** `stream-db` is a reusable browser SDK where `cmd/streamdb-server` is an optional reference/dev server. **Packs** live flat alongside `manifest.bin` (`<baseUrl>/manifest.bin` and `<baseUrl>/pak_<etag>_<idx>.bin`) so `markov-pack` output uploads verbatim to S3/R2/GitHub Pages. Non-2xx telemetry responses (`404`/`405`/`413`/`507`) silently disable telemetry without failing queries.
- **Canonical v1 packaging route (VFSI TOC only):** v1 standardizes on `markov-pack -in-dir <dir> -block-shift 16` + `vfs_fs_pread()`, with `db.sqlite` as the canonical filename inside each **Archive** (overridable via `dbPath`). `vfs_fs_mount` requires the `VFSI` magic header, and `vfs_read_sync_ex` does not slice to `64 MiB`; raw-archive fallback is dropped in v1.
- **Lifecycle & multi-tab concurrency:** Each `StreamDB.open()` spawns a dedicated Worker A + Worker B pair (no hot-swapping arenas; switch **Databases** via `await dbA.close()` → `StreamDB.open(...)`). On multi-tab OPFS lock contention (`NoModificationAllowedError`), Worker B degrades to **Stream-Only Mode** (`opfsMode: 'stream-only'`) instead of failing to open.
- **Docs & vocabulary:** Canonical domain terms live in `GLOSSARY.md`; hard-to-reverse decisions live in `docs/adr/0001–0004`.
- **Compile flags:** `-O2 -pthread -DSQLITE_THREADSAFE=0 -DSQLITE_OS_OTHER=1 -DSQLITE_TEMP_STORE=3 -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION=1`.
  - `SQLITE_THREADSAFE=0` requires **strict single-thread confinement in Worker A**: no second pthread may ever call SQLite.
  - `SQLITE_TEMP_STORE=3` keeps temp tables/sorts in RAM so `ORDER BY`, `GROUP BY`, and `FTS5` never attempt to open temp files on the read-only VFS.
- **Prefetch & telemetry policy (v1):** Ship **cold-start manifests** (automatic sequential top-K + run-ahead `b+1..b+7`) + best-effort telemetry recording (`POST /db/{dbId}/telemetry/transitions`). Automated offline Markov retraining is deferred to v2 (retaining static/CDN hosting compatibility). **Never call `vfs_fs_hint_cold`** on SQLite B-tree pages (it cannot distinguish interior/leaf pages and risks evicting hot index/root pages).
- **Initial page-size default:** `PRAGMA page_size = 8192` @ `blockShift = 16` (`64 KiB` blocks = 8 pages/block). `vfs_client.c` clamps the L1 pool to `64 MB` (`1024 × 64 KiB` frames). Milestone 6 benchmarks `4096` vs `8192` vs `65536` empirically before locking the final default.
- **Pinned sources:** SQLite `3.55.0` amalgamation is fetched and SHA3-256 verified by `scripts/fetch_sqlite.sh` (`sqlite3.c`/`sqlite3.h` gitignored; `externals/sqlite/VERSION.txt` tracked with version, hashes, compile flags, and `emcc --version`). `externals/vfs-streamer` stays 100% unmodified.

```mermaid
flowchart LR
    UI["Main Thread<br/>(streamdb_client.mjs + index.html)"]
    WA["Worker A<br/>(streamdb.wasm: SQLite + stream_vfs + VfsFs)"]
    SAB[("SharedArrayBuffer<br/>L1 RAM Page Pool + Control")]
    WB["Worker B<br/>(worker_b.js + worker_b_core.mjs<br/>URL-rewriting & byte-counting fetchFn)"]
    OPFS[("Browser OPFS<br/>cache_${dbId}.opfs")]
    SRV["Go HTTP 206 Server / Static CDN<br/>&lt;baseUrl&gt;/manifest.bin + pak_*.bin"]

    UI -- "postMessage (OPEN_DB / QUERY / CLOSE_DB)" --> WA
    WA <-- "In-process C calls<br/>Atomics.wait / notify" --> SAB
    SAB <-- "Miss ring + Slab fill" --> WB
    WB <-- "SyncAccessHandle<br/>(per dbId)" --> OPFS
    WB <-- "HTTP 206 Range +<br/>Telemetry POST" --> SRV
```

---

## 2. Locked Contracts

### A. Custom SQLite VFS (`src/sqlite_vfs/stream_vfs.h` & `stream_vfs.c`)
- **Header hygiene:** Forward-declare `struct VfsFs;` and `struct VfsClientContext;` in `stream_vfs.h`; never include `<stdatomic.h>` or `vfs_client.h`/`vfs_fs.h` in `.h` files.
- **Struct-size exports:** Export `streamdb_vfs_client_ctx_size()` and `streamdb_vfs_fs_struct_size()` from `stream_vfs.c` (so JS never hardcodes struct sizes and the submodule stays untouched).
- **Testable backend seam:** Define an internal `StreamVfsBackend` struct (`stat_fn`, `open_fn`, `pread_fn`, `close_fn`, `ctx`) in `stream_vfs.c` for deterministic unit and fault-injection tests without 15 s futex timeouts; production wires directly to `vfs_fs_stat`, `vfs_fs_open`, `vfs_fs_pread`, `vfs_fs_close`.
- **OS & VFS lifecycle:** Implement `sqlite3_os_init()` / `sqlite3_os_end()` (required by `SQLITE_OS_OTHER=1`), `sqlite3_vfs` (`iVersion = 3`, `mxPathname = 512`), and `sqlite3_io_methods` (`iVersion = 1`).
- **`xDeviceCharacteristics`:** Return `SQLITE_IOCAP_IMMUTABLE` (skips `-wal`/`-journal` checks and locking).
- **`xOpen`:** Dispatch `SQLITE_OPEN_MAIN_DB` read-only (`*pOutFlags = SQLITE_OPEN_READONLY`). Reject `-wal`, `-journal`, or write/create flags with `SQLITE_CANTOPEN` and guarantee `pFile->pMethods = NULL` on every error path.
- **`xAccess`:** Return `SQLITE_OK` with `*pResOut = 0` for `-wal`/`-journal`/missing paths, and `1` for existing files.
- **`xRead`:**
  - If backend read returns `< 0`: if `rc == VFS_FS_ERR_BUILD_ROTATED` (`-2`), latch `build_rotated = 1`; return `SQLITE_IOERR_READ`.
  - If `rc < amt`: check `offset + rc >= file_size`. If true EOF, **zero-fill the remaining tail** and return `SQLITE_IOERR_SHORT_READ`. Otherwise it is a mid-read partial error — return `SQLITE_IOERR_READ` (never zero-fill a mid-read error).
- **`xFileSize`:** Return exact file byte length.
- **`xFileControl`:** Return `SQLITE_NOTFOUND` for unrecognized opcodes; `0` for `SQLITE_FCNTL_MMAP_SIZE`.
- **`xLock` / `xUnlock` / `xCheckReservedLock`:** Read-only no-ops returning `SQLITE_OK` / `0`.

### B. Binary Query & Bind Wire Format (`STREAMDB_RES_V1`, little-endian)
Replaces JSON serialization so `SQLITE_BLOB` (`0x00..0xFF`) and 64-bit integers round-trip losslessly without per-cell WASM crossings:
- **Query semantics:** Single-statement `db.query(sql, params?)` with positional `?` bindings (`null | number | bigint | string | Uint8Array` encoded with the same 5 binary type tags; named `:name` deferred to v2). Reject multi-statement SQL. Client FIFO-queues overlapping `db.query()` calls automatically.
- **Memory & error guardrails:** No artificial default result cap (`maxResultBytes = 0` unlimited by default, configurable on `StreamDB.open()`). C checks every `malloc`/`realloc` for `NULL`, frees partial buffers, and returns `SQLITE_NOMEM` cleanly so the **Database** stays alive. `STREAMDB_RES_V1` is self-contained per batch so v2 can add chunked `db.queryStream()` without changing the wire format.
- **Build Rotation vs. transient I/O errors:** **Build Rotation** fails fast with a typed `BuildRotatedError` (`code: 'BUILD_ROTATED'`) and fires optional `onBuildRotated` (no silent auto-reopen). Transient network errors (`-3`/`-7`) fail only the active query without poisoning later queries.
- **C API:**
  - `int streamdb_query_bin(sqlite3* db, const char* sql, const uint8_t* params_buf, size_t params_len, size_t max_result_bytes, uint8_t** out_buf, size_t* out_len)`
  - `void streamdb_free(void* ptr)`
  - `const char* streamdb_last_error(sqlite3* db)` / `int streamdb_last_errcode(sqlite3* db)`
  - `int streamdb_is_build_rotated(void)`
- **Layout:**
  - Header: `u32 col_count`, `u32 row_count`
  - Column names: `col_count` × (`u32 byte_len` + UTF-8 bytes)
  - Cells (`row_count × col_count` in row-major order):
    - `u8 tag`: `0 = NULL`, `1 = INT64 (i64)`, `2 = FLOAT64 (f64)`, `3 = TEXT (u32 len + utf8)`, `4 = BLOB (u32 len + raw bytes)`
- **Worker A decoding (`web/query_codec.mjs`):** Decodes into `{ columns, rows, rowCount }`, copying BLOBs into standalone `Uint8Array`s (collected into `postMessage` transfer lists) and converting `i64` outside `Number.isSafeInteger` to `BigInt`, then frees the C buffer in a `finally` block.

### C. Multi-DB Server, Worker B & Main-Thread SDK Contract
- **`cmd/streamdb-server/main.go`:** Self-contained stdlib Go (zero third-party deps; Go forbids importing submodule `internal/*`).
  - Static `web/`: `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, proper `.mjs`/`.wasm` MIME types.
  - `GET /catalog.json`: **Catalog** JSON with CORS/CORP headers.
  - `GET /db/{dbId}/manifest.bin`: `Cache-Control: no-cache`, `ETag`, `404` for unknown `dbId`.
  - `GET /db/{dbId}/pak_<etag>_<idx>.bin`: flat alongside `manifest.bin` in `data/db/{dbId}/`, strict HTTP 206 via `io.NewSectionReader` (`pread`), `r.Header.Del("If-Range")`, `416` on invalid range, path traversal rejection.
  - `POST /db/{dbId}/telemetry/transitions?build=<etag>`: validates header/record alignment, enforces 64 MB cap (`507`) & per-IP rate limit, no per-request `fsync`.
- **`web/worker_b.js`:** Reuses symlinked `worker_b_core.mjs`, `vfs_offsets.js`, and `doorbell_worker.js` unmodified:
  - Opens per-`dbId` OPFS handle `cache_${dbId}.opfs` (falling back to **Stream-Only Mode** on `NoModificationAllowedError`).
  - Injects `fetchFn` stripping `/packs/` to rewrite `/packs/pak_...` → `${baseUrl}/pak_...` and rewriting `/telemetry/transitions...` → `${telemetryUrl}` (mapping `404`/`405` to `507` so `WorkerBCore` stops retrying on static CDNs), while accumulating `bytesTransferred` and `packRequests` for HUD/E2E.
  - Handles clean `CLOSE` / `FLUSH_TELEMETRY` → `TELEM_FLUSHED` + OPFS handle close.
- **`web/worker_a.js` & `web/streamdb_client.mjs`:**
  - `StreamDB.open({ dbId, baseUrl?, dbPath = 'db.sqlite', telemetryUrl?, onBuildRotated?, maxResultBytes = 0, maxMemoryMB? })` (`baseUrl` defaults to `/db/${dbId}`).
  - `web/worker_a.js` omits upstream's unused `4 MiB` IPC `scratchBufPtr` (SQLite reads in-process in C) and defaults WASM VA cap to `initialPages + 4096` (~384.5 MiB) unless `maxMemoryMB` overrides it, keeping `RETRY_SMALLER_POOL` (`64 → 32 → 16 MB`).
  - `db.close()` immediately rejects queued queries with `DatabaseClosedError` (`code: 'DB_CLOSED'`), waits up to `1000 ms` for Worker B telemetry flush + OPFS close, then unconditionally `terminate()`s both workers.

---

## 3. Repository Layout

```text
/home/nedjmo/stream-db/
├── AGENTS.md                        # Project invariants, build & test commands
├── GLOSSARY.md                      # Canonical ubiquitous language (zero impl details)
├── PLAN.md                          # This architecture & M0-M6 TDD roadmap
├── docs/
│   └── adr/                         # Lean ADRs (0001-0004) for hard-to-reverse decisions
├── Makefile                         # fetch-sqlite, test, wasm, server, sample-db
├── go.mod                           # Root Go module (zero third-party deps)
├── package.json                     # Node/Playwright test scripts
├── .gitignore
├── .gitmodules                      # externals/vfs-streamer -> wasm-block-streamer
├── externals/
│   ├── vfs-streamer/                # Unmodified upstream wasm-block-streamer submodule
│   └── sqlite/                      # VERSION.txt (tracked); sqlite3.c/.h (gitignored, fetched)
├── src/
│   └── sqlite_vfs/
│       ├── stream_vfs.h             # C ABI (forward-declares VfsFs/VfsClientContext)
│       ├── stream_vfs.c             # sqlite3_vfs + io_methods + binary query serializer
│       └── stream_vfs_test.c        # Native C unit, fault-injection & TSan arena tests
├── cmd/
│   └── streamdb-server/
│       ├── main.go                  # Stateless multi-DB HTTP 206 + COOP/COEP + telemetry server
│       └── main_test.go             # Go server tests (Range 206, COOP/COEP, traversal, 507)
├── scripts/
│   ├── fetch_sqlite.sh              # Fetches pinned SQLite 3.55.0 + SHA3-256 verify
│   ├── fetch_sqlite_test.sh         # Offline smoke test for fetch_sqlite.sh
│   ├── gen_sample_db.py             # Deterministic ~15 MB SQLite DB (indexed + FTS5 + BLOB)
│   └── bench_geometry.mjs           # M6 4K vs 8K vs 64K page-size bake-off
├── data/                            # Gitignored packed DBs (catalog.json + db/<id>/)
└── web/
    ├── index.html                   # Minimal SQL playground + DB switcher + live HUD
    ├── streamdb_client.mjs          # Main-thread Promise SDK (open, query, getStats, close)
    ├── streamdb_client.test.mjs     # Node unit tests for main-thread SDK
    ├── query_codec.mjs              # STREAMDB_RES_V1 decoder (BLOBs -> Uint8Array)
    ├── query_codec.test.mjs         # Node unit tests for binary query codec
    ├── worker_a.js                  # Hosts streamdb.wasm, executes SQL queries
    ├── worker_b.js                  # Per-dbId OPFS cache + URL-rewriting/byte-counting fetchFn
    ├── worker_b_helpers.mjs         # Pure testable helpers for Worker B URL/byte accounting
    ├── worker_b_helpers.test.mjs    # Node unit tests for Worker B helpers
    ├── streamdb.js / streamdb.wasm  # Emscripten build output (gitignored)
    ├── vfs_offsets.js               # Symlink -> ../externals/vfs-streamer/client/web/vfs_offsets.js
    ├── worker_b_core.mjs            # Symlink -> ../externals/vfs-streamer/client/web/worker_b_core.mjs
    ├── doorbell_worker.js           # Symlink -> ../externals/vfs-streamer/client/web/doorbell_worker.js
    ├── hud_overlay.mjs              # Symlink -> ../externals/vfs-streamer/client/web/hud_overlay.mjs
    └── e2e.test.mjs                 # Playwright headless Chromium E2E test suite
```

---

## 4. Milestones (TDD + Commit/Push Per Step)

Every step follows **`RED (failing test) → GREEN (minimal code) → Verification gate → git commit & push`**.

### Milestone 0 — Plan, Pins & SQLite Fetch *(Model: Muse Ember 1.1)*
- **Step 0.1:** Update `PLAN.md`, `AGENTS.md`, `.gitignore`, `package.json`. Commit & push.
- **Step 0.2:** Add SHA3-256 pinned `scripts/fetch_sqlite.sh`, `scripts/fetch_sqlite_test.sh`, and `make fetch-sqlite`; verify `externals/sqlite/VERSION.txt` & offline smoke test pass. Commit & push.

### Milestone 1 — Multi-DB Go HTTP 206 Server 
- **Step 1.1 (RED):** Write `cmd/streamdb-server/main_test.go` covering COOP/COEP + MIME types, `/catalog.json`, `/db/{dbId}/manifest.bin`, `/db/{dbId}/pak_*.bin` (flat alongside `manifest.bin`, Range 206, `If-Range` stripping, 416), path traversal rejection, and `POST /db/{dbId}/telemetry/transitions` (`507` cap, rate limit, no per-request `fsync`). Verify `go test -count=1 -v -race ./...` fails.
- **Step 1.2 (GREEN):** Implement `cmd/streamdb-server/main.go` and wire `make server`. Verify `go test -count=1 -v -race ./...` and `make server` pass. Commit & push.

### Milestone 2 — Custom SQLite VFS *(Model: Strong model or strict review)*
- **Step 2.1 (RED):** Define `src/sqlite_vfs/stream_vfs.h` + `stream_vfs_test.c` with `StreamVfsBackend` seam (`xOpen`, `xAccess`, `xRead` EOF zero-fill vs mid-read error, `VFS_FS_ERR_BUILD_ROTATED`, real SQLite `SELECT`/index/`JOIN`/`ORDER BY` with 0 temp files/`FTS5`). Wire `make test` (`-fsanitize=address,undefined` and `-fsanitize=thread`). Verify `make test` fails.
- **Step 2.2 (GREEN):** Implement `src/sqlite_vfs/stream_vfs.c` (`sqlite3_os_init`/`end`, `io_methods` v1, `VfsFs` backend, `streamdb_vfs_*_size()`). Verify `make test` passes under ASan/UBSan. Commit & push.
- **Step 2.3 (INTEGRATION):** Add real VFSI-packed SQLite DB in a `VfsClientContext` + `VfsFs` arena (`FRAME_READY` + simulated Worker B pthread miss-fill & build-rotation test) under `-fsanitize=thread`. Verify `make test` passes. Commit & push.

### Milestone 3 — Binary-Safe Query & Bind Boundary *(Model: Muse Ember 1.1)*
- **Step 3.1 (RED/GREEN — C):** Add `streamdb_query_bin` (with positional `?` binary params, single-statement check, optional `max_result_bytes`, clean `SQLITE_NOMEM` recovery), `streamdb_free`, `streamdb_last_error`, `streamdb_last_errcode` tests in `stream_vfs_test.c` (`NULL`, `INT64` incl. `> 2^53`, `REAL`, UTF-8 `TEXT`, `0x00..0xFF` `BLOB`, 0 rows, SQL error, multi-statement rejection, `SQLITE_TOOBIG`, build rotation) and implement in `stream_vfs.c`. Verify `make test` passes under ASan. Commit & push.
- **Step 3.2 (RED/GREEN — JS):** Write `web/query_codec.test.mjs` and implement `web/query_codec.mjs` (both `encodeParams` and `decodeQueryResult`). Verify `node --test web/query_codec.test.mjs` passes. Commit & push.

### Milestone 4 — Single-WASM Build & Worker A/B Runtime *(Model: Strong model for 4.1 & 4.3; Muse Ember 1.1 for 4.2 & 4.4)*
- **Step 4.1:** Wire `make wasm` in `Makefile` (`emcc -O2 -pthread ...`) producing `web/streamdb.js` + `web/streamdb.wasm`. Verify clean build. Commit & push.
- **Step 4.2 (RED/GREEN):** Write `web/worker_b_helpers.test.mjs` + `web/worker_b_helpers.mjs` + `web/worker_b.js` (per-`dbId` `cache_${dbId}.opfs` + **Stream-Only Mode** fallback, URL-rewriting stripping `/packs/` to `<baseUrl>/pak_*`, `404`/`405` telemetry suppression, byte-counting `fetchFn`, `FLUSH_TELEMETRY` → `TELEM_FLUSHED` + OPFS close). Verify `node --test web/worker_b_helpers.test.mjs` passes. Commit & push.
- **Step 4.3:** Implement `web/worker_a.js` (shared `WebAssembly.Memory` with optional `maxMemoryMB` + `RETRY_SMALLER_POOL`, no `4 MiB` `scratchBufPtr`, exported struct sizes, `ARENA_READY`, `OPEN_DB`/`QUERY`/`CLOSE_DB`/`BUILD_ROTATED`, transferable BLOBs) + protocol unit test. Commit & push.
- **Step 4.4 (RED/GREEN):** Write `web/streamdb_client.test.mjs` and implement `web/streamdb_client.mjs` (`StreamDB.open`, FIFO-queued `query(sql, params?)`, `getStats`, `close` rejecting pending queries with `DatabaseClosedError` + `1000 ms` flush cap + worker termination, `BuildRotatedError` + `onBuildRotated`; main thread never touches SAB). Verify `node --test web/*.test.mjs` passes. Commit & push.

### Milestone 5 — Sample DB Pipeline & SQL Playground *(Model: Muse Ember 1.1)*
- **Step 5.1:** Create `scripts/gen_sample_db.py` (~15 MB deterministic `products`, `events`, `docs_fts` FTS5, `binary_assets` BLOBs, `--page-size 8192`) writing `data/raw/demo/db.sqlite` + small `data/raw/secondary/db.sqlite` + `make sample-db` (`markov-pack -in-dir -block-shift 16` + `data/catalog.json`). Verify artifacts generate cleanly. Commit & push.
- **Step 5.2:** Create `web/index.html` minimal SQL console + DB switcher + live HUD (L1/L2/L3 + `bytesTransferred / totalDbBytes` + build-rotation banner). Commit & push.

### Milestone 6 — Playwright E2E Suite & Page-Size Bake-off *(Model: Muse Ember 1.1)*
- **Step 6.1:** Install Playwright (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install`), write `web/e2e.test.mjs` asserting:
  1. `window.crossOriginIsolated === true` and `SharedArrayBuffer` available.
  2. Point `SELECT`, indexed range + `JOIN`, `FTS5` `MATCH`, and `0x00..0xFF` `BLOB` round-trip.
  3. Cold point lookup transfers **`< 10%`** of total DB bytes over HTTP 206 (verified via HUD & Playwright network listener).
  4. Warm reload hits OPFS (`l2OpfsHits > 0`, **`0`** pack HTTP 206 requests).
  5. Multi-DB OPFS isolation (`demo` → `secondary` → `demo` hits OPFS with **`0`** pack requests on reopen).
  6. Simulated `404` pack surfaces `BUILD_ROTATED` cleanly without hanging or returning corrupt rows.
  Verify full dependency-ordered suite passes (`go test -race`, `make test`, `node --test`, `make wasm`, `make server && make sample-db`, `node web/e2e.test.mjs`). Commit & push.
- **Step 6.2:** Create `scripts/bench_geometry.mjs` comparing `page_size` `4096` vs `8192` vs `65536` @ `blockShift=16`; lock winning default in `Makefile` and record measured numbers in `PLAN.md`. Commit & push.

---

## 5. Benchmark Results & Locked Geometry Default (Step 6.2)

Measured via `node scripts/bench_geometry.mjs` (**5 alternating cold trials per cell**, `blockShift=16` / `64 KiB` blocks, `l2OpfsHits=0` verified on every run, headless Chromium against local `bin/streamdb-server`, `load avg 6.33` on `12` cores, zero errors):

| Workload | Page Size | DB Bytes | Median Xfer (Bytes / %) | Pack Reqs | L1 Misses | Stall ms (med [min..max]) | Query ms (med [min..max]) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `point_lookup` | 4096 | 14,630,912 | 786,432 (5.38%) | 3 | 2 | 13.91 [10.09..20.68] | 35.9 [25.0..76.6] |
| `point_lookup` | **8192** | **14,458,880** | **851,968 (5.89%)** | **4** | **2** | **12.80 [11.81..16.82]** | **33.1 [30.3..40.5]** |
| `point_lookup` | 65536 | 15,335,424 | 1,507,328 (9.83%) | 6 | 3 | 20.25 [14.64..21.57] | 40.2 [37.2..55.3] |
| `range_join` | 4096 | 14,630,912 | 3,670,016 (25.08%) | 17 | 10 | 75.76 [42.26..101.85] | 133.2 [81.8..193.4] |
| `range_join` | **8192** | **14,458,880** | **3,735,552 (25.84%)** | **19** | **12** | **64.11 [53.85..85.80]** | **114.6 [100.4..127.9]** |
| `range_join` | 65536 | 15,335,424 | 4,456,448 (29.06%) | 19 | 11 | 51.81 [47.96..67.62] | 89.7 [85.4..123.1] |
| `fts5_match` | 4096 | 14,630,912 | 1,572,864 (10.75%) | 7 | 4 | 21.61 [18.69..33.65] | 69.4 [57.1..113.9] |
| `fts5_match` | **8192** | **14,458,880** | **1,572,864 (10.88%)** | **8** | **4** | **21.00 [17.36..26.61]** | **51.8 [47.5..70.4]** |
| `fts5_match` | 65536 | 15,335,424 | 2,293,760 (14.96%) | 10 | 6 | 37.67 [28.69..40.68] | 99.8 [53.3..106.2] |

- **Locked default:** `PAGE_SIZE ?= 8192` in `Makefile`.
- **Rationale & limiter:** `65536` inflates DB size (`15.34 MB`), pushes cold point lookup to `9.83%` (borderline against `< 10%`), and regresses FTS5 transfer (`14.96%`) and latency (`99.8 ms`). Between `4096` and `8192`, `8192` produces the smallest packed DB (`14.46 MB`), equal FTS5 bytes (`1.57 MB`) with consistently faster median FTS5 query latency (`51.8 ms [47.5..70.4]` vs `69.4 ms [57.1..113.9]`, bound by B-tree/FTS `xRead` round-trips inside WASM), and `5.89%` point-lookup transfer. *(Note: On localhost RTT `< 0.2 ms`, HTTP round-trips are near-free; over high-RTT WAN links, `4096` saves 1–2 prefetch requests if ultra-cold point-lookup RTT dominates.)*

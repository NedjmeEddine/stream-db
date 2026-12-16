# PRD: stream-db (v1)

## 1. Problem & Goal
- **User / Operator:** Web developers and end users querying multi-megabyte read-heavy SQLite **Databases** directly in modern desktop/mobile browsers, hosted on either static CDNs (S3, R2, GitHub Pages) or a self-hosted Go server.
- **Core Job:** Execute real SQL queries (point lookups, indexed ranges, `JOIN`, `FTS5`, `BLOB`) over a remote SQLite **Database** in-browser while fetching only the needed **Blocks**, caching them in RAM **Frames** and per-**Database** local OPFS storage.
- **Success Metric:** A cold indexed point lookup on a ~15 MB **Database** transfers `< 10%` of total **Database** bytes over HTTP 206; a warm reload or multi-**Database** round-trip (`A -> B -> A`) serves the same query with `0` **Pack** network requests and `l2OpfsHits > 0`.

## 2. Non-Goals (Out of Scope for V1)
- Write support, WAL/rollback journals, or multi-tab database writers (v1 is strictly read-only immutable).
- Automated offline Markov retraining loops (v1 ships cold-start **Manifests** + passive telemetry; retrain automation is v2).
- Streaming row cursors (`db.queryStream()`) and named SQL placeholders (`:name`, `$name`) — deferred to v2.
- Raw (non-VFSI) archive fallback packaging.
- Patching or forking `externals/vfs-streamer` from this repository.

## 3. Kill Criteria & Hard Constraints
- **Runtime / Platform:** Browser ES Modules with `COOP: same-origin` + `COEP: require-corp` (`SharedArrayBuffer`), Emscripten `wasm32` single-module build (pinned SQLite `3.55.0` C amalgamation + unmodified `externals/vfs-streamer`), zero-dependency Go stdlib reference server, Node `v20+` + Playwright headless Chromium tests.
- **License Policy:** Permissive licenses only (MIT for `stream-db` and `externals/vfs-streamer`; public domain for SQLite `3.55.0`). No GPL/AGPL.
- **Security / Trust Boundaries:** Main thread must never touch `SharedArrayBuffer`, `wasmMemory.buffer`, or call `Atomics.wait()`. Server must reject path traversal (`../`, invalid `dbId`), enforce `64 MB` telemetry log cap (`507`), and strip `If-Range` on immutable **Pack** routes. `SQLITE_THREADSAFE=0` must stay strictly confined to Worker A's single thread. Never call `vfs_fs_hint_cold` on SQLite **Pages**.
- **Performance / Size Bounds:** Cold point lookup `< 10%` of **Database** bytes; warm OPFS reload `0` **Pack** fetches; L1 **Frame** pool bounded to `16–64 MB` (`64 KiB` **Blocks**); `db.close()` completes in `<= 1000 ms` + worker termination; C read path performs `<= 64 MiB` slices and zero allocations inside `vfs_read_sync`.

## 4. Technical Unknowns (`[RDD-NEEDED]`)
*(Six core axes — VFS contract, build/geometry, upstream seam, prefetch value, query boundary, verification — were researched in `.research/sqlite-streaming-vfs/` and resolved in `docs/adr/0001–0004` + `GLOSSARY.md`. Two empirical unknowns remain:)*
- `page-block-geometry`: Which SQLite **Page** size (`4096` vs `8192` vs `65536` bytes) at `64 KiB` **Blocks** minimizes bytes transferred and stall time across point, range, and FTS5 queries? (Initial default: `8192`; settled empirically in Slice 6.)
- `telem-mount-mode`: Whether `HYBRID` vs `PER_FD` mount telemetry improves trained Markov hit rates on SQLite B-tree workloads (deferred to v2 retraining).

## 5. Vertical Slices & Acceptance Criteria

### Slice 1 (M1): Multi-DB HTTP 206 & Telemetry Reference Server
- **Scope:** `cmd/streamdb-server/main.go`, `cmd/streamdb-server/main_test.go`, `Makefile` (`server`).
- **Acceptance Checks (TDD Spec):**
  - `AC-1.1`: Given requests for `web/` HTML, `.mjs`, or `.wasm`, when served, then responses include `COOP: same-origin`, `COEP: require-corp`, and valid JS/WASM MIME types.
  - `AC-1.2`: Given a flat **Build** in `data/db/<dbId>/` (`manifest.bin` + `pak_*.bin`), when requesting `GET /db/<dbId>/pak_<etag>_<idx>.bin` with `Range: bytes=0-1023` (including mismatched `If-Range`), then `206 Partial Content` returns those exact 1024 bytes; invalid ranges return `416`.
  - `AC-1.3` (error/edge): Given `../` traversal or unknown `dbId`, then `400`/`404` returns. Given `POST /db/<dbId>/telemetry/transitions?build=<etag>` exceeding `64 MB`, then `507` returns without appending and without per-request `fsync`.
- **Invariants:** Zero third-party Go deps; concurrent range requests use `io.NewSectionReader` (`pread`).

### Slice 2 (M2): Read-Only Immutable SQLite VFS
- **Scope:** `src/sqlite_vfs/stream_vfs.h`, `src/sqlite_vfs/stream_vfs.c`, `src/sqlite_vfs/stream_vfs_test.c`.
- **Acceptance Checks (TDD Spec):**
  - `AC-2.1`: Given a VFSI **Archive** containing `db.sqlite`, when executing point `SELECT`, indexed range, `JOIN`, `ORDER BY`, and `FTS5` `MATCH`, then exact rows return with zero temp-file opens.
  - `AC-2.2` (error/edge): Given `-wal`/`-journal` or write `xOpen`, then `SQLITE_CANTOPEN` returns with `pMethods == NULL`. Given EOF `xRead`, then unread tail bytes are zero-filled and `SQLITE_IOERR_SHORT_READ` returns. Given a mid-read error or **Build Rotation** (`-2`), then `SQLITE_IOERR_READ` returns (never zero-filled) and **Build Rotation** latches sticky.
  - `AC-2.3`: Given a real VFSI **Archive** in an L1 **Frame** arena with a simulated background filler pthread, when running queries and mid-query **Build Rotation** under TSan/ASan, then zero races or leaks occur.
- **Invariants:** No `<stdatomic.h>` in `.h`; export `streamdb_vfs_client_ctx_size()` / `streamdb_vfs_fs_struct_size()`; never call `vfs_fs_hint_cold`.

### Slice 3 (M3): Binary-Safe Query & Parameter Boundary
- **Scope:** `src/sqlite_vfs/stream_vfs.c` (`streamdb_query_bin`), `web/query_codec.mjs`, `web/query_codec.test.mjs`.
- **Acceptance Checks (TDD Spec):**
  - `AC-3.1`: Given single-statement SQL with positional `?` bindings (`NULL`, `INT64` incl. `> 2^53`, `FLOAT64`, UTF-8 `TEXT`, `0x00..0xFF` `BLOB`), when executed and decoded, then columns and cells round-trip byte-for-byte (`Uint8Array` for `BLOB`, `BigInt` for unsafe `INT64`).
  - `AC-3.2` (error/edge): Given multi-statement SQL, syntax error, `maxResultBytes` exceeded (`> 0`), or simulated OOM (`realloc == NULL`), then a structured error returns (`SQLITE_TOOBIG` / `SQLITE_NOMEM`) with zero leaks and the **Database** remains queryable.
- **Invariants:** Zero per-cell WASM boundary crossings; C buffer always freed in `finally`.

### Slice 4 (M4): Single-WASM Build, Worker Runtime & Main-Thread SDK
- **Scope:** `Makefile` (`wasm`), `web/worker_b_helpers.mjs`, `web/worker_b.js`, `web/worker_a.js`, `web/streamdb_client.mjs` + `*.test.mjs`.
- **Acceptance Checks (TDD Spec):**
  - `AC-4.1`: Given `StreamDB.open({ dbId, baseUrl })`, when fetching **Packs**, then requests hit flat `<baseUrl>/pak_<etag>_<idx>.bin` and `getStats().bytesTransferred` matches received bytes; telemetry `404`/`405` disables further telemetry POSTs silently.
  - `AC-4.2` (error/edge): Given overlapping `db.query()` calls, then they execute in FIFO order. Given `db.close()`, then queued queries reject with `DatabaseClosedError` (`DB_CLOSED`) and workers terminate after `<= 1000 ms` cleanup. Given OPFS `NoModificationAllowedError`, then open succeeds in **Stream-Only Mode** (`opfsMode: 'stream-only'`).
  - `AC-4.3` (error/edge): Given a `404` on a **Pack**, then in-flight/subsequent queries reject with `BuildRotatedError` (`BUILD_ROTATED`) and fire `onBuildRotated`; transient network errors fail only the active query.
- **Invariants:** Dedicated Worker A/B per open **Database**; main thread never accesses `SharedArrayBuffer`; `worker_b_core.mjs` reused unmodified.

### Slice 5 (M5): Sample Database Pipeline & SQL Playground
- **Scope:** `scripts/gen_sample_db.py`, `Makefile` (`sample-db`), `web/index.html`.
- **Acceptance Checks (TDD Spec):**
  - `AC-5.1`: Given `make sample-db`, then deterministic `demo` (~15 MB: `products`, `events`, `docs_fts`, `binary_assets`) and `secondary` **Databases** pack into `data/db/<id>/` with `db.sqlite` inside each VFSI **Archive** and a valid `data/catalog.json`.
  - `AC-5.2`: Given `web/index.html` served locally, when opened, then a user can switch **Databases**, run SQL, and read live L1/L2/L3 + `bytesTransferred / totalDbBytes` HUD metrics.
- **Invariants:** `data/` artifacts stay gitignored; `web/` symlinks into submodule stay intact.

### Slice 6 (M6): Headless Chromium E2E & Page-Size Bake-Off
- **Scope:** `web/e2e.test.mjs`, `scripts/bench_geometry.mjs`.
- **Acceptance Checks (TDD Spec):**
  - `AC-6.1`: Given cold `demo` (~15 MB) in headless Chromium (`crossOriginIsolated === true`), when running point lookup, range `JOIN`, `FTS5`, and `BLOB` queries, then all results match exact expected values and cold point lookup transfers `< 10%` of **Database** bytes (verified by HUD and Playwright network listener).
  - `AC-6.2`: Given a page reload, then the point lookup hits OPFS (`l2OpfsHits > 0`, `0` **Pack** fetches). Given `demo -> secondary -> demo`, then reopening `demo` incurs `0` **Pack** fetches. Given a simulated `404` **Pack**, then `BuildRotatedError` surfaces cleanly.
  - `AC-6.3`: Given `scripts/bench_geometry.mjs`, when run at `4096`, `8192`, and `65536` **Page** sizes @ `64 KiB` **Blocks**, then it outputs measured bytes, request counts, and stall ms to lock the final default.
- **Invariants:** Full dependency-ordered suite (`go test -race`, `make test`, `node --test`, `make wasm`, `e2e.test.mjs`) passes green.

## 6. Open Decisions for Human
- None blocking v1 implementation (all product/architecture decisions are settled in `GLOSSARY.md` and `docs/adr/0001–0004`; final default **Page** size awaits Slice 6 empirical measurement).

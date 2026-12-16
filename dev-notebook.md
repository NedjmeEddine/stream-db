
# `stream-db` Dev Notebook

Living engineering log of settled decisions, `ponytail-review` / audit findings, and edge-case checklists. Skim the relevant section **before** coding a new milestone so past mistakes are avoided upfront.

---

## 1. Settled Decisions & Hard Invariants (`PLAN.md`, `PRD.md`, `GLOSSARY.md`, `docs/adr/0001–0004`)

- **In-process single-WASM (ADR 0001):** Compile pinned SQLite `3.55.0` amalgamation + `src/sqlite_vfs/stream_vfs.c` + unmodified `externals/vfs-streamer` C files into one Emscripten ES6 module (`web/streamdb.js` + `web/streamdb.wasm`). Never patch `externals/vfs-streamer` from this repo.
- **SQLite compile flags:** `-O2 -pthread -DSQLITE_THREADSAFE=0 -DSQLITE_OS_OTHER=1 -DSQLITE_TEMP_STORE=3 -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION=1`. Strict single-thread confinement in Worker A.
- **Static-CDN-first flat layout:** **Packs** live flat alongside `manifest.bin` (`<baseUrl>/manifest.bin`, `<baseUrl>/pak_<etag>_<idx>.bin`). VFSI TOC packaging only (`markov-pack -in-dir -block-shift 16`); canonical archive filename is `db.sqlite` (overridable via `dbPath`).
- **Binary query/bind protocol (ADR 0002):** `STREAMDB_RES_V1` little-endian buffer for single-statement `db.query(sql, params?)` with positional `?` bindings (`NULL`, `INT64`, `FLOAT64`, `TEXT`, `BLOB`). Default `maxResultBytes = 0` (unlimited) with clean `SQLITE_NOMEM` recovery. Unsafe `INT64` decodes to `BigInt`; `BLOB` copies to transferable `Uint8Array`.
- **Prefetch & geometry (ADR 0003):** Cold-start **Manifests** + passive best-effort telemetry in v1. **Never call `vfs_fs_hint_cold`** on SQLite **Pages**. Step 6.2 benchmark (`4096` vs `8192` vs `65536` @ `64 KiB` **Blocks**) locked **`PAGE_SIZE ?= 8192`** (`14.46 MB` packed DB, `5.89%` cold point-lookup transfer, fastest FTS5 `51.8 ms` median).
- **Worker & OPFS isolation (ADR 0004):** Dedicated Worker A + Worker B per open **Database**. Per-`dbId` OPFS (`cache_${dbId}.opfs`) with **Stream-Only Mode** fallback on `NoModificationAllowedError`. `db.close()` immediately rejects queued queries (`DatabaseClosedError`) and terminates both workers after `<= 1000 ms` cleanup. **Build Rotation** fails fast (`BuildRotatedError`, `code: 'BUILD_ROTATED'`).
- **Cross-origin & SAB boundary:** Every HTML/worker/WASM response carries `COOP: same-origin` + `COEP: require-corp`. Main thread never touches `SharedArrayBuffer`, `wasmMemory.buffer`, or `Atomics.wait()`. Never replace `web/` symlinks with copies.

---

## 2. Audit & Review Findings Log

### Milestone 1 — Multi-DB Go HTTP 206 Server (`cmd/streamdb-server`, `7f1a3ef` → `9a93124`)

| Category | What went wrong | Fix applied | Reusable rule for future work |
|---|---|---|---|
| **Concurrency** *(TDD 1C)* | Concurrent cold requests to the same `dbId` raced inside `loadDBSnapshot` → `openTransitionLog` (`Truncate`/`Write` on the same new file caused `500`s). | Added `loadMu` serialization around cold per-`dbId` loads with double-checked map lookup. | Always serialize lazy per-key disk/resource initialization and test cold concurrent first-hit under `-race` / TSan. |
| **Security** *(`ponytail-review` #1)* | `http.Error(w, err.Error(), code)` echoed raw `*os.PathError` strings into `404`/`500` responses, leaking full server directory paths. | Added `writeDBError` returning `http.StatusText(code)` and logging `5xx` errors server-side only. | Never write raw OS or internal errors into external HTTP/API error messages. |
| **Fault isolation** *(`ponytail-review` #2)* | `openTransitionLog` failure (read-only `./transitions` or corrupt `>= 16`-byte log) aborted `loadDBSnapshot`, causing `500` on all `manifest.bin` and `pak_*.bin` reads. | Log error and leave `logFile = nil` so reads stay `200`/`206` and telemetry POSTs return `507`. | Optional/best-effort subsystems (telemetry, caches, metrics) must degrade non-fatally and never break primary reads. |
| **Missing test** *(`ponytail-review` #3)* | Bounded 4,096-IP eviction loop in `checkRateLimit` was never exercised by tests (~15 IPs used). | Added 4,100-IP loop in `TestCorruptTelemetryLogDoesNotBreakReadsAndRateLimiterCapsEntries` asserting `len(limiters) <= 4096`. | Any memory/size cap or eviction branch needs one test that actually crosses the cap (`limit + k`). |
| **Dead code** *(`ponytail-review` #4)* | `Server.webDir` was assigned in `newServer` and never read (`webHandler` was used instead). | Deleted unused `webDir` field. | Check that every struct field and config option is read before committing. |

### Milestone 2 — Custom SQLite VFS (`src/sqlite_vfs/`, `242e5d4` → review fixes)

| Category | What went wrong | Fix applied | Reusable rule for future work |
|---|---|---|---|
| **Submodule traps** *(Architect check)* | `VfsClientContext` is an anonymous `typedef struct` (cannot be forward-declared); straddling-block Build Rotation returns `+bytes` (`< amt`) instead of `-2`; `vfs_fs_open` rejects leading `'/'`. | Forward-declare only `struct VfsFs;`; add `is_rotated_fn` check on partial reads; strip single leading `'/'` in `xFullPathname`. | Read upstream headers/implementations before locking FFI signatures or error-code checks. |
| **Epoch math bug** *(`ponytail-review` #1)* | `xCurrentTimeInt64` added `24405875000000LL` (`× 10^7` instead of `× 86,400,000` ms/day), shifting `unixepoch('now')` ~6,000 years into the past. | Corrected offset to `210866760000000LL` and added a `unixepoch('now')` assertion against `time(NULL)`. | Verify magic time/epoch constants against the callee's source (`sqlite3.c`) and test with wall-clock assertions. |
| **Sticky latch gap** *(`ponytail-review` #2)* | `stream_xRead` checked `backend_is_rotated` but not `g_state.build_rotated`, allowing follow-up reads when `is_rotated_fn` is `NULL` after a `-2` error. | Check `g_state.build_rotated || backend_is_rotated(&g_state)` at the top of `stream_xRead` and test follow-up reads. | When latching a sticky error state, check the local latch on every entry point—never rely solely on the peer callback. |
| **Missing cleanup test** *(`ponytail-review` #3)* | `streamdb_open` failure cleanup (`if (db) sqlite3_close(db)`) was never exercised in tests. | Added `streamdb_open(&fs, "missing.sqlite", &db)` check under ASan/TSan. | Always exercise error-cleanup paths that close/free partially initialized handles under ASan. |

### Milestone 3 — Binary Query & Bind Boundary (`stream_vfs.c`, `web/query_codec.mjs`, `afb3481` → `fdc903e` + review fixes)

| Category | What went wrong | Fix applied | Reusable rule for future work |
|---|---|---|---|
| **Parser bypass & UB** *(`ponytail-review` #1)* | Single second `sqlite3_prepare_v2(db, tail, ...)` stopped at the first `;`, so `"SELECT 1;; SELECT 2;"` bypassed multi-statement rejection; also called `sqlite3_finalize(stmt2)` before checking `stmt2 != NULL`. | Loop `while (tail && *tail != '\0')` advancing `tail = next_tail`, and check `stmt2 != NULL` before calling `sqlite3_finalize(stmt2)`. | Never assume a single parser pass skips empty delimiters (`;;`); never compare a pointer after freeing it. |
| **Header OOM DoS** *(`ponytail-review` #2)* | `decodeQueryResult` called `new Array(colCount)` and `new Array(rowCount)` before validating `bytes.length`, allowing corrupt 8-byte headers to OOM or return fake empty rows (`colCount = 0, rowCount > 0`). | Added upfront length checks (`colCount * 4` and `rowCount * colCount` vs remaining bytes) and inflated-count tests. | Always validate wire-header counts against remaining buffer length before allocating arrays/buffers. |
| **Missing cleanup tests** *(`ponytail-review` #3)* | `streamdb_query_bin` had no tests for empty/comment-only SQL, `;;` multi-statement, or mid-step Build Rotation buffer cleanup. | Added all three assertions under ASan/TSan in `test_query_bin_roundtrip_and_errors`. | Exercise every early-return and mid-loop failure branch of a C serializer under ASan. |

### Milestone 4 — Single-WASM Build, Worker Runtime & SDK (`e80c895` → `f36c3f8`)

| Category | What went wrong | Fix applied | Reusable rule for future work |
|---|---|---|---|
| **Zombie handle after crash** *(`ponytail-review` #1)* | Worker `error` rejected only in-flight calls and Worker B `FATAL` was ignored after `open()`, so subsequent `query()`/`getStats()` hung forever. | Added sticky `_fatalError` latch checked in `query()`, `_drainQueue()`, and `getStats()`. | Every fatal worker/channel event needs a sticky latch so future calls fail fast instead of hanging. |
| **OPFS close race** *(`ponytail-review` #2)* | `worker_b.js` flushed OPFS then awaited telemetry for `250 ms` before closing `opfsHandle`, leaving it writable during shutdown and unlocked late on timeout. | Detached `core.opfsHandle` and closed `opfsHandle` synchronously before awaiting telemetry. | Flush and close local exclusive storage locks synchronously before any network `await` during teardown. |
| **WASM32 `size_t` wrap & signed ptr** *(`ponytail-review` #3, #5)* | `maxResultBytes > 0xFFFFFFFF` wrapped modulo $2^{32}$ (`4 GiB` → `0` unlimited); `_streamdb_last_error` returns unwrapped signed WASM `i32`. | Bounded `maxResultBytes` to `0..0xFFFFFFFF` in `StreamDB.open` and coerced `ptr >>> 0` in `readCString`. | Always validate JS numbers against 32-bit unsigned limits (`0xFFFFFFFF`) and coerce raw WASM pointers with `>>> 0`. |
| **Memory cap & path consistency** *(`ponytail-review` #4, #6, #7)* | Tight `maxMemoryMB` raised `maximumPages` instead of shrinking the L1 pool; leading `'/'` in `dbPath` broke `_vfs_fs_stat`; telemetry `fetch` was deferred one microtask. | Sent `RETRY_SMALLER_POOL` when `requestedPages < initialPages`, stripped leading `'/'` before `_vfs_fs_stat`, and invoked telemetry `fetchImpl` synchronously. | Honor lower resource caps by shrinking allocations rather than clamping upward; normalize paths at one boundary; start `keepalive` fetches synchronously. |

### Milestones 5–6 — Sample DB, Playground, E2E & Geometry (`349eb99` → review fixes)

| Category | What went wrong | Fix applied | Reusable rule for future work |
|---|---|---|---|
| **UI switch race & DOM cap** *(`ponytail-review` #1, #3)* | Switching DB mid-query rejected the old query with `DB_CLOSED` and flashed an error on the new DB; unbounded `LIMIT`-less queries rendered unlimited `<tr>` rows. | Captured `db = currentDb` in `runQuery()`, ignored stale callbacks/errors, cleared `window.__streamdb` on close, and capped table rendering at 500 rows. | Guard every async UI callback against active-handle identity changes and cap synchronous DOM table rendering. |
| **Vacuous upper-bound check** *(`ponytail-review` #2)* | `coldNet.packBytes / totalDbBytes < 0.10` would pass even if `packBytes === 0` (blind network listener). | Asserted `coldNet.packBytes > 0` and exact equality with `coldPoint.stats.bytesTransferred`. | Pair `< X%` upper-bound budget checks with `> 0` lower bounds so broken measurement listeners cannot pass silently. |
| **Harness duplication & leaks** *(`ponytail-review` #4, #5)* | `startServer`/`resolveChromeExecutable` were duplicated between `e2e.test.mjs` and `bench_geometry.mjs`, startup failures ran outside `try/finally`, and `totalMs` was unused. | Extracted [scripts/e2e_harness.mjs](file:///home/nedjmo/stream-db/scripts/e2e_harness.mjs), moved `mkdtempSync` before `try/finally` cleanup, and removed unused `totalMs`. | Put temp-dir/process acquisition inside the cleanup `try/finally` block and share E2E/benchmark harnesses. |

### Full-Repo Audit (`ponytail-audit` fixes)

| Category | What went wrong | Fix applied | Reusable rule for future work |
|---|---|---|---|
| **Pool-shrink mismatch** *(`audit` #1, #5)* | `RETRY_SMALLER_POOL` halved `manifest.numSets` in JS but kept `hdrBytes[31] = 64`, so C `vfs_init_arena` initialized `ctrl->num_sets = 128` inside a `16`/`32 MB` slab (hanging reads & risking OOB). | Extracted [web/worker_b_runtime.mjs](file:///home/nedjmo/stream-db/web/worker_b_runtime.mjs), updated `hdrBytes[31] = geom.effectivePoolMB` on retry, and added unit + live Chromium `maxMemoryMB: 100` tests. | Whenever shrinking geometry on retry, update every header field read by the peer runtime (C/WASM), and test the retry path end-to-end. |
| **Mid-body 206 drop & doorbell hang** *(`audit` #2, #6)* | Mid-body `resp.arrayBuffer()` rejections escaped `runPass()` inside an unawaited doorbell loop, stalling Worker A for 15 s; `doorbellWorker` lacked `onerror` handlers. | Caught `resp.arrayBuffer()` failures in `createStreamDbFetch` (returning empty `ArrayBuffer` for clean frame rollback), attached `.catch()` to `startDoorbellLoop`, and wired `doorbellWorker.onerror` fallback. | Always guard async body reads and top-level worker loops so transient network errors roll back locally and fatal errors surface immediately. |
| **Telemetry tail alignment & close guard** *(`audit` #3, #4)* | Interrupted telemetry writes left unaligned trailing bytes after the 16-byte header on restart; `StreamDB.close()` could still fire `onBuildRotated` during its flush window. | Truncated `(size - 16) % recSize` on reopen and partial writes in `cmd/streamdb-server/main.go`; guarded Worker A/B handlers with `if (this._closed) return` in `streamdb_client.mjs`. | Always align append-only binary logs on reopen/error, and silence user callbacks once `close()` begins. |
| **Playground & harness polish** *(`audit` #7–#9)* | `web/index.html` ignored `catalog.json` `manifestUrl` and allowed overlapping `Ctrl+Enter` `runQuery()` calls; `startServer` timeout leaked the child server. | Passed derived `baseUrl` from `manifestUrl`, guarded `runQuery()` with `runBtn.disabled`, and killed `proc` on startup timeout in `e2e_harness.mjs`. | Honor advertised catalog URLs and kill spawned children on startup timeout before rejecting. |

---

## 3. Pre-Code Edge-Case Checklist (Upcoming Milestones)

### Milestone 2 — Custom SQLite VFS (`src/sqlite_vfs/`)
- [x] Keep `<stdatomic.h>`, `vfs_client.h`, and `vfs_fs.h` out of `.h` files (forward-declare `struct VfsFs;` only; `VfsClientContext` is an anonymous typedef in upstream `vfs_client.h`).
- [x] Set `pFile->pMethods = NULL` on **every** error return from `xOpen`; reject `-wal`, `-journal`, and write/create flags with `SQLITE_CANTOPEN`.
- [x] In `xRead`: distinguish true EOF (`offset + rc >= file_size` → zero-fill tail + `SQLITE_IOERR_SHORT_READ`) from mid-read partial error (`SQLITE_IOERR_READ`, **never** zero-fill).
- [x] Latch sticky `build_rotated = 1` on `VFS_FS_ERR_BUILD_ROTATED (-2)` or `is_rotated_fn` (for straddling-block reads); never call `vfs_fs_hint_cold` on SQLite pages.
- [x] Export `streamdb_vfs_client_ctx_size()` and `streamdb_vfs_fs_struct_size()` (never hardcode struct sizes in JS).
- [x] Verify native tests under both `-fsanitize=address,undefined` and `-fsanitize=thread` (including cold/concurrent arena miss-fill + mid-query build rotation).

### Milestone 3 — Binary Query & Bind Boundary (`stream_vfs.c`, `web/query_codec.mjs`)
- [x] Reject multi-statement SQL explicitly (loop `sqlite3_prepare_v2` over `pzTail` so `;;` cannot bypass).
- [x] Check every `malloc`/`realloc` for `NULL`, free partial buffers, and return `SQLITE_NOMEM` leaving `sqlite3*` healthy for subsequent queries.
- [x] Use `memcpy` / byte-shift LE helpers (no unaligned pointer casts); round-trip `NULL`, unsafe `INT64` (`BigInt`), `FLOAT64`, UTF-8 `TEXT` (`SharedArrayBuffer`-safe), and `0x00..0xFF` `BLOB`.
- [x] Always free the C result buffer inside JS `try / finally` even if decoding throws *(enforced in `web/worker_a_core.mjs`, Milestone 4.3)*.

### Milestone 4 — Single-WASM Build, Worker A/B & SDK (`Makefile`, `web/`)
- [x] Main thread (`streamdb_client.mjs`) never touches `SharedArrayBuffer`, `wasmMemory.buffer`, or `Atomics.wait()`.
- [x] `worker_b.js`: strip `/packs/` → `${baseUrl}/pak_*`, map telemetry `404`/`405` → `507`, tally `bytesTransferred`/`packRequests` without consuming `resp.arrayBuffer()`, partition OPFS by `cache_${dbId}.opfs` with **Stream-Only Mode** fallback.
- [x] `worker_a.js` / `worker_a_core.mjs`: omit upstream's unused `4 MiB` `scratchBufPtr`, honor `maxMemoryMB` override and `RETRY_SMALLER_POOL` (`64 → 32 → 16 MB`).
- [x] `db.close()`: reject queued queries immediately with `DatabaseClosedError` (`DB_CLOSED`), cap telemetry flush + OPFS close wait at `<= 1000 ms`, then unconditionally `terminate()` both workers.

### Milestones 5–6 — Sample DB, Playground, E2E & Geometry Bake-Off
- [x] Keep `web/` symlinks into `externals/vfs-streamer/client/web/` intact and `data/` gitignored.
- [x] Install Playwright with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install`; launch Chromium with `--no-sandbox --enable-features=SharedArrayBuffer`.
- [x] Verify `< 10%` cold point-lookup bytes via both HUD and Playwright network listener, `0` pack fetches on warm reload and `demo → secondary → demo`, and clean `BuildRotatedError` on simulated `404` pack.

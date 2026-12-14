# AGENTS.md — stream-db

`stream-db` is a thin project repo around the `wasm-block-streamer` submodule. The root
currently holds docs and empty scaffolding (`cmd/streamdb-server/`, `src/sqlite_vfs/`,
`internals/`, `scripts/`); the working engine lives in `externals/vfs-streamer/`.
`PLAN.md` is the design roadmap, not implemented code.

## Where things are

- `PLAN.md` — intended architecture and step-by-step plan for the SQLite-in-the-browser VFS.
- `externals/vfs-streamer/` — pinned submodule (`a3b8bd6`, branch `main`). It has its own
  `AGENTS.md`, `docs/` and `guide.md`; read those before touching engine code.
- `web/` — only relative symlinks into the submodule (`vfs_offsets.js`, `worker_b_core.mjs`,
  `doorbell_worker.js`, `hud_overlay.mjs`); Go's `http.FileServer` forbids `../` traversal,
  so never replace them with copies.
- `.research/` — unrelated, untracked research notes. Ignore unless the task is about them.
- No CI config, no `opencode.json`. `externals/sqlite/` is populated via
  `scripts/fetch_sqlite.sh` (pinned SQLite 3.55.0; `sqlite3.c`/`sqlite3.h` are gitignored,
  `VERSION.txt` is tracked).

## Toolchain

- Go 1.27.4 is installed; root `go.mod` declares 1.22, the submodule's `go.mod` requires 1.27.4.
- Emscripten lives at `~/.local/share/emsdk`; `emcc` is NOT on PATH until you run
  `source ~/.local/share/emsdk/emsdk_env.sh`.
- Playwright Chromium is under `~/.cache/ms-playwright/` (currently `chromium-1248`);
  launch with `--no-sandbox --enable-features=SharedArrayBuffer`. When installing npm
  dependencies, run `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install` to reuse the cached browser.

## Commands

- Root: `make server` builds the submodule's `markov-pack` into `bin/`; nothing else is wired yet.
- Engine verification (run inside `externals/vfs-streamer/`, in this order):
  1. `go test -count=1 -v -race ./...`
  2. `make -C client/vfs check-offsets` (ABI codegen gate)
  3. `make -C client/vfs test` (C + ThreadSanitizer)
  4. `make -C client/vfs bench` (must be built WITHOUT TSan)
  5. `node --test client/web/worker_b_core.test.mjs` and
     `node --test client/web/webgpu_streamer_core.test.mjs`
  6. `make -C client/vfs wasm` (needs emsdk)
  7. `node client/web/web_e2e_test.mjs` (headless Chromium)
- Single Go test: `go test -v -race -run TestCompileDir ./internal/manifest/...`
- Single JS test: `node --test --test-name-pattern="J4" client/web/worker_b_core.test.mjs`

## Submodule & generated code

- Never patch `externals/vfs-streamer` from this repo. Fix it upstream, then bump the pointer.
- `client/web/vfs_offsets.js` is generated from `vfs_client.h`/`vfs_fs.h` by
  `client/vfs/gen_offsets.c`; never hand-edit it. `make -C client/vfs check-offsets`
  fails on drift.

## Runtime invariants (for stream-db code, from PLAN.md)

- Every HTML/worker/WASM response must carry `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`; HTTPS is required off localhost.
- Partition OPFS by `dbId` (`cache_${dbId}.opfs`) so switching databases never wipes cached blocks.
- The browser main thread must NEVER touch `wasmMemory.buffer`, the shared slab, or call
  `Atomics.wait()`.
- Confine C11 atomic headers (`vfs_client.h`, `vfs_fs.h`) to `.c`/`.cpp` units; forward-declare
  `struct VfsFs;` in `.h` files.
- Chunk reads in `<= VFS_FS_READ_SLICE_MAX` (64 MiB) slices on wasm32.
- Never call `vfs_fs_hint_cold` on SQLite pages (it cannot distinguish interior/leaf B-tree
  pages and risks evicting hot index/root pages).
- `SQLITE_THREADSAFE=0` requires strict single-thread Worker A confinement: no second
  pthread may ever call SQLite.
- Export `streamdb_vfs_client_ctx_size()` / `streamdb_vfs_fs_struct_size()` from
  `src/sqlite_vfs/stream_vfs.c` over hardcoding struct sizes in JS (never patch the submodule).

## Artifacts

Gitignored, never commit: `build/`, `bin/`, `data/`, `transitions/`, `*.bin`, `*.db`, `*.wasm`, `*.log`.

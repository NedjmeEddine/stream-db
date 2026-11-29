# AGENTS.md — Developer & Agent Guide for stream-db

`stream-db` pairs `wasm-block-streamer` (`externals/vfs-streamer`, pinned at `a3b8bd6`) with a browser SQLite VFS and a Go HTTP 206 server.

---

## 1. Environment & Toolchain

* **Go 1.22+:** Root `go.mod` builds `./cmd/streamdb-server` (zero third-party deps). Submodule `externals/vfs-streamer` has its own `go.mod` (`markov-pack`, `tile-gen`).
* **Emscripten (`emcc` / `em++`):** Installed at `~/.local/share/emsdk`. Activate before `make wasm`:
  ```bash
  source ~/.local/share/emsdk/emsdk_env.sh
  ```
* **Playwright Chromium:** Cached at `~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`. Launch with `--no-sandbox` and `--enable-features=SharedArrayBuffer`.

---

## 2. Submodule & Static Asset Rules

* **Never patch `externals/vfs-streamer` from this repo.** Keep `externals/vfs-streamer` unmodified at upstream commits (`a3b8bd6+`). If VFS core changes are needed, commit and push in `externals/vfs-streamer` first, then bump the submodule pointer here.
* **Web Static Files:** Go's `http.FileServer` forbids `../` traversal. Shared upstream scripts in `web/` (`vfs_offsets.js`, `worker_b_core.mjs`, `doorbell_worker.js`, `hud_overlay.mjs`) are symlinked into `web/`.

---

## 3. Core Runtime Invariants

1. **Cross-Origin Isolation & OPFS Partitioning:**
   * Every HTML/worker/WASM response must include `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (plus HTTPS off `localhost`).
   * Partition OPFS by `dbId` (`cache_${dbId}.opfs`) so switching databases never wipes cached blocks on `BuildEtagHash` mismatch.
2. **Strict SAB Isolation:**
   * The browser Main Thread must never directly access `wasmMemory.buffer`, the shared slab, or call `Atomics.wait()`.
3. **Header & `wasm32` Hygiene:**
   * Confine C11 atomic headers (`vfs_client.h`, `vfs_fs.h`) to `.c`/`.cpp` units; forward-declare `struct VfsFs;` in `.h` files.
   * Chunk reads in `<= VFS_FS_READ_SLICE_MAX` (64 MiB) slices on `wasm32`.
   * Allocate `VfsClientContext` and `VfsFs` in JS using `_vfs_client_ctx_size()` and `_vfs_fs_struct_size()`.

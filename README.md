# stream-db

Local-first, read-heavy SQLite in the browser powered by [`wasm-block-streamer`](externals/vfs-streamer) (HTTP 206 + OPFS + `SharedArrayBuffer` L1 page cache + Markov prefetching).

## Layout

- `externals/vfs-streamer/` — Upstream `wasm-block-streamer` submodule (unmodified)
- `src/sqlite_vfs/` — SQLite VFS adapter backed by `VfsFs` / `VfsClientContext`
- `cmd/streamdb-server/` — Stateless Go HTTP 206 & COOP/COEP server
- `web/` — Browser workers, client SDK, and shared VFS symlinks
- `scripts/` — Tooling & sample DB helpers

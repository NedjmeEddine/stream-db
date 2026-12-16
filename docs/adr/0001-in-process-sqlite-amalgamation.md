# Compile SQLite Amalgamation In-Process Instead of Official sqlite-wasm

We compile the pinned SQLite 3.55.0 C amalgamation directly with `vfs_client.c` and `vfs_fs.c` into one WebAssembly module in Worker A, rather than adopting `@sqlite.org/sqlite-wasm` (`opfs` or `opfs-sahpool`). Every SQLite `xRead` hits the in-process L1 page pool directly in C without crossing into JavaScript, and our Worker B shell keeps full control over per-**Database** OPFS cache partitioning.

## Considered Options
- **Official `sqlite-wasm` OPFS VFS:** Routes every page read across a JS-boundary synchronous proxy into writable OPFS storage, contradicting zero-IPC streaming reads.
- **`opfs-sahpool`:** Lacks filesystem transparency (stored names differ from client names) and requires pool capacity ≥ 2× open databases, conflicting with per-**Database** OPFS partitioning.

## Consequences
- `stream-db` owns `src/sqlite_vfs/stream_vfs.c` (read-only `SQLITE_IOCAP_IMMUTABLE` VFS) and the Emscripten build flags (`SQLITE_OS_OTHER=1`, `SQLITE_THREADSAFE=0`, `SQLITE_TEMP_STORE=3`).
- `SQLITE_THREADSAFE=0` requires strict single-thread confinement inside Worker A.

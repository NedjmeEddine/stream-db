# Cold-Start Manifests in v1 and No Cold-Hinting on SQLite Pages

v1 ships cold-start **Manifests** (which automatically prefetch sequential run-ahead **Blocks**) with passive, best-effort telemetry recording, deferring automated offline Markov retraining to v2. In addition, `stream_vfs.c` must never call `vfs_fs_hint_cold` on SQLite **Pages**.

## Considered Options
- **Operate the full Markov retrain loop in v1:** Currently `markov-pack` rewrites every **Pack** on each retrain and requires a writable telemetry collector, breaking pure static CDN hosting (S3/R2/GitHub Pages).
- **Cold-hint scanned SQLite Pages:** `vfs_fs_hint_cold` operates on **Archive** **Blocks** without knowing SQLite B-tree page types; calling it risks evicting hot interior/root index **Pages** from L1 **Frames**.

## Consequences
- Packed **Databases** work on static CDNs with zero server code; non-2xx telemetry responses (`404`/`405`/`413`/`507`) silently disable telemetry without affecting queries.
- `vfs_fs_hint_cold` remains unused in `stream-db` (reserved in upstream `wasm-block-streamer` for one-shot GPU assets).

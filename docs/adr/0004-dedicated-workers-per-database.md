# Dedicated Worker A/B Pair Per Open Database with Stream-Only Fallback

Each `StreamDB.open()` spawns an isolated Worker A + Worker B pair with its own L1 **Frame** pool and per-**Database** OPFS cache file, rather than hot-swapping **Manifests** inside long-lived workers. If a second browser tab opens the same **Database** and hits OPFS exclusive-lock contention (`NoModificationAllowedError`), Worker B degrades to **Stream-Only Mode** instead of failing to open.

## Considered Options
- **Hot-swap arenas inside persistent workers:** Upstream `worker_b.js` has no swap message and runs an infinite doorbell loop; hot-swapping risks leaking stale **Frames**, OPFS handles, or SQLite state across **Databases**.
- **Fail open on OPFS lock contention:** Breaks opening the same web app in two browser tabs simultaneously.

## Consequences
- Switching **Databases** requires closing the old instance (`await dbA.close()`) before opening the next one so the exclusive OPFS lock is released cleanly.
- `db.getStats()` exposes `opfsMode` (`'persistent'` vs `'stream-only'`) so apps can see whether local disk caching is active.

# Binary Query Wire Format (`STREAMDB_RES_V1`) Instead of JSON

`streamdb_query_bin` serializes query results into a compact little-endian binary buffer (`NULL`, `INT64`, `FLOAT64`, `TEXT`, `BLOB`) decoded once in Worker A by `web/query_codec.mjs`, rather than serializing JSON in C. This preserves raw binary `BLOB` bytes (`0x00..0xFF`) and 64-bit integers losslessly while avoiding per-cell WASM-to-JS boundary crossings.

## Considered Options
- **JSON string from C (`streamdb_query_json`):** SQLite's JSON functions reject `BLOB` values, arbitrary bytes require base64 inflation/ambiguity, and 64-bit integers lose precision in JS numbers.
- **Per-cell WASM stepping from JS:** Requires one FFI call per cell and careful copying around `ALLOW_MEMORY_GROWTH` heap-view detachment.

## Consequences
- Worker A copies `BLOB` cells into standalone `Uint8Array`s and transfers their `ArrayBuffer`s to the main thread via `postMessage` transfer lists, freeing the C result buffer in a `finally` block.

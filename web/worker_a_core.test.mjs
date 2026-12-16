import test from 'node:test';
import assert from 'node:assert/strict';

import * as Offsets from './vfs_offsets.js';
import { TAG_BLOB, TAG_TEXT } from './query_codec.mjs';
import { WorkerACore } from './worker_a_core.mjs';

function makeFakeWasmHarness(opts = {}) {
    let mem = new WebAssembly.Memory({ initial: 4, maximum: 8, shared: true });
    let bump = 1024;
    const allocs = new Map();
    const frees = [];
    const streamdbFrees = [];
    let mountCalls = 0;
    let queryCalls = 0;
    let closedDb = 0;
    let unmountedFs = 0;
    let rotated = 0;
    let lastErrcode = 0;
    let lastErrPtr = 0;

    function alloc(size, align = 8) {
        bump = Math.ceil(bump / align) * align;
        const ptr = bump;
        bump += Math.max(8, size);
        if (bump > mem.buffer.byteLength) {
            const needPages = Math.ceil((bump - mem.buffer.byteLength) / 65536);
            mem.grow(needPages);
        }
        allocs.set(ptr, size);
        return ptr;
    }

    function writeCString(str) {
        const bytes = new TextEncoder().encode(str + '\0');
        const ptr = alloc(bytes.length);
        new Uint8Array(mem.buffer, ptr, bytes.length).set(bytes);
        return ptr;
    }

    const mod = {
        _aligned_alloc(align, size) {
            return alloc(size, align);
        },
        _malloc(size) {
            return alloc(size, 8);
        },
        _free(ptr) {
            frees.push(ptr);
        },
        _streamdb_free(ptr) {
            streamdbFrees.push(ptr);
        },
        _streamdb_vfs_client_ctx_size() {
            return 48; // intentionally distinct from upstream's hardcoded 64
        },
        _streamdb_vfs_fs_struct_size() {
            return 3136; // intentionally distinct from upstream's hardcoded 8192
        },
        _vfs_init_arena(_ctxPtr, _arenaPtr, _hdrPtr) {
            return 0;
        },
        _vfs_fs_mount(_fsPtr, _ctxPtr, _tocPtr, tocCap, _flags, reqOutPtr) {
            mountCalls++;
            if (opts.requireTocBytes && tocCap < opts.requireTocBytes) {
                new DataView(mem.buffer, reqOutPtr, 4).setUint32(0, opts.requireTocBytes, true);
                return Offsets.VFS_FS_ERR_BUF_TOO_SMALL;
            }
            return 0;
        },
        _vfs_fs_unmount(fsPtr) {
            unmountedFs = fsPtr;
            return 0;
        },
        _vfs_fs_stat(_fsPtr, pathPtr, sizeOutPtr) {
            const u8 = new Uint8Array(mem.buffer);
            let end = pathPtr;
            while (u8[end] !== 0) end++;
            const path = new TextDecoder().decode(u8.slice(pathPtr, end));
            if (path.startsWith('/')) return Offsets.VFS_FS_ERR_INVALID_PATH;
            new DataView(mem.buffer, sizeOutPtr, 8).setBigUint64(0, BigInt(opts.dbSize ?? 15_000_000), true);
            return 0;
        },
        _streamdb_open(_fsPtr, _pathPtr, dbOutPtr) {
            if (opts.openError) {
                lastErrcode = 14;
                lastErrPtr = writeCString(opts.openError);
                return 14;
            }
            new DataView(mem.buffer, dbOutPtr, 4).setUint32(0, 0x1234, true);
            return 0;
        },
        _streamdb_close(dbPtr) {
            closedDb = dbPtr;
            return 0;
        },
        _streamdb_is_build_rotated() {
            return rotated;
        },
        _streamdb_last_errcode() {
            return lastErrcode;
        },
        _streamdb_last_error() {
            return lastErrPtr;
        },
        _streamdb_query_bin(_dbPtr, _sqlPtr, _paramsPtr, _paramsLen, _maxRes, outBufPtr, outLenPtr) {
            queryCalls++;
            if (opts.onQuery) {
                return opts.onQuery({
                    mem,
                    alloc,
                    writeCString,
                    outBufPtr,
                    outLenPtr,
                    setRotated(v) { rotated = v; },
                    setError(code, msg) { lastErrcode = code; lastErrPtr = writeCString(msg); },
                });
            }
            return 0;
        },
    };

    return {
        get mem() { return mem; },
        setMem(m) { mem = m; },
        mod,
        allocs,
        frees,
        streamdbFrees,
        get mountCalls() { return mountCalls; },
        get queryCalls() { return queryCalls; },
        get closedDb() { return closedDb; },
        get unmountedFs() { return unmountedFs; },
    };
}

function buildSampleResultBytes() {
    // 2 cols: "name" (TEXT "hi"), "bin" (BLOB [0x00, 0xff])
    const enc = new TextEncoder();
    const col1 = enc.encode('name');
    const col2 = enc.encode('bin');
    const txt = enc.encode('hi');
    const blob = new Uint8Array([0x00, 0xff]);
    const total = 8 + (4 + col1.length) + (4 + col2.length) + (1 + 4 + txt.length) + (1 + 4 + blob.length);
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    let off = 0;
    dv.setUint32(off, 2, true); off += 4;
    dv.setUint32(off, 1, true); off += 4;
    dv.setUint32(off, col1.length, true); off += 4;
    out.set(col1, off); off += col1.length;
    dv.setUint32(off, col2.length, true); off += 4;
    out.set(col2, off); off += col2.length;
    out[off++] = TAG_TEXT;
    dv.setUint32(off, txt.length, true); off += 4;
    out.set(txt, off); off += txt.length;
    out[off++] = TAG_BLOB;
    dv.setUint32(off, blob.length, true); off += 4;
    out.set(blob, off);
    return out;
}

test('WorkerACore retries smaller pool on Memory OOM, respects maxMemoryMB, and uses exported struct sizes without 4 MiB scratch', async () => {
    const h = makeFakeWasmHarness();
    const toMain = [];
    const toB = [];
    const memCalls = [];

    const core = new WorkerACore({
        createMemory(desc) {
            memCalls.push(desc);
            if (memCalls.length === 1) {
                throw new RangeError('could not allocate memory');
            }
            return h.mem;
        },
        async createModule() {
            return h.mod;
        },
        postToMain(msg, transfer) {
            toMain.push({ msg, transfer });
        },
        postToWorkerB(msg) {
            toB.push(msg);
        },
    });

    core.configure({ maxMemoryMB: 512, maxResultBytes: 0 });
    await core.handleWorkerBMessage({
        type: 'GEOMETRY',
        manifestHeaderBytes: new Uint8Array(32),
        effectivePoolMB: 64,
        arenaBytes: 64 * 1024,
    });

    assert.equal(memCalls[0].initial, 1025);
    assert.equal(memCalls[0].maximum, 8192);
    assert.equal(memCalls[0].shared, true);
    assert.equal(toB[0].type, 'RETRY_SMALLER_POOL');

    await core.handleWorkerBMessage({
        type: 'GEOMETRY',
        manifestHeaderBytes: new Uint8Array(32),
        effectivePoolMB: 32,
        arenaBytes: 64 * 1024,
    });

    assert.equal(toB[1].type, 'ARENA_READY');
    // Verify exported struct sizes were requested, and no 4 MiB scratch buffer was allocated
    const sizes = Array.from(h.allocs.values());
    assert.ok(sizes.includes(48));
    assert.ok(sizes.includes(3136));
    assert.ok(!sizes.includes(4 * 1024 * 1024));
});

test('WorkerACore requests RETRY_SMALLER_POOL when maxMemoryMB is tighter than initial pool + base heap', async () => {
    const h = makeFakeWasmHarness();
    const toB = [];
    const memCalls = [];

    const core = new WorkerACore({
        createMemory(desc) {
            memCalls.push(desc);
            return h.mem;
        },
        createModule: async () => h.mod,
        postToMain: () => {},
        postToWorkerB: (msg) => toB.push(msg),
    });

    core.configure({ maxMemoryMB: 65 });
    // 2 MiB arena -> initialPages = 1024 + 32 = 1056 > 1040 (65 MiB)
    await core.handleWorkerBMessage({
        type: 'GEOMETRY',
        manifestHeaderBytes: new Uint8Array(32),
        effectivePoolMB: 64,
        arenaBytes: 32 * 65536,
    });
    assert.equal(memCalls.length, 0);
    assert.equal(toB[0].type, 'RETRY_SMALLER_POOL');

    // 64 KiB arena -> initialPages = 1024 + 1 = 1025 <= 1040 -> succeeds at maximum 1040
    await core.handleWorkerBMessage({
        type: 'GEOMETRY',
        manifestHeaderBytes: new Uint8Array(32),
        effectivePoolMB: 32,
        arenaBytes: 65536,
    });
    assert.equal(memCalls.length, 1);
    assert.equal(memCalls[0].initial, 1025);
    assert.equal(memCalls[0].maximum, 1040);
    assert.equal(toB[1].type, 'ARENA_READY');
});

test('WorkerACore grows TOC buffer on -103, reads fresh view after memory.grow(), transfers BLOBs, and frees in finally', async () => {
    let payloadPtr = 0;
    const h = makeFakeWasmHarness({
        requireTocBytes: 131072,
        dbSize: 15_123_456,
        onQuery({ mem, alloc, outBufPtr, outLenPtr }) {
            const payload = buildSampleResultBytes();
            // Force WebAssembly.Memory.grow() during query so old SAB views would miss the buffer!
            mem.grow(1);
            payloadPtr = alloc(payload.length);
            new Uint8Array(mem.buffer, payloadPtr, payload.length).set(payload);
            const dv = new DataView(mem.buffer);
            dv.setUint32(outBufPtr, payloadPtr, true);
            dv.setUint32(outLenPtr, payload.length, true);
            return 0;
        },
    });

    const toMain = [];
    const core = new WorkerACore({
        createMemory: () => h.mem,
        createModule: async () => h.mod,
        postToMain: (msg, transfer = []) => toMain.push({ msg, transfer }),
        postToWorkerB: () => {},
    });

    await core.handleWorkerBMessage({
        type: 'GEOMETRY',
        manifestHeaderBytes: new Uint8Array(32),
        effectivePoolMB: 16,
        arenaBytes: 64 * 1024,
    });

    core.handleMainMessage({ type: 'OPEN_DB', id: '1', dbPath: '/db.sqlite' });
    assert.equal(h.mountCalls, 2);
    assert.deepEqual(toMain[0].msg, {
        type: 'OPEN_DB_RES',
        id: '1',
        ok: true,
        totalDbBytes: 15_123_456,
    });

    core.handleMainMessage({
        type: 'QUERY',
        id: '2',
        sql: 'SELECT name, bin FROM t WHERE id = ?',
        paramsBytes: new Uint8Array([0, 0, 0, 0]),
    });

    const qRes = toMain[1];
    assert.equal(qRes.msg.type, 'QUERY_RES');
    assert.equal(qRes.msg.ok, true);
    assert.deepEqual(qRes.msg.columns, ['name', 'bin']);
    assert.equal(qRes.msg.rowCount, 1);
    assert.equal(qRes.msg.rows[0][0], 'hi');
    assert.deepEqual(qRes.msg.rows[0][1], new Uint8Array([0x00, 0xff]));
    assert.equal(qRes.transfer.length, 1);
    assert.equal(qRes.transfer[0], qRes.msg.rows[0][1].buffer);
    assert.ok(h.streamdbFrees.includes(payloadPtr));
});

test('WorkerACore always calls _streamdb_free in finally when decoding throws, handles BUILD_ROTATED and CLOSE_DB', async () => {
    let corruptPtr = 0;
    let step = 0;
    const h = makeFakeWasmHarness({
        onQuery({ mem, alloc, outBufPtr, outLenPtr, setRotated, setError }) {
            step++;
            if (step === 1) {
                // Corrupt truncated 3-byte buffer causes decodeQueryResult to throw
                corruptPtr = alloc(3);
                new Uint8Array(mem.buffer, corruptPtr, 3).set([1, 2, 3]);
                const dv = new DataView(mem.buffer);
                dv.setUint32(outBufPtr, corruptPtr, true);
                dv.setUint32(outLenPtr, 3, true);
                return 0;
            }
            setRotated(1);
            setError(10, 'disk I/O error');
            return 10;
        },
    });

    const toMain = [];
    const core = new WorkerACore({
        createMemory: () => h.mem,
        createModule: async () => h.mod,
        postToMain: (msg, transfer = []) => toMain.push({ msg, transfer }),
        postToWorkerB: () => {},
    });

    await core.handleWorkerBMessage({
        type: 'GEOMETRY',
        manifestHeaderBytes: new Uint8Array(32),
        effectivePoolMB: 16,
        arenaBytes: 64 * 1024,
    });
    core.handleMainMessage({ type: 'OPEN_DB', id: '1', dbPath: '/db.sqlite' });

    // Query 1: decode throws -> _streamdb_free MUST still be called!
    core.handleMainMessage({ type: 'QUERY', id: '2', sql: 'SELECT 1' });
    assert.ok(h.streamdbFrees.includes(corruptPtr));
    assert.equal(toMain[1].msg.type, 'QUERY_RES');
    assert.equal(toMain[1].msg.ok, false);
    assert.match(toMain[1].msg.error, /truncated/i);

    // Query 2: Build Rotation -> posts BUILD_ROTATED once + rotated: true
    core.handleMainMessage({ type: 'QUERY', id: '3', sql: 'SELECT 2' });
    const rotatedEvents = toMain.filter((x) => x.msg.type === 'BUILD_ROTATED');
    assert.equal(rotatedEvents.length, 1);
    const q3 = toMain.find((x) => x.msg.type === 'QUERY_RES' && x.msg.id === '3');
    assert.equal(q3.msg.ok, false);
    assert.equal(q3.msg.rotated, true);

    // Query 3: sticky rotated latch fails fast without calling C
    const beforeCalls = h.queryCalls;
    core.handleMainMessage({ type: 'QUERY', id: '4', sql: 'SELECT 3' });
    assert.equal(h.queryCalls, beforeCalls);
    const q4 = toMain.find((x) => x.msg.type === 'QUERY_RES' && x.msg.id === '4');
    assert.equal(q4.msg.ok, false);
    assert.equal(q4.msg.rotated, true);

    // CLOSE_DB closes sqlite3* and unmounts VfsFs
    core.handleMainMessage({ type: 'CLOSE_DB' });
    assert.equal(h.closedDb, 0x1234);
    assert.ok(h.unmountedFs > 0);
});

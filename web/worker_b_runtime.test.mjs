import test from 'node:test';
import assert from 'node:assert/strict';

import { WorkerBRuntime } from './worker_b_runtime.mjs';

function makeValidManifestBuf({ totalBlocks = 4, blockShift = 16, defaultPoolMB = 64, topK = 2, neighborIdBytes = 2 } = {}) {
    const blockSize = 1 << blockShift;
    const archiveByteSize = BigInt(totalBlocks) * BigInt(blockSize);
    const totalLen = 32 + totalBlocks * topK * neighborIdBytes;
    const buf = new ArrayBuffer(totalLen);
    const dv = new DataView(buf);
    dv.setUint32(0, 0x4D534656, true); // "VFSM"
    dv.setUint16(4, 1, true);
    dv.setUint16(6, topK, true);
    dv.setBigUint64(8, archiveByteSize, true);
    dv.setBigUint64(16, 0x0102030405060708n, true);
    dv.setUint32(24, totalBlocks, true);
    dv.setUint8(28, blockShift);
    dv.setUint8(29, neighborIdBytes);
    dv.setUint8(30, 0);
    dv.setUint8(31, defaultPoolMB);
    new Uint8Array(buf, 32).fill(0xFF);
    return buf;
}

function makeFakePort() {
    const sent = [];
    return {
        sent,
        onmessage: null,
        postMessage(msg) {
            sent.push(msg);
        },
        emit(data) {
            return this.onmessage ? this.onmessage({ data }) : undefined;
        },
    };
}

test('WorkerBRuntime updates manifestHeaderBytes[31] across RETRY_SMALLER_POOL (64 -> 32 -> 16 -> FATAL)', async () => {
    const manifestBuf = makeValidManifestBuf({ defaultPoolMB: 64 });
    const toMain = [];
    const portA = makeFakePort();

    const rt = new WorkerBRuntime({
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            async arrayBuffer() {
                return manifestBuf.slice(0);
            },
        }),
        storage: null,
        postToMain: (m) => toMain.push(m),
    });

    await rt.handleMainMessage({ type: 'INIT', dbId: 'demo', port: portA });

    assert.equal(portA.sent.length, 1);
    assert.equal(portA.sent[0].type, 'GEOMETRY');
    assert.equal(portA.sent[0].effectivePoolMB, 64);
    assert.equal(portA.sent[0].manifestHeaderBytes[31], 64);

    // Retry 1: 64 -> 32 MB
    await portA.emit({ type: 'RETRY_SMALLER_POOL', reason: 'exceeds maxMemoryMB' });
    assert.equal(portA.sent.length, 2);
    assert.equal(portA.sent[1].effectivePoolMB, 32);
    assert.equal(portA.sent[1].manifestHeaderBytes[31], 32);

    // Retry 2: 32 -> 16 MB
    await portA.emit({ type: 'RETRY_SMALLER_POOL', reason: 'exceeds maxMemoryMB' });
    assert.equal(portA.sent.length, 3);
    assert.equal(portA.sent[2].effectivePoolMB, 16);
    assert.equal(portA.sent[2].manifestHeaderBytes[31], 16);

    // Retry 3 at 16 MB floor -> FATAL
    await portA.emit({ type: 'RETRY_SMALLER_POOL', reason: 'oom' });
    assert.equal(portA.sent.length, 3);
    assert.equal(toMain.length, 1);
    assert.equal(toMain[0].type, 'FATAL');
    assert.match(toMain[0].reason, /minimum 16 MB pool/);
});

test('WorkerBRuntime closes OPFS before awaiting telemetry on CLOSE and posts FATAL on runPass error', async () => {
    const manifestBuf = makeValidManifestBuf({ defaultPoolMB: 16 });
    const events = [];
    const toMain = [];
    const portA = makeFakePort();

    let resolveTelem;
    const telemPromise = new Promise((r) => { resolveTelem = r; });

    const fakeOpfsHandle = {
        close() {
            events.push('opfs.close');
        },
    };
    const fakeStorage = {
        async getDirectory() {
            return {
                async getFileHandle() {
                    return {
                        async createSyncAccessHandle() {
                            return fakeOpfsHandle;
                        },
                    };
                },
            };
        },
    };

    const rt = new WorkerBRuntime({
        fetchImpl: async (url) => {
            if (url.endsWith('/manifest.bin')) {
                return { ok: true, status: 200, async arrayBuffer() { return manifestBuf.slice(0); } };
            }
            events.push('telem.fetch');
            return telemPromise;
        },
        storage: fakeStorage,
        postToMain: (m) => toMain.push(m),
        waitAsync: () => ({ async: true, value: new Promise(() => {}) }),
        telemCloseWaitMs: 500,
        createCore: (opts) => ({
            opfsEnabled: true,
            opfsHandle: opts.opfsHandle,
            pendingDemand: new Set(),
            blocksWrittenSinceFlush: 0,
            i32: new Int32Array(new SharedArrayBuffer(64)),
            async runPass() {
                return 0;
            },
            idleOPFSWriteBehind() {
                events.push('opfs.writeBehind');
            },
            flushOPFS() {
                events.push('opfs.flush');
            },
            flushTelemetry() {
                events.push('telem.flush');
                opts.fetchFn('/telemetry/transitions?build=0102030405060708', { method: 'POST' });
            },
            getHudSnapshot() {
                return { l1Hits: 0n, l1Misses: 0n, l2OpfsHits: 0, networkFetches: 0, totalStallNs: 0n, totalFrames: 0, totalBlocks: 4, blockShift: 16, frameStates: new Uint8Array(0) };
            },
        }),
    });

    await rt.handleMainMessage({ type: 'INIT', dbId: 'demo', port: portA });
    await portA.emit({ type: 'ARENA_READY', wasmMemory: { buffer: new SharedArrayBuffer(64) }, arenaOffset: 0 });

    const closeP = rt.handleMainMessage({ type: 'CLOSE', reason: 'close' });
    // Before telemetry resolves, OPFS MUST already be flushed and closed
    assert.deepEqual(events, ['opfs.writeBehind', 'opfs.flush', 'opfs.close', 'telem.flush', 'telem.fetch']);
    assert.equal(toMain.some((m) => m.type === 'TELEM_FLUSHED'), false);

    resolveTelem({ status: 202, ok: true });
    await closeP;
    assert.equal(toMain.some((m) => m.type === 'TELEM_FLUSHED'), true);
});

test('WorkerBRuntime posts FATAL if runPass throws and falls back cleanly if doorbell worker errors', async () => {
    const manifestBuf = makeValidManifestBuf({ defaultPoolMB: 16 });
    const toMain = [];
    const portA = makeFakePort();
    let runPassCalls = 0;

    const rt = new WorkerBRuntime({
        fetchImpl: async () => ({ ok: true, status: 200, async arrayBuffer() { return manifestBuf.slice(0); } }),
        storage: null,
        postToMain: (m) => toMain.push(m),
        waitAsync: null,
        createDoorbellWorker: () => ({
            onmessage: null,
            onerror: null,
            terminated: false,
            postMessage() {
                queueMicrotask(() => {
                    if (this.onerror) this.onerror(new Error('failed to load doorbell_worker.js'));
                });
            },
            terminate() {
                this.terminated = true;
            },
        }),
        createCore: () => ({
            opfsEnabled: false,
            pendingDemand: new Set(),
            blocksWrittenSinceFlush: 0,
            i32: new Int32Array(new SharedArrayBuffer(64)),
            async runPass() {
                runPassCalls++;
                throw new Error('boom in runPass');
            },
            idleOPFSWriteBehind() {},
            flushOPFS() {},
            flushTelemetry() {},
        }),
    });

    await rt.handleMainMessage({ type: 'INIT', dbId: 'demo', port: portA });
    await portA.emit({ type: 'ARENA_READY', wasmMemory: { buffer: new SharedArrayBuffer(64) }, arenaOffset: 0 });

    // Wait a tick for doorbell onerror fallback + runPass rejection to propagate
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(runPassCalls, 1);
    assert.equal(rt.doorbellWorker, null);
    const fatal = toMain.find((m) => m.type === 'FATAL');
    assert.ok(fatal, 'expected FATAL message when runPass throws');
    assert.match(fatal.reason, /boom in runPass/);
});

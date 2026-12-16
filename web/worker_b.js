import * as Offsets from './vfs_offsets.js';
import { validateManifest, computeGeometry, WorkerBCore } from './worker_b_core.mjs';
import {
    normalizeBaseUrl,
    opfsCacheFileName,
    createStreamDbFetch,
    openOpfsWithFallback,
} from './worker_b_helpers.mjs';

let portA = null;
let core = null;
let opfsHandle = null;
let opfsMode = 'stream-only';
let effectivePoolMB = 0;
let archiveByteSize = 0;
let doorbellWorker = null;
let closing = false;
let config = null;

const stats = {
    bytesTransferred: 0,
    packRequests: 0,
    telemetryDisabled: false,
    lastTelemPromise: null,
};

function buildStats() {
    const snap = core ? core.getHudSnapshot() : null;
    return {
        opfsMode,
        effectivePoolMB,
        archiveByteSize,
        bytesTransferred: stats.bytesTransferred,
        packRequests: stats.packRequests,
        telemetryDisabled: stats.telemetryDisabled || Boolean(core && core.stopTelemetry),
        l1Hits: snap ? Number(snap.l1Hits) : 0,
        l1Misses: snap ? Number(snap.l1Misses) : 0,
        l2OpfsHits: snap ? snap.l2OpfsHits : 0,
        networkFetches: snap ? snap.networkFetches : 0,
        totalStallNs: snap ? Number(snap.totalStallNs) : 0,
        totalFrames: snap ? snap.totalFrames : 0,
        totalBlocks: snap ? snap.totalBlocks : 0,
        blockShift: snap ? snap.blockShift : 0,
        frameStates: snap ? snap.frameStates : new Uint8Array(0),
    };
}

function closeOpfsNow() {
    if (core) {
        core.opfsHandle = null;
        core.opfsEnabled = false;
    }
    if (opfsHandle) {
        try {
            opfsHandle.close();
        } catch {}
        opfsHandle = null;
    }
}

async function shutdown(reason) {
    if (closing) return;
    closing = true;
    try {
        if (core) {
            core.idleOPFSWriteBehind();
            core.flushOPFS();
        }
        // Flush and release the exclusive OPFS lock before awaiting any network telemetry.
        closeOpfsNow();
        if (core) {
            core.flushTelemetry(reason || 'close');
            if (stats.lastTelemPromise) {
                await Promise.race([
                    stats.lastTelemPromise,
                    new Promise((r) => setTimeout(r, 250)),
                ]);
            }
        }
    } finally {
        closeOpfsNow();
        if (doorbellWorker) {
            try {
                doorbellWorker.terminate();
            } catch {}
            doorbellWorker = null;
        }
        self.postMessage({ type: 'TELEM_FLUSHED' });
    }
}

self.onmessage = async (e) => {
    const msg = e.data || {};
    if (msg.type === 'INIT') {
        try {
            const baseUrl = normalizeBaseUrl(msg.dbId, msg.baseUrl);
            const opfsFile = opfsCacheFileName(msg.dbId);
            config = {
                dbId: msg.dbId,
                baseUrl,
                opfsFile,
                telemetryUrl: msg.telemetryUrl,
            };
            portA = msg.port;
            boot();
        } catch (err) {
            self.postMessage({ type: 'FATAL', reason: err.message });
        }
    } else if (msg.type === 'GET_STATS') {
        self.postMessage({ type: 'STATS_RES', id: msg.id, stats: buildStats() });
    } else if (msg.type === 'FLUSH_TELEMETRY') {
        if (core) core.flushTelemetry(msg.reason || 'manual');
    } else if (msg.type === 'CLOSE') {
        await shutdown(msg.reason || 'close');
    }
};

async function boot() {
    try {
        const resp = await fetch(`${config.baseUrl}/manifest.bin`, { cache: 'no-cache' });
        if (closing) return;
        if (!resp.ok) {
            self.postMessage({ type: 'FATAL', reason: `fetch manifest.bin failed: ${resp.status}` });
            return;
        }

        const manifestBuf = await resp.arrayBuffer();
        if (closing) return;
        const dv = new DataView(manifestBuf);
        const manifest = validateManifest(dv, manifestBuf.byteLength);

        const neighbors = manifest.neighborIdBytes === 4
            ? new Uint32Array(manifestBuf, 32, manifest.totalBlocks * manifest.topK)
            : new Uint16Array(manifestBuf, 32, manifest.totalBlocks * manifest.topK);

        let geom = computeGeometry(manifest);
        manifest.numSets = geom.numSets;
        effectivePoolMB = geom.effectivePoolMB;
        archiveByteSize = Number(manifest.archiveByteSize);

        const hdrBytes = new Uint8Array(manifestBuf, 0, 32);

        portA.onmessage = async (e) => {
            if (closing) return;
            const { type: aType, wasmMemory, arenaOffset, reason } = e.data || {};
            if (aType === 'ARENA_READY') {
                const opened = await openOpfsWithFallback(navigator.storage, config.opfsFile);
                if (closing) {
                    if (opened.opfsHandle) {
                        try { opened.opfsHandle.close(); } catch {}
                    }
                    return;
                }
                opfsHandle = opened.opfsHandle;
                opfsMode = opened.opfsMode;

                const fetchFn = createStreamDbFetch({
                    fetchImpl: fetch,
                    baseUrl: config.baseUrl,
                    telemetryUrl: config.telemetryUrl,
                    stats,
                });

                core = new WorkerBCore({
                    wasmMemory,
                    arenaOffset,
                    manifest,
                    neighbors,
                    fetchFn,
                    opfsHandle,
                    postMessageFn: (m) => self.postMessage(m),
                });
                if (!core.opfsEnabled) {
                    opfsMode = 'stream-only';
                    if (opfsHandle) {
                        try { opfsHandle.close(); } catch {}
                        opfsHandle = null;
                    }
                }

                self.postMessage({
                    type: 'STATUS',
                    phase: 'running',
                    opfsMode,
                    effectivePoolMB: geom.effectivePoolMB,
                    archiveByteSize,
                    totalBlocks: manifest.totalBlocks,
                    blockShift: manifest.blockShift,
                });

                startDoorbellLoop(wasmMemory, arenaOffset);
            } else if (aType === 'RETRY_SMALLER_POOL') {
                if (geom.effectivePoolMB <= 16) {
                    self.postMessage({
                        type: 'FATAL',
                        reason: `WebAssembly.Memory failed at minimum 16 MB pool: ${reason}`,
                    });
                    return;
                }
                const smallerMB = Math.max(16, Math.floor(geom.effectivePoolMB / 2));
                geom = computeGeometry(manifest, smallerMB);
                manifest.numSets = geom.numSets;
                effectivePoolMB = geom.effectivePoolMB;
                portA.postMessage({
                    type: 'GEOMETRY',
                    manifestHeaderBytes: hdrBytes,
                    effectivePoolMB: geom.effectivePoolMB,
                    arenaBytes: geom.arenaBytes,
                });
            } else if (aType === 'BOOT_ERROR') {
                self.postMessage({ type: 'FATAL', reason });
            }
        };

        portA.postMessage({
            type: 'GEOMETRY',
            manifestHeaderBytes: hdrBytes,
            effectivePoolMB: geom.effectivePoolMB,
            arenaBytes: geom.arenaBytes,
        });
    } catch (err) {
        if (!closing) {
            self.postMessage({ type: 'FATAL', reason: err.message });
        }
    }
}

async function startDoorbellLoop(wasmMemory, arenaOffset) {
    if (typeof Atomics.waitAsync !== 'function') {
        try {
            doorbellWorker = new Worker(new URL('./doorbell_worker.js', import.meta.url));
            await new Promise((resolve) => {
                doorbellWorker.onmessage = (e) => {
                    if (e.data && e.data.type === 'INIT_OK') resolve();
                };
                doorbellWorker.postMessage({
                    type: 'INIT',
                    wasmMemory,
                    missFutexIndex: (arenaOffset >>> 2) + Offsets.MISS_FUTEX_INDEX,
                });
            });
        } catch {
            doorbellWorker = null;
        }
    }

    while (!closing && core) {
        const expected = await core.runPass();
        if (closing) break;
        const timeoutMs = (core.pendingDemand.size > 0 || core.blocksWrittenSinceFlush > 0) ? 2 : 1000;

        if (typeof Atomics.waitAsync === 'function') {
            const res = Atomics.waitAsync(core.i32, Offsets.MISS_FUTEX_INDEX, expected, timeoutMs);
            if (res.async) {
                await res.value;
            }
        } else if (doorbellWorker) {
            await new Promise((resolve) => {
                doorbellWorker.onmessage = (e) => {
                    if (e.data && e.data.type === 'WAKE') resolve();
                };
                doorbellWorker.postMessage({ type: 'WAIT', expected, timeoutMs });
            });
        } else {
            await new Promise((r) => setTimeout(r, timeoutMs));
        }
    }
}

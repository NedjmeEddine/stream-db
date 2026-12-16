import * as Offsets from './vfs_offsets.js';
import { validateManifest, computeGeometry, WorkerBCore } from './worker_b_core.mjs';
import {
    normalizeBaseUrl,
    opfsCacheFileName,
    createStreamDbFetch,
    openOpfsWithFallback,
} from './worker_b_helpers.mjs';

export class WorkerBRuntime {
    constructor({
        fetchImpl = (url, opts) => fetch(url, opts),
        storage = typeof navigator !== 'undefined' ? navigator.storage : null,
        postToMain,
        createCore = (opts) => new WorkerBCore(opts),
        createDoorbellWorker = () => new Worker(new URL('./doorbell_worker.js', import.meta.url)),
        waitAsync = typeof Atomics !== 'undefined' && typeof Atomics.waitAsync === 'function'
            ? (i32, idx, exp, ms) => Atomics.waitAsync(i32, idx, exp, ms)
            : null,
        telemCloseWaitMs = 250,
    }) {
        this.fetchImpl = fetchImpl;
        this.storage = storage;
        this.postToMain = postToMain;
        this.createCore = createCore;
        this.createDoorbellWorker = createDoorbellWorker;
        this.waitAsync = waitAsync;
        this.telemCloseWaitMs = telemCloseWaitMs;

        this.portA = null;
        this.core = null;
        this.opfsHandle = null;
        this.opfsMode = 'stream-only';
        this.effectivePoolMB = 0;
        this.archiveByteSize = 0;
        this.doorbellWorker = null;
        this.closing = false;
        this.config = null;

        this.stats = {
            bytesTransferred: 0,
            packRequests: 0,
            telemetryDisabled: false,
            lastTelemPromise: null,
        };
    }

    buildStats() {
        const snap = this.core ? this.core.getHudSnapshot() : null;
        return {
            opfsMode: this.opfsMode,
            effectivePoolMB: this.effectivePoolMB,
            archiveByteSize: this.archiveByteSize,
            bytesTransferred: this.stats.bytesTransferred,
            packRequests: this.stats.packRequests,
            telemetryDisabled: this.stats.telemetryDisabled || Boolean(this.core && this.core.stopTelemetry),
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

    closeOpfsNow() {
        if (this.core) {
            this.core.opfsHandle = null;
            this.core.opfsEnabled = false;
        }
        if (this.opfsHandle) {
            try {
                this.opfsHandle.close();
            } catch {}
            this.opfsHandle = null;
        }
    }

    async shutdown(reason) {
        if (this.closing) return;
        this.closing = true;
        try {
            if (this.core) {
                this.core.idleOPFSWriteBehind();
                this.core.flushOPFS();
            }
            // Flush and release the exclusive OPFS lock before awaiting any network telemetry.
            this.closeOpfsNow();
            if (this.core) {
                this.core.flushTelemetry(reason || 'close');
                if (this.stats.lastTelemPromise) {
                    await Promise.race([
                        this.stats.lastTelemPromise,
                        new Promise((r) => setTimeout(r, this.telemCloseWaitMs)),
                    ]);
                }
            }
        } finally {
            this.closeOpfsNow();
            if (this.doorbellWorker) {
                try {
                    this.doorbellWorker.terminate();
                } catch {}
                this.doorbellWorker = null;
            }
            this.postToMain({ type: 'TELEM_FLUSHED' });
        }
    }

    async handleMainMessage(msg) {
        const data = msg || {};
        if (data.type === 'INIT') {
            try {
                const baseUrl = normalizeBaseUrl(data.dbId, data.baseUrl);
                const opfsFile = opfsCacheFileName(data.dbId);
                this.config = {
                    dbId: data.dbId,
                    baseUrl,
                    opfsFile,
                    telemetryUrl: data.telemetryUrl,
                };
                this.portA = data.port;
                await this.boot();
            } catch (err) {
                this.postToMain({ type: 'FATAL', reason: err.message });
            }
        } else if (data.type === 'GET_STATS') {
            this.postToMain({ type: 'STATS_RES', id: data.id, stats: this.buildStats() });
        } else if (data.type === 'FLUSH_TELEMETRY') {
            if (this.core) this.core.flushTelemetry(data.reason || 'manual');
        } else if (data.type === 'CLOSE') {
            await this.shutdown(data.reason || 'close');
        }
    }

    async boot() {
        try {
            const resp = await this.fetchImpl(`${this.config.baseUrl}/manifest.bin`, { cache: 'no-cache' });
            if (this.closing) return;
            if (!resp.ok) {
                this.postToMain({ type: 'FATAL', reason: `fetch manifest.bin failed: ${resp.status}` });
                return;
            }

            const manifestBuf = await resp.arrayBuffer();
            if (this.closing) return;
            const dv = new DataView(manifestBuf);
            const manifest = validateManifest(dv, manifestBuf.byteLength);

            const neighbors = manifest.neighborIdBytes === 4
                ? new Uint32Array(manifestBuf, 32, manifest.totalBlocks * manifest.topK)
                : new Uint16Array(manifestBuf, 32, manifest.totalBlocks * manifest.topK);

            let geom = computeGeometry(manifest);
            manifest.numSets = geom.numSets;
            this.effectivePoolMB = geom.effectivePoolMB;
            this.archiveByteSize = Number(manifest.archiveByteSize);

            const hdrBytes = new Uint8Array(manifestBuf.slice(0, 32));
            hdrBytes[31] = geom.effectivePoolMB;

            this.portA.onmessage = async (e) => {
                if (this.closing) return;
                const { type: aType, wasmMemory, arenaOffset, reason } = e.data || {};
                if (aType === 'ARENA_READY') {
                    const opened = await openOpfsWithFallback(this.storage, this.config.opfsFile);
                    if (this.closing) {
                        if (opened.opfsHandle) {
                            try { opened.opfsHandle.close(); } catch {}
                        }
                        return;
                    }
                    this.opfsHandle = opened.opfsHandle;
                    this.opfsMode = opened.opfsMode;

                    const fetchFn = createStreamDbFetch({
                        fetchImpl: this.fetchImpl,
                        baseUrl: this.config.baseUrl,
                        telemetryUrl: this.config.telemetryUrl,
                        stats: this.stats,
                    });

                    this.core = this.createCore({
                        wasmMemory,
                        arenaOffset,
                        manifest,
                        neighbors,
                        fetchFn,
                        opfsHandle: this.opfsHandle,
                        postMessageFn: (m) => this.postToMain(m),
                    });
                    if (!this.core.opfsEnabled) {
                        this.opfsMode = 'stream-only';
                        if (this.opfsHandle) {
                            try { this.opfsHandle.close(); } catch {}
                            this.opfsHandle = null;
                        }
                    }

                    this.postToMain({
                        type: 'STATUS',
                        phase: 'running',
                        opfsMode: this.opfsMode,
                        effectivePoolMB: geom.effectivePoolMB,
                        archiveByteSize: this.archiveByteSize,
                        totalBlocks: manifest.totalBlocks,
                        blockShift: manifest.blockShift,
                    });

                    this.startDoorbellLoop(wasmMemory, arenaOffset).catch((err) => {
                        if (!this.closing) {
                            this.postToMain({ type: 'FATAL', reason: (err && err.message) || String(err) });
                        }
                    });
                } else if (aType === 'RETRY_SMALLER_POOL') {
                    if (geom.effectivePoolMB <= 16) {
                        this.postToMain({
                            type: 'FATAL',
                            reason: `WebAssembly.Memory failed at minimum 16 MB pool: ${reason}`,
                        });
                        return;
                    }
                    const smallerMB = Math.max(16, Math.floor(geom.effectivePoolMB / 2));
                    geom = computeGeometry(manifest, smallerMB);
                    manifest.numSets = geom.numSets;
                    this.effectivePoolMB = geom.effectivePoolMB;
                    hdrBytes[31] = geom.effectivePoolMB;
                    this.portA.postMessage({
                        type: 'GEOMETRY',
                        manifestHeaderBytes: hdrBytes,
                        effectivePoolMB: geom.effectivePoolMB,
                        arenaBytes: geom.arenaBytes,
                    });
                } else if (aType === 'BOOT_ERROR') {
                    this.postToMain({ type: 'FATAL', reason });
                }
            };

            this.portA.postMessage({
                type: 'GEOMETRY',
                manifestHeaderBytes: hdrBytes,
                effectivePoolMB: geom.effectivePoolMB,
                arenaBytes: geom.arenaBytes,
            });
        } catch (err) {
            if (!this.closing) {
                this.postToMain({ type: 'FATAL', reason: err.message });
            }
        }
    }

    async startDoorbellLoop(wasmMemory, arenaOffset) {
        if (!this.waitAsync) {
            try {
                const dw = this.createDoorbellWorker();
                await new Promise((resolve, reject) => {
                    dw.onmessage = (e) => {
                        if (e.data && e.data.type === 'INIT_OK') {
                            dw.onmessage = null;
                            dw.onerror = null;
                            resolve();
                        }
                    };
                    dw.onerror = (err) => {
                        dw.onmessage = null;
                        dw.onerror = null;
                        try { dw.terminate(); } catch {}
                        reject(err || new Error('doorbell worker init failed'));
                    };
                    dw.postMessage({
                        type: 'INIT',
                        wasmMemory,
                        missFutexIndex: (arenaOffset >>> 2) + Offsets.MISS_FUTEX_INDEX,
                    });
                });
                if (this.closing) {
                    try { dw.terminate(); } catch {}
                    return;
                }
                this.doorbellWorker = dw;
            } catch {
                if (this.doorbellWorker) {
                    try { this.doorbellWorker.terminate(); } catch {}
                }
                this.doorbellWorker = null;
            }
        }

        while (!this.closing && this.core) {
            const expected = await this.core.runPass();
            if (this.closing) break;
            const timeoutMs = (this.core.pendingDemand.size > 0 || this.core.blocksWrittenSinceFlush > 0) ? 2 : 1000;

            if (this.waitAsync) {
                const res = this.waitAsync(this.core.i32, Offsets.MISS_FUTEX_INDEX, expected, timeoutMs);
                if (res && res.async) {
                    await res.value;
                }
            } else if (this.doorbellWorker) {
                const dw = this.doorbellWorker;
                await new Promise((resolve) => {
                    dw.onmessage = (e) => {
                        if (e.data && e.data.type === 'WAKE') {
                            dw.onmessage = null;
                            dw.onerror = null;
                            resolve();
                        }
                    };
                    dw.onerror = () => {
                        dw.onmessage = null;
                        dw.onerror = null;
                        try { dw.terminate(); } catch {}
                        if (this.doorbellWorker === dw) this.doorbellWorker = null;
                        resolve();
                    };
                    dw.postMessage({ type: 'WAIT', expected, timeoutMs });
                });
            } else {
                await new Promise((r) => setTimeout(r, timeoutMs));
            }
        }
    }
}

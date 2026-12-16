import { encodeParams } from './query_codec.mjs';
import { validateDbId, normalizeBaseUrl } from './worker_b_helpers.mjs';

export class StreamDBError extends Error {
    constructor(message, { code = 'STREAMDB_ERROR', sqliteCode = 0 } = {}) {
        super(message);
        this.name = 'StreamDBError';
        this.code = code;
        this.sqliteCode = sqliteCode;
    }
}

export class BuildRotatedError extends StreamDBError {
    constructor(message = 'Database build rotated') {
        super(message, { code: 'BUILD_ROTATED' });
        this.name = 'BuildRotatedError';
    }
}

export class DatabaseClosedError extends StreamDBError {
    constructor(message = 'Database is closed') {
        super(message, { code: 'DB_CLOSED' });
        this.name = 'DatabaseClosedError';
    }
}

function defaultWorkerFactory() {
    const channel = new MessageChannel();
    const workerA = new Worker(new URL('./worker_a.js', import.meta.url), { type: 'module' });
    const workerB = new Worker(new URL('./worker_b.js', import.meta.url), { type: 'module' });
    return { workerA, workerB, port1: channel.port1, port2: channel.port2 };
}

export class StreamDB {
    constructor({
        dbId,
        workerA,
        workerB,
        totalDbBytes,
        archiveByteSize,
        onBuildRotated,
        maxResultBytes,
        closeTimeoutMs,
    }) {
        this._dbId = dbId;
        this._workerA = workerA;
        this._workerB = workerB;
        this._totalDbBytes = totalDbBytes;
        this._archiveByteSize = archiveByteSize;
        this._onBuildRotated = typeof onBuildRotated === 'function' ? onBuildRotated : null;
        this._maxResultBytes = maxResultBytes;
        this._closeTimeoutMs = closeTimeoutMs;

        this._nextId = 1;
        this._activeQuery = null;
        this._queue = [];
        this._pendingStats = new Map();
        this._closed = false;
        this._closePromise = null;
        this._rotated = false;
        this._rotationError = null;
        this._notifiedRotated = false;
        this._fatalError = null;

        this._onWorkerAMessage = (e) => this._handleWorkerAMessage(e.data || {});
        this._onWorkerBMessage = (e) => this._handleWorkerBMessage(e.data || {});
        this._onWorkerError = (e) => {
            this._handleFatal((e && e.message) ? e.message : 'worker crashed');
        };

        this._workerA.addEventListener('message', this._onWorkerAMessage);
        this._workerA.addEventListener('error', this._onWorkerError);
        this._workerB.addEventListener('message', this._onWorkerBMessage);
        this._workerB.addEventListener('error', this._onWorkerError);

        this._detachPageListeners = this._attachPageFlushListeners();
    }

    static async open(options = {}) {
        const dbId = validateDbId(options.dbId);
        const baseUrl = normalizeBaseUrl(dbId, options.baseUrl);
        const dbPath = options.dbPath || 'db.sqlite';
        const telemetryUrl = options.telemetryUrl;
        const maxResultBytes = options.maxResultBytes ?? 0;
        const maxMemoryMB = options.maxMemoryMB ?? 0;
        const rawTimeout = options.closeTimeoutMs ?? 1000;
        const closeTimeoutMs = Math.min(1000, Math.max(0, Number(rawTimeout) || 0));

        if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes < 0 || maxResultBytes > 0xFFFFFFFF) {
            throw new RangeError('maxResultBytes must be an integer between 0 and 4294967295');
        }
        if (options.maxMemoryMB !== undefined && options.maxMemoryMB !== null) {
            if (typeof options.maxMemoryMB !== 'number' || !Number.isFinite(options.maxMemoryMB) || options.maxMemoryMB <= 0 || options.maxMemoryMB > 4096) {
                throw new RangeError('maxMemoryMB must be a finite number between 1 and 4096');
            }
        }

        const factory = options._workerFactory || defaultWorkerFactory;
        if (!options._workerFactory && typeof globalThis.crossOriginIsolated === 'boolean' && !globalThis.crossOriginIsolated) {
            throw new StreamDBError(
                'Page is not crossOriginIsolated (COOP: same-origin + COEP: require-corp required)',
                { code: 'NOT_ISOLATED' },
            );
        }

        const { workerA, workerB, port1, port2 } = factory();
        const cleanupWorkers = () => {
            try { workerA.terminate(); } catch {}
            try { workerB.terminate(); } catch {}
        };

        try {
            const status = await new Promise((resolve, reject) => {
                const onBMsg = (e) => {
                    const msg = e.data || {};
                    if (msg.type === 'STATUS' && msg.phase === 'running') {
                        done(() => resolve(msg));
                    } else if (msg.type === 'FATAL') {
                        done(() => reject(new StreamDBError(msg.reason || 'Worker B fatal error', { code: 'BOOT_FAILED' })));
                    } else if (msg.type === 'BUILD_ROTATED') {
                        done(() => reject(new BuildRotatedError(msg.reason)));
                    }
                };
                const onErr = (e) => {
                    done(() => reject(new StreamDBError((e && e.message) || 'worker error during boot', { code: 'BOOT_FAILED' })));
                };
                const done = (fn) => {
                    workerB.removeEventListener('message', onBMsg);
                    workerB.removeEventListener('error', onErr);
                    workerA.removeEventListener('error', onErr);
                    fn();
                };

                workerB.addEventListener('message', onBMsg);
                workerB.addEventListener('error', onErr);
                workerA.addEventListener('error', onErr);

                workerA.postMessage({ type: 'INIT', port: port1, maxMemoryMB, maxResultBytes }, [port1]);
                workerB.postMessage({ type: 'INIT', port: port2, dbId, baseUrl, telemetryUrl }, [port2]);
            });

            const openRes = await new Promise((resolve, reject) => {
                const openId = 'open-0';
                const onAMsg = (e) => {
                    const msg = e.data || {};
                    if (msg.type === 'OPEN_DB_RES' && msg.id === openId) {
                        if (msg.ok) {
                            done(() => resolve(msg));
                        } else if (msg.rotated) {
                            done(() => reject(new BuildRotatedError(msg.error)));
                        } else {
                            done(() => reject(new StreamDBError(msg.error || 'open failed', {
                                code: 'OPEN_FAILED',
                                sqliteCode: msg.code || 0,
                            })));
                        }
                    } else if (msg.type === 'BUILD_ROTATED') {
                        done(() => reject(new BuildRotatedError(msg.reason)));
                    }
                };
                const onBMsg = (e) => {
                    const msg = e.data || {};
                    if (msg.type === 'BUILD_ROTATED') {
                        done(() => reject(new BuildRotatedError(msg.reason)));
                    } else if (msg.type === 'FATAL') {
                        done(() => reject(new StreamDBError(msg.reason || 'Worker B fatal error', { code: 'OPEN_FAILED' })));
                    }
                };
                const onErr = (e) => {
                    done(() => reject(new StreamDBError((e && e.message) || 'worker error during open', { code: 'OPEN_FAILED' })));
                };
                const done = (fn) => {
                    workerA.removeEventListener('message', onAMsg);
                    workerA.removeEventListener('error', onErr);
                    workerB.removeEventListener('message', onBMsg);
                    workerB.removeEventListener('error', onErr);
                    fn();
                };

                workerA.addEventListener('message', onAMsg);
                workerA.addEventListener('error', onErr);
                workerB.addEventListener('message', onBMsg);
                workerB.addEventListener('error', onErr);

                workerA.postMessage({ type: 'OPEN_DB', id: openId, dbPath });
            });

            return new StreamDB({
                dbId,
                workerA,
                workerB,
                totalDbBytes: openRes.totalDbBytes || status.archiveByteSize || 0,
                archiveByteSize: status.archiveByteSize || 0,
                onBuildRotated: options.onBuildRotated,
                maxResultBytes,
                closeTimeoutMs,
            });
        } catch (err) {
            cleanupWorkers();
            throw err;
        }
    }

    _attachPageFlushListeners() {
        if (typeof globalThis.addEventListener !== 'function') return () => {};
        const onPageHide = () => {
            if (!this._closed) {
                this._workerB.postMessage({ type: 'FLUSH_TELEMETRY', reason: 'pagehide' });
            }
        };
        const onVisChange = () => {
            if (!this._closed && globalThis.document && globalThis.document.visibilityState === 'hidden') {
                this._workerB.postMessage({ type: 'FLUSH_TELEMETRY', reason: 'pagehide' });
            }
        };
        globalThis.addEventListener('pagehide', onPageHide);
        if (globalThis.document && typeof globalThis.document.addEventListener === 'function') {
            globalThis.document.addEventListener('visibilitychange', onVisChange);
        }
        return () => {
            globalThis.removeEventListener('pagehide', onPageHide);
            if (globalThis.document && typeof globalThis.document.removeEventListener === 'function') {
                globalThis.document.removeEventListener('visibilitychange', onVisChange);
            }
        };
    }

    query(sql, params) {
        if (typeof sql !== 'string') {
            return Promise.reject(new TypeError('sql must be a string'));
        }
        let paramsBytes;
        try {
            paramsBytes = encodeParams(params);
        } catch (err) {
            return Promise.reject(err);
        }
        if (this._closed) {
            return Promise.reject(new DatabaseClosedError());
        }
        if (this._rotated) {
            return Promise.reject(this._rotationError);
        }
        if (this._fatalError) {
            return Promise.reject(this._fatalError);
        }

        return new Promise((resolve, reject) => {
            this._queue.push({ sql, paramsBytes, resolve, reject });
            this._drainQueue();
        });
    }

    _drainQueue() {
        if (this._closed || this._rotated || this._fatalError || this._activeQuery || this._queue.length === 0) {
            return;
        }
        const next = this._queue.shift();
        const id = String(this._nextId++);
        this._activeQuery = { id, resolve: next.resolve, reject: next.reject };

        const transfer = next.paramsBytes.byteLength > 0 ? [next.paramsBytes.buffer] : [];
        this._workerA.postMessage(
            {
                type: 'QUERY',
                id,
                sql: next.sql,
                paramsBytes: next.paramsBytes,
                maxResultBytes: this._maxResultBytes,
            },
            transfer,
        );
    }

    _handleWorkerAMessage(msg) {
        if (msg.type === 'BUILD_ROTATED') {
            this._handleBuildRotated(msg.reason);
            return;
        }
        if (msg.type === 'QUERY_RES') {
            if (msg.rotated) {
                this._handleBuildRotated(msg.error || 'Database build rotated');
                return;
            }
            const active = this._activeQuery;
            if (!active || active.id !== msg.id) return;
            this._activeQuery = null;

            if (msg.ok) {
                active.resolve({
                    columns: msg.columns,
                    rows: msg.rows,
                    rowCount: msg.rowCount,
                });
            } else {
                active.reject(new StreamDBError(msg.error || 'SQLite query failed', {
                    code: 'QUERY_ERROR',
                    sqliteCode: msg.code || 0,
                }));
            }
            this._drainQueue();
        }
    }

    _handleWorkerBMessage(msg) {
        if (msg.type === 'BUILD_ROTATED') {
            this._handleBuildRotated(msg.reason);
            return;
        }
        if (msg.type === 'FATAL') {
            this._handleFatal(msg.reason || 'Worker B fatal error');
            return;
        }
        if (msg.type === 'STATS_RES') {
            const pending = this._pendingStats.get(msg.id);
            if (!pending) return;
            this._pendingStats.delete(msg.id);
            const raw = msg.stats || {};
            pending.resolve({
                dbId: this._dbId,
                ...raw,
                totalDbBytes: this._totalDbBytes || raw.archiveByteSize || 0,
                archiveByteSize: this._archiveByteSize || raw.archiveByteSize || 0,
                rotated: this._rotated,
            });
        }
    }

    _handleBuildRotated(reason) {
        if (!this._rotationError) {
            this._rotationError = new BuildRotatedError(reason || 'Database build rotated');
        }
        this._rotated = true;
        this._rejectQueries(this._rotationError);

        if (!this._notifiedRotated && this._onBuildRotated) {
            this._notifiedRotated = true;
            try {
                this._onBuildRotated(this._rotationError);
            } catch {}
        }
    }

    _handleFatal(message) {
        if (!this._fatalError) {
            this._fatalError = new StreamDBError(message || 'worker crashed', { code: 'WORKER_ERROR' });
        }
        this._rejectAll(this._fatalError);
    }

    _rejectQueries(err) {
        if (this._activeQuery) {
            const active = this._activeQuery;
            this._activeQuery = null;
            active.reject(err);
        }
        while (this._queue.length > 0) {
            this._queue.shift().reject(err);
        }
    }

    _rejectAll(err) {
        this._rejectQueries(err);
        for (const pending of this._pendingStats.values()) {
            pending.reject(err);
        }
        this._pendingStats.clear();
    }

    getStats() {
        if (this._closed) {
            return Promise.reject(new DatabaseClosedError());
        }
        if (this._fatalError) {
            return Promise.reject(this._fatalError);
        }
        return new Promise((resolve, reject) => {
            const id = `stats-${this._nextId++}`;
            this._pendingStats.set(id, { resolve, reject });
            this._workerB.postMessage({ type: 'GET_STATS', id });
        });
    }

    close() {
        if (this._closePromise) return this._closePromise;
        this._closed = true;
        this._detachPageListeners();
        this._rejectAll(new DatabaseClosedError());

        this._closePromise = (async () => {
            let timer = null;
            let onFlushed = null;
            try {
                const flushedPromise = new Promise((resolve) => {
                    onFlushed = (e) => {
                        if (e.data && e.data.type === 'TELEM_FLUSHED') resolve();
                    };
                    this._workerB.addEventListener('message', onFlushed);
                    timer = setTimeout(resolve, this._closeTimeoutMs);
                });

                this._workerA.postMessage({ type: 'CLOSE_DB' });
                this._workerB.postMessage({ type: 'CLOSE', reason: 'close' });
                await flushedPromise;
            } finally {
                if (timer !== null) clearTimeout(timer);
                if (onFlushed) this._workerB.removeEventListener('message', onFlushed);
                this._workerA.removeEventListener('message', this._onWorkerAMessage);
                this._workerA.removeEventListener('error', this._onWorkerError);
                this._workerB.removeEventListener('message', this._onWorkerBMessage);
                this._workerB.removeEventListener('error', this._onWorkerError);
                try { this._workerA.terminate(); } catch {}
                try { this._workerB.terminate(); } catch {}
            }
        })();

        return this._closePromise;
    }
}

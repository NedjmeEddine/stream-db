import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
    StreamDB,
    StreamDBError,
    BuildRotatedError,
    DatabaseClosedError,
} from './streamdb_client.mjs';

class FakeWorker {
    constructor(name) {
        this.name = name;
        this.sent = [];
        this.terminated = false;
        this.listeners = new Map();
        this.onSend = null;
    }

    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
    }

    postMessage(msg, transfer = []) {
        this.sent.push({ msg, transfer });
        if (this.onSend) this.onSend(msg, transfer);
    }

    emit(type, data) {
        const event = type === 'message' ? { data } : data;
        for (const fn of Array.from(this.listeners.get(type) || [])) {
            fn(event);
        }
    }

    terminate() {
        this.terminated = true;
    }
}

function makeFactory(setup) {
    return () => {
        const workerA = new FakeWorker('A');
        const workerB = new FakeWorker('B');
        const port1 = { name: 'port1' };
        const port2 = { name: 'port2' };
        if (setup) setup({ workerA, workerB, port1, port2 });
        return { workerA, workerB, port1, port2 };
    };
}

function wireAutoBoot({ workerA, workerB }, { opfsMode = 'persistent', totalDbBytes = 15_000_000, archiveByteSize = 15_004_096 } = {}) {
    let statusSent = false;
    workerB.onSend = (msg) => {
        if (msg.type === 'INIT') {
            queueMicrotask(() => {
                statusSent = true;
                workerB.emit('message', {
                    type: 'STATUS',
                    phase: 'running',
                    opfsMode,
                    effectivePoolMB: 64,
                    archiveByteSize,
                    totalBlocks: 230,
                    blockShift: 16,
                });
            });
        } else if (msg.type === 'GET_STATS') {
            queueMicrotask(() => {
                workerB.emit('message', {
                    type: 'STATS_RES',
                    id: msg.id,
                    stats: {
                        opfsMode,
                        effectivePoolMB: 64,
                        archiveByteSize,
                        bytesTransferred: 196608,
                        packRequests: 2,
                        telemetryDisabled: false,
                        l1Hits: 12,
                        l1Misses: 3,
                        l2OpfsHits: 0,
                        networkFetches: 2,
                        totalStallNs: 5_000_000,
                        totalFrames: 1024,
                        totalBlocks: 230,
                        blockShift: 16,
                        frameStates: new Uint8Array(4),
                    },
                });
            });
        } else if (msg.type === 'CLOSE') {
            queueMicrotask(() => workerB.emit('message', { type: 'TELEM_FLUSHED' }));
        }
    };

    workerA.onSend = (msg) => {
        if (msg.type === 'OPEN_DB') {
            assert.equal(statusSent, true, 'OPEN_DB must not be sent before Worker B STATUS running');
            queueMicrotask(() => {
                workerA.emit('message', {
                    type: 'OPEN_DB_RES',
                    id: msg.id,
                    ok: true,
                    totalDbBytes,
                });
            });
        }
    };
}

test('StreamDB.open waits for Worker B STATUS before OPEN_DB, merges getStats, and cleans up on open error', async () => {
    let workers;
    const db = await StreamDB.open({
        dbId: 'demo',
        _workerFactory: makeFactory((w) => {
            workers = w;
            wireAutoBoot(w, { opfsMode: 'stream-only', totalDbBytes: 15_000_000 });
        }),
    });

    const stats = await db.getStats();
    assert.equal(stats.dbId, 'demo');
    assert.equal(stats.opfsMode, 'stream-only');
    assert.equal(stats.totalDbBytes, 15_000_000);
    assert.equal(stats.bytesTransferred, 196608);
    assert.equal(stats.packRequests, 2);
    assert.equal(stats.rotated, false);

    await db.close();
    assert.equal(workers.workerA.terminated, true);
    assert.equal(workers.workerB.terminated, true);

    // Failed open (FATAL from Worker B) terminates both workers
    let failedWorkers;
    await assert.rejects(
        StreamDB.open({
            dbId: 'missing',
            _workerFactory: makeFactory((w) => {
                failedWorkers = w;
                w.workerB.onSend = (msg) => {
                    if (msg.type === 'INIT') {
                        queueMicrotask(() => w.workerB.emit('message', { type: 'FATAL', reason: '404 manifest' }));
                    }
                };
            }),
        }),
        /404 manifest/,
    );
    assert.equal(failedWorkers.workerA.terminated, true);
    assert.equal(failedWorkers.workerB.terminated, true);
});

test('db.query executes strictly FIFO, encodes params on main thread, and isolates transient errors', async () => {
    const dispatchedSql = [];
    const pendingReplies = [];

    const db = await StreamDB.open({
        dbId: 'demo',
        _workerFactory: makeFactory((w) => {
            wireAutoBoot(w);
            const baseOnSend = w.workerA.onSend;
            w.workerA.onSend = (msg, transfer) => {
                baseOnSend(msg, transfer);
                if (msg.type === 'QUERY') {
                    dispatchedSql.push(msg.sql);
                    if (msg.sql === 'Q1') {
                        assert.ok(msg.paramsBytes instanceof Uint8Array);
                        assert.equal(transfer.length, 1);
                        assert.equal(transfer[0], msg.paramsBytes.buffer);
                    }
                    pendingReplies.push(() => {
                        if (msg.sql === 'Q2_ERR') {
                            w.workerA.emit('message', {
                                type: 'QUERY_RES',
                                id: msg.id,
                                ok: false,
                                rotated: false,
                                code: 1,
                                error: 'no such table: nope',
                            });
                        } else {
                            w.workerA.emit('message', {
                                type: 'QUERY_RES',
                                id: msg.id,
                                ok: true,
                                columns: ['sql'],
                                rows: [[msg.sql]],
                                rowCount: 1,
                            });
                        }
                    });
                }
            };
        }),
    });

    // Invalid param type fails immediately without sending to Worker A
    await assert.rejects(db.query('SELECT ?', [{ bad: true }]), TypeError);
    assert.equal(dispatchedSql.length, 0);

    const p1 = db.query('Q1', [42]);
    const p2 = db.query('Q2_ERR');
    const p3 = db.query('Q3');

    // Only Q1 is in flight initially
    assert.deepEqual(dispatchedSql, ['Q1']);

    pendingReplies.shift()();
    const r1 = await p1;
    assert.deepEqual(r1, { columns: ['sql'], rows: [['Q1']], rowCount: 1 });
    assert.deepEqual(dispatchedSql, ['Q1', 'Q2_ERR']);

    pendingReplies.shift()();
    await assert.rejects(p2, (err) => err instanceof StreamDBError && err.sqliteCode === 1 && /no such table/.test(err.message));
    assert.deepEqual(dispatchedSql, ['Q1', 'Q2_ERR', 'Q3']);

    pendingReplies.shift()();
    const r3 = await p3;
    assert.deepEqual(r3, { columns: ['sql'], rows: [['Q3']], rowCount: 1 });

    await db.close();
});

test('db.close rejects active and queued queries immediately with DatabaseClosedError and terminates after timeout cap', async () => {
    let workers;
    const db = await StreamDB.open({
        dbId: 'demo',
        closeTimeoutMs: 40,
        _workerFactory: makeFactory((w) => {
            workers = w;
            wireAutoBoot(w);
            const origB = w.workerB.onSend;
            w.workerB.onSend = (msg) => {
                // Intentionally hang CLOSE (never emit TELEM_FLUSHED) to prove timeout cap
                if (msg.type === 'CLOSE') return;
                origB(msg);
            };
        }),
    });

    const p1 = db.query('SELECT 1');
    const p2 = db.query('SELECT 2');

    const closePromise = db.close();

    // Both active and queued queries reject immediately with DatabaseClosedError
    await assert.rejects(p1, (err) => err instanceof DatabaseClosedError && err.code === 'DB_CLOSED');
    await assert.rejects(p2, (err) => err instanceof DatabaseClosedError && err.code === 'DB_CLOSED');
    await assert.rejects(db.query('SELECT 3'), (err) => err instanceof DatabaseClosedError && err.code === 'DB_CLOSED');

    const t0 = Date.now();
    await closePromise;
    // Idempotent second close
    await db.close();
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 500, `close took too long: ${elapsed}ms`);
    assert.equal(workers.workerA.terminated, true);
    assert.equal(workers.workerB.terminated, true);
});

test('db.close suppresses late BUILD_ROTATED callbacks arriving during shutdown flush window', async () => {
    let workers;
    const rotatedCallbacks = [];
    const db = await StreamDB.open({
        dbId: 'demo',
        closeTimeoutMs: 200,
        onBuildRotated: (err) => rotatedCallbacks.push(err),
        _workerFactory: makeFactory((w) => {
            workers = w;
            wireAutoBoot(w);
            const origB = w.workerB.onSend;
            w.workerB.onSend = (msg) => {
                if (msg.type === 'CLOSE') {
                    // Simulate 409 telemetry rotation arriving before TELEM_FLUSHED
                    queueMicrotask(() => {
                        w.workerB.emit('message', { type: 'BUILD_ROTATED', reason: '409 from telemetry' });
                        w.workerA.emit('message', { type: 'BUILD_ROTATED', reason: 'late worker A rotation' });
                        w.workerB.emit('message', { type: 'TELEM_FLUSHED' });
                    });
                    return;
                }
                origB(msg);
            };
        }),
    });

    await db.close();
    assert.equal(rotatedCallbacks.length, 0);
});

test('Build Rotation rejects in-flight and queued queries with BuildRotatedError and fires onBuildRotated once', async () => {
    let workers;
    const rotatedCallbacks = [];

    const db = await StreamDB.open({
        dbId: 'demo',
        onBuildRotated: (err) => rotatedCallbacks.push(err),
        _workerFactory: makeFactory((w) => {
            workers = w;
            wireAutoBoot(w);
        }),
    });

    const p1 = db.query('SELECT 1');
    const p2 = db.query('SELECT 2');

    // Worker B signals BUILD_ROTATED first, then Worker A also reports rotated on Q1
    workers.workerB.emit('message', { type: 'BUILD_ROTATED', reason: '404 from pack' });
    workers.workerA.emit('message', { type: 'BUILD_ROTATED', reason: 'build rotated' });
    const q1Id = workers.workerA.sent.find((x) => x.msg.type === 'QUERY').msg.id;
    workers.workerA.emit('message', {
        type: 'QUERY_RES',
        id: q1Id,
        ok: false,
        rotated: true,
        code: 10,
        error: 'disk I/O error',
    });

    await assert.rejects(p1, (err) => err instanceof BuildRotatedError && err.code === 'BUILD_ROTATED');
    await assert.rejects(p2, (err) => err instanceof BuildRotatedError && err.code === 'BUILD_ROTATED');
    await assert.rejects(db.query('SELECT 3'), (err) => err instanceof BuildRotatedError && err.code === 'BUILD_ROTATED');

    assert.equal(rotatedCallbacks.length, 1);
    assert.ok(rotatedCallbacks[0] instanceof BuildRotatedError);

    await db.close();
});

test('worker crash or FATAL after open latches fatal error so subsequent query/getStats fail fast', async () => {
    let workers;
    const db = await StreamDB.open({
        dbId: 'demo',
        _workerFactory: makeFactory((w) => {
            workers = w;
            wireAutoBoot(w);
        }),
    });

    const p1 = db.query('SELECT 1');
    workers.workerA.emit('error', { message: 'oom crash' });

    await assert.rejects(p1, (err) => err instanceof StreamDBError && err.code === 'WORKER_ERROR' && /oom crash/.test(err.message));
    await assert.rejects(db.query('SELECT 2'), (err) => err instanceof StreamDBError && err.code === 'WORKER_ERROR');
    await assert.rejects(db.getStats(), (err) => err instanceof StreamDBError && err.code === 'WORKER_ERROR');
    await db.close();

    // Also verify post-open Worker B FATAL message
    let workers2;
    const db2 = await StreamDB.open({
        dbId: 'demo',
        _workerFactory: makeFactory((w) => {
            workers2 = w;
            wireAutoBoot(w);
        }),
    });
    workers2.workerB.emit('message', { type: 'FATAL', reason: 'storage failure' });
    await assert.rejects(db2.query('SELECT 1'), (err) => err instanceof StreamDBError && err.code === 'WORKER_ERROR' && /storage failure/.test(err.message));
    await assert.rejects(db2.getStats(), (err) => err instanceof StreamDBError && err.code === 'WORKER_ERROR');
    await db2.close();
});

test('StreamDB.open rejects maxResultBytes above uint32 max and invalid maxMemoryMB', async () => {
    await assert.rejects(
        StreamDB.open({ dbId: 'demo', maxResultBytes: 0x100000000, _workerFactory: makeFactory() }),
        RangeError,
    );
    await assert.rejects(
        StreamDB.open({ dbId: 'demo', maxResultBytes: -1, _workerFactory: makeFactory() }),
        RangeError,
    );
    for (const badMem of [-5, 0, NaN, 4097, '100']) {
        await assert.rejects(
            StreamDB.open({ dbId: 'demo', maxMemoryMB: badMem, _workerFactory: makeFactory() }),
            RangeError,
        );
    }
});

test('streamdb_client.mjs never touches SharedArrayBuffer or Atomics on the main thread', () => {
    const src = fs.readFileSync(new URL('./streamdb_client.mjs', import.meta.url), 'utf8');
    assert.equal(/\bSharedArrayBuffer\b/.test(src), false);
    assert.equal(/\bAtomics\b/.test(src), false);
});

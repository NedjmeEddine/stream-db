import test from 'node:test';
import assert from 'node:assert/strict';

import {
    validateDbId,
    normalizeBaseUrl,
    opfsCacheFileName,
    createStreamDbFetch,
    openOpfsWithFallback,
} from './worker_b_helpers.mjs';

test('validateDbId, opfsCacheFileName, and normalizeBaseUrl', () => {
    assert.equal(validateDbId('demo'), 'demo');
    assert.equal(validateDbId('app-v1.2_test'), 'app-v1.2_test');
    assert.equal(opfsCacheFileName('demo'), 'cache_demo.opfs');
    assert.equal(normalizeBaseUrl('demo'), '/db/demo');
    assert.equal(
        normalizeBaseUrl('demo', 'https://cdn.example.com/dbs/demo///'),
        'https://cdn.example.com/dbs/demo',
    );

    for (const bad of ['', '.', '..', '../demo', 'a/b', 'a\\b', 'db id', null, undefined, 42]) {
        assert.throws(() => validateDbId(bad), /dbId/i);
    }
});

test('createStreamDbFetch rewrites pack URLs and counts bytes without pre-consuming arrayBuffer', async () => {
    const calls = [];
    let arrayBufferReads = 0;

    const fetchImpl = async (url, opts) => {
        calls.push({ url, opts });
        if (url.endsWith('pak_0123456789abcdef_0000.bin')) {
            const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
            return {
                status: 206,
                ok: true,
                async arrayBuffer() {
                    arrayBufferReads++;
                    return payload;
                },
            };
        }
        return {
            status: 404,
            ok: false,
            async arrayBuffer() {
                return new ArrayBuffer(0);
            },
        };
    };

    const stats = { bytesTransferred: 0, packRequests: 0, telemetryDisabled: false, lastTelemPromise: null };
    const fetchFn = createStreamDbFetch({
        fetchImpl,
        baseUrl: 'https://cdn.example.com/demo',
        telemetryUrl: undefined,
        stats,
    });

    const resp = await fetchFn('/packs/pak_0123456789abcdef_0000.bin', {
        headers: { Range: 'bytes=0-7' },
        cache: 'no-store',
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://cdn.example.com/demo/pak_0123456789abcdef_0000.bin');
    assert.equal(calls[0].opts.headers.Range, 'bytes=0-7');
    assert.equal(resp.status, 206);
    // Must not pre-consume body before WorkerBCore reads it
    assert.equal(arrayBufferReads, 0);
    assert.equal(stats.bytesTransferred, 0);

    const buf = await resp.arrayBuffer();
    assert.equal(arrayBufferReads, 1);
    assert.equal(buf.byteLength, 8);
    assert.equal(stats.bytesTransferred, 8);
    assert.equal(stats.packRequests, 1);

    // 404 pack does not increment packRequests or bytesTransferred
    const resp404 = await fetchFn('/packs/pak_0123456789abcdef_0001.bin', {});
    assert.equal(resp404.status, 404);
    assert.equal(stats.packRequests, 1);
    assert.equal(stats.bytesTransferred, 8);

    // Mid-body network drop on 206 returns empty ArrayBuffer without throwing or counting bytes
    const dropFetch = createStreamDbFetch({
        fetchImpl: async () => ({
            status: 206,
            ok: true,
            async arrayBuffer() {
                throw new TypeError('network connection lost');
            },
        }),
        baseUrl: 'https://cdn.example.com/demo',
        telemetryUrl: undefined,
        stats,
    });
    const dropResp = await dropFetch('/packs/pak_0123456789abcdef_0000.bin', {});
    const dropBuf = await dropResp.arrayBuffer();
    assert.equal(dropBuf.byteLength, 0);
    assert.equal(stats.packRequests, 1);
    assert.equal(stats.bytesTransferred, 8);
});

test('createStreamDbFetch handles telemetry rewrite, 404/405 -> 507 suppression, 409 passthrough, and disabled mode', async () => {
    const seenUrls = [];
    const responses = [404, 405, 409, 204];
    let idx = 0;

    const fetchImpl = async (url) => {
        seenUrls.push(url);
        const status = responses[idx++];
        return { status, ok: status >= 200 && status < 300 };
    };

    const stats = { bytesTransferred: 0, packRequests: 0, telemetryDisabled: false, lastTelemPromise: null };
    const fetchFn = createStreamDbFetch({
        fetchImpl,
        baseUrl: '/db/demo',
        telemetryUrl: undefined,
        stats,
    });

    const p404 = fetchFn('/telemetry/transitions?build=abcd', { method: 'POST', keepalive: true });
    // Telemetry fetch must fire synchronously (before microtask yield) for pagehide keepalive
    assert.equal(seenUrls.length, 1);
    const r404 = await p404;
    assert.equal(seenUrls[0], '/db/demo/telemetry/transitions?build=abcd');
    assert.equal(r404.status, 507);
    assert.equal(stats.telemetryDisabled, true);

    stats.telemetryDisabled = false;
    const r405 = await fetchFn('/telemetry/transitions?build=abcd', { method: 'POST' });
    assert.equal(r405.status, 507);
    assert.equal(stats.telemetryDisabled, true);

    // 409 MUST pass through unchanged so WorkerBCore signals BUILD_ROTATED
    stats.telemetryDisabled = false;
    const r409 = await fetchFn('/telemetry/transitions?build=abcd', { method: 'POST' });
    assert.equal(r409.status, 409);
    assert.equal(stats.telemetryDisabled, false);

    // Custom telemetryUrl with existing query string uses '&'
    const customFetch = createStreamDbFetch({
        fetchImpl,
        baseUrl: '/db/demo',
        telemetryUrl: 'https://telem.example.com/ingest?app=1',
        stats,
    });
    const r204 = await customFetch('/telemetry/transitions?build=ef01', { method: 'POST' });
    assert.equal(seenUrls[3], 'https://telem.example.com/ingest?app=1&build=ef01');
    assert.equal(r204.status, 204);
    assert.ok(stats.lastTelemPromise instanceof Promise);

    // Explicitly disabled telemetry makes zero network calls
    let disabledCalls = 0;
    const disabledStats = { bytesTransferred: 0, packRequests: 0, telemetryDisabled: false, lastTelemPromise: null };
    const disabledFetch = createStreamDbFetch({
        fetchImpl: async () => {
            disabledCalls++;
            return { status: 204 };
        },
        baseUrl: '/db/demo',
        telemetryUrl: null,
        stats: disabledStats,
    });
    const rDisabled = await disabledFetch('/telemetry/transitions?build=abcd', { method: 'POST' });
    assert.equal(rDisabled.status, 507);
    assert.equal(disabledCalls, 0);
    assert.equal(disabledStats.telemetryDisabled, true);
});

test('openOpfsWithFallback retries NoModificationAllowedError and degrades to stream-only', async () => {
    const sleepCalls = [];
    const sleepFn = async (ms) => { sleepCalls.push(ms); };

    // Succeeds on 3rd attempt
    let attempts = 0;
    const fakeHandle = { close() {} };
    const storageRetryOk = {
        async getDirectory() {
            return {
                async getFileHandle(name, opts) {
                    assert.equal(name, 'cache_demo.opfs');
                    assert.deepEqual(opts, { create: true });
                    return {
                        async createSyncAccessHandle() {
                            attempts++;
                            if (attempts < 3) {
                                const err = new Error('locked');
                                err.name = 'NoModificationAllowedError';
                                throw err;
                            }
                            return fakeHandle;
                        },
                    };
                },
            };
        },
    };

    const okRes = await openOpfsWithFallback(storageRetryOk, 'cache_demo.opfs', sleepFn);
    assert.equal(okRes.opfsMode, 'persistent');
    assert.equal(okRes.opfsHandle, fakeHandle);
    assert.equal(attempts, 3);
    assert.deepEqual(sleepCalls, [50, 50]);

    // Exhausts all 4 attempts -> stream-only fallback
    sleepCalls.length = 0;
    let lockedAttempts = 0;
    const storageLocked = {
        async getDirectory() {
            return {
                async getFileHandle() {
                    return {
                        async createSyncAccessHandle() {
                            lockedAttempts++;
                            const err = new Error('locked by another tab');
                            err.name = 'NoModificationAllowedError';
                            throw err;
                        },
                    };
                },
            };
        },
    };

    const fallbackRes = await openOpfsWithFallback(storageLocked, 'cache_demo.opfs', sleepFn);
    assert.equal(fallbackRes.opfsMode, 'stream-only');
    assert.equal(fallbackRes.opfsHandle, null);
    assert.equal(lockedAttempts, 4);
    assert.deepEqual(sleepCalls, [50, 50, 50]);

    // Missing storage API -> stream-only fallback
    const noStorageRes = await openOpfsWithFallback(null, 'cache_demo.opfs', sleepFn);
    assert.equal(noStorageRes.opfsMode, 'stream-only');
    assert.equal(noStorageRes.opfsHandle, null);
});

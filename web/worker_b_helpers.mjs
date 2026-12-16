const DB_ID_RE = /^[A-Za-z0-9._-]+$/;
const PACKS_PREFIX = '/packs/';
const TELEM_PREFIX = '/telemetry/transitions';

export function validateDbId(dbId) {
    if (typeof dbId !== 'string' || dbId.length === 0 || dbId === '.' || dbId === '..' || !DB_ID_RE.test(dbId)) {
        throw new Error(`Invalid dbId: ${String(dbId)}`);
    }
    return dbId;
}

export function opfsCacheFileName(dbId) {
    return `cache_${validateDbId(dbId)}.opfs`;
}

export function normalizeBaseUrl(dbId, baseUrl) {
    const id = validateDbId(dbId);
    if (baseUrl === undefined || baseUrl === null || baseUrl === '') {
        return `/db/${encodeURIComponent(id)}`;
    }
    return String(baseUrl).replace(/\/+$/, '');
}

export function rewriteStreamUrl(url, { baseUrl, telemetryUrl }) {
    if (typeof url === 'string' && url.startsWith(PACKS_PREFIX)) {
        return { kind: 'pack', url: `${baseUrl}/${url.slice(PACKS_PREFIX.length)}` };
    }
    if (typeof url === 'string' && url.startsWith(TELEM_PREFIX)) {
        if (telemetryUrl === null || telemetryUrl === false) {
            return { kind: 'telemetry', url: null };
        }
        const qIdx = url.indexOf('?');
        const query = qIdx >= 0 ? url.slice(qIdx + 1) : '';
        const targetBase = telemetryUrl ? String(telemetryUrl) : `${baseUrl}/telemetry/transitions`;
        if (!query) return { kind: 'telemetry', url: targetBase };
        const sep = targetBase.includes('?') ? '&' : '?';
        return { kind: 'telemetry', url: `${targetBase}${sep}${query}` };
    }
    return { kind: 'other', url };
}

export function createStreamDbFetch({ fetchImpl = fetch, baseUrl, telemetryUrl, stats }) {
    return async function streamDbFetch(url, reqOpts) {
        const rewritten = rewriteStreamUrl(url, { baseUrl, telemetryUrl });

        if (rewritten.kind === 'telemetry') {
            if (!rewritten.url) {
                stats.telemetryDisabled = true;
                return { status: 507, ok: false };
            }
            let reqPromise;
            try {
                reqPromise = Promise.resolve(fetchImpl(rewritten.url, reqOpts));
            } catch (err) {
                reqPromise = Promise.reject(err);
            }
            stats.lastTelemPromise = reqPromise.catch(() => {});
            const resp = await reqPromise;
            if (resp.status === 404 || resp.status === 405) {
                stats.telemetryDisabled = true;
                return { status: 507, ok: false };
            }
            if (resp.status === 413 || resp.status === 507) {
                stats.telemetryDisabled = true;
            }
            return resp;
        }

        const resp = await fetchImpl(rewritten.url, reqOpts);
        if (rewritten.kind !== 'pack' || resp.status !== 206) {
            return resp;
        }

        let counted = false;
        return {
            status: resp.status,
            ok: resp.ok,
            headers: resp.headers,
            async arrayBuffer() {
                let buf;
                try {
                    buf = await resp.arrayBuffer();
                } catch {
                    return new ArrayBuffer(0);
                }
                if (!counted) {
                    counted = true;
                    stats.bytesTransferred += buf.byteLength;
                    stats.packRequests += 1;
                }
                return buf;
            },
        };
    };
}

export async function openOpfsWithFallback(
    storage,
    fileName,
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
) {
    try {
        if (!storage || typeof storage.getDirectory !== 'function') {
            return { opfsHandle: null, opfsMode: 'stream-only' };
        }
        const root = await storage.getDirectory();
        const fileHandle = await root.getFileHandle(fileName, { create: true });
        if (typeof fileHandle.createSyncAccessHandle !== 'function') {
            return { opfsHandle: null, opfsMode: 'stream-only' };
        }
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const opfsHandle = await fileHandle.createSyncAccessHandle();
                return { opfsHandle, opfsMode: 'persistent' };
            } catch (lockErr) {
                if (attempt < 3 && lockErr && lockErr.name === 'NoModificationAllowedError') {
                    await sleepFn(50);
                } else {
                    throw lockErr;
                }
            }
        }
    } catch {
        // Degrade cleanly to Stream-Only Mode on OPFS lock contention or unavailability.
    }
    return { opfsHandle: null, opfsMode: 'stream-only' };
}

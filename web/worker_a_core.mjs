import * as Offsets from './vfs_offsets.js';
import { decodeQueryResult } from './query_codec.mjs';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const INITIAL_TOC_CAP = 64 * 1024;

function readCString(buffer, ptr) {
    const start = ptr >>> 0;
    if (!start) return '';
    const u8 = new Uint8Array(buffer);
    let end = start;
    const limit = Math.min(u8.length, start + 4096);
    while (end < limit && u8[end] !== 0) end++;
    return textDecoder.decode(u8.slice(start, end));
}

export class WorkerACore {
    constructor({ createMemory, createModule, postToMain, postToWorkerB }) {
        this.createMemory = createMemory;
        this.createModule = createModule;
        this.postToMain = postToMain;
        this.postToWorkerB = postToWorkerB;

        this.maxMemoryMB = 0;
        this.maxResultBytes = 0;

        this.wasmMemory = null;
        this.wasmModule = null;
        this.arenaPtr = 0;
        this.ctxPtr = 0;
        this.fsPtr = 0;
        this.tocBufPtr = 0;
        this.tocBufCap = 0;
        this.outPtr = 0;
        this.dbPtr = 0;
        this.fsMounted = false;
        this.buildRotated = false;
    }

    configure({ maxMemoryMB = 0, maxResultBytes = 0 } = {}) {
        this.maxMemoryMB = Number(maxMemoryMB) || 0;
        this.maxResultBytes = Number(maxResultBytes) || 0;
    }

    postBuildRotated(reason = 'build rotated') {
        if (!this.buildRotated) {
            this.buildRotated = true;
            this.postToMain({ type: 'BUILD_ROTATED', reason });
        }
    }

    async handleWorkerBMessage(msg) {
        if (!msg || msg.type !== 'GEOMETRY') return;
        const { manifestHeaderBytes, arenaBytes } = msg;

        try {
            const arenaPages = Math.ceil(arenaBytes / 65536);
            const initialPages = 1024 + arenaPages;
            let maximumPages = Math.min(65536, initialPages + 4096);
            if (this.maxMemoryMB > 0) {
                const requestedPages = Math.ceil((this.maxMemoryMB * 1024 * 1024) / 65536);
                if (requestedPages < initialPages) {
                    this.postToWorkerB({
                        type: 'RETRY_SMALLER_POOL',
                        reason: `initial memory (${initialPages} pages) exceeds maxMemoryMB (${this.maxMemoryMB} MB)`,
                    });
                    return;
                }
                maximumPages = Math.min(65536, requestedPages);
            }

            try {
                this.wasmMemory = this.createMemory({
                    initial: initialPages,
                    maximum: maximumPages,
                    shared: true,
                });
            } catch (memErr) {
                this.postToWorkerB({ type: 'RETRY_SMALLER_POOL', reason: memErr.message });
                return;
            }

            const mod = await this.createModule({ wasmMemory: this.wasmMemory });
            this.wasmModule = mod;

            const arenaPtr = mod._aligned_alloc(65536, arenaBytes);
            if (!arenaPtr) {
                this.postToWorkerB({ type: 'BOOT_ERROR', reason: 'aligned_alloc failed' });
                return;
            }
            this.arenaPtr = arenaPtr;

            const ctxSize = mod._streamdb_vfs_client_ctx_size();
            const ctxPtr = mod._malloc(ctxSize);
            const hdrPtr = mod._malloc(32);
            if (!ctxPtr || !hdrPtr) {
                if (hdrPtr) mod._free(hdrPtr);
                if (ctxPtr) mod._free(ctxPtr);
                this.postToWorkerB({ type: 'BOOT_ERROR', reason: 'malloc failed during arena init' });
                return;
            }

            let rc;
            try {
                new Uint8Array(this.wasmMemory.buffer, hdrPtr, 32).set(manifestHeaderBytes);
                rc = mod._vfs_init_arena(ctxPtr, arenaPtr, hdrPtr);
            } finally {
                mod._free(hdrPtr);
            }
            if (rc !== 0) {
                mod._free(ctxPtr);
                this.postToWorkerB({ type: 'BOOT_ERROR', reason: `vfs_init_arena failed: ${rc}` });
                return;
            }
            this.ctxPtr = ctxPtr;

            const fsSize = mod._streamdb_vfs_fs_struct_size();
            this.fsPtr = mod._malloc(fsSize);
            this.tocBufCap = INITIAL_TOC_CAP;
            this.tocBufPtr = mod._malloc(this.tocBufCap);
            this.outPtr = mod._malloc(16);
            if (!this.fsPtr || !this.tocBufPtr || !this.outPtr) {
                this.postToWorkerB({ type: 'BOOT_ERROR', reason: 'malloc failed for VFS buffers' });
                return;
            }
            new Uint8Array(this.wasmMemory.buffer, this.fsPtr, fsSize).fill(0);

            this.postToWorkerB({
                type: 'ARENA_READY',
                wasmMemory: this.wasmMemory,
                arenaOffset: this.arenaPtr,
            });
        } catch (err) {
            this.postToWorkerB({ type: 'BOOT_ERROR', reason: err.message });
        }
    }

    handleMainMessage(msg) {
        if (!msg) return;
        if (msg.type === 'CLOSE_DB') {
            this.handleCloseDb();
            return;
        }
        if (!this.wasmModule || !this.ctxPtr || !this.fsPtr) {
            this.postToMain({
                type: `${msg.type}_RES`,
                id: msg.id,
                ok: false,
                code: -1,
                error: 'WASM not initialized',
            });
            return;
        }
        if (msg.type === 'OPEN_DB') {
            this.handleOpenDb(msg);
        } else if (msg.type === 'QUERY') {
            this.handleQuery(msg);
        }
    }

    handleOpenDb(msg) {
        const mod = this.wasmModule;
        const dbPath = (msg.dbPath || 'db.sqlite').replace(/^\//, '');

        new DataView(this.wasmMemory.buffer, this.outPtr, 4).setUint32(0, 0, true);
        let rc = mod._vfs_fs_mount(
            this.fsPtr,
            this.ctxPtr,
            this.tocBufPtr,
            this.tocBufCap,
            Offsets.VFS_FS_MOUNT_TELEM_HYBRID,
            this.outPtr,
        );
        if (rc === Offsets.VFS_FS_ERR_BUF_TOO_SMALL) {
            const reqBytes = new DataView(this.wasmMemory.buffer, this.outPtr, 4).getUint32(0, true);
            if (reqBytes > this.tocBufCap) {
                const newPtr = mod._malloc(reqBytes);
                if (!newPtr) {
                    this.postToMain({
                        type: 'OPEN_DB_RES',
                        id: msg.id,
                        ok: false,
                        rotated: false,
                        code: Offsets.VFS_FS_ERR_BUF_TOO_SMALL,
                        error: 'out of memory growing TOC buffer',
                    });
                    return;
                }
                mod._free(this.tocBufPtr);
                this.tocBufPtr = newPtr;
                this.tocBufCap = reqBytes;
                rc = mod._vfs_fs_mount(
                    this.fsPtr,
                    this.ctxPtr,
                    this.tocBufPtr,
                    this.tocBufCap,
                    Offsets.VFS_FS_MOUNT_TELEM_HYBRID,
                    this.outPtr,
                );
            }
        }

        if (rc !== Offsets.VFS_FS_OK) {
            const rotated = rc === Offsets.VFS_FS_ERR_BUILD_ROTATED || mod._streamdb_is_build_rotated() !== 0;
            if (rotated) this.postBuildRotated('build rotated during mount');
            this.postToMain({
                type: 'OPEN_DB_RES',
                id: msg.id,
                ok: false,
                rotated,
                code: rc,
                error: `vfs_fs_mount failed: ${rc}`,
            });
            return;
        }
        this.fsMounted = true;

        const pathBytes = textEncoder.encode(`${dbPath}\0`);
        const pathPtr = mod._malloc(pathBytes.length);
        if (!pathPtr) {
            mod._vfs_fs_unmount(this.fsPtr);
            this.fsMounted = false;
            this.postToMain({
                type: 'OPEN_DB_RES',
                id: msg.id,
                ok: false,
                rotated: false,
                code: 7,
                error: 'out of memory allocating dbPath',
            });
            return;
        }

        try {
            new Uint8Array(this.wasmMemory.buffer, pathPtr, pathBytes.length).set(pathBytes);

            let totalDbBytes = 0;
            new DataView(this.wasmMemory.buffer, this.outPtr, 8).setBigUint64(0, 0n, true);
            if (mod._vfs_fs_stat(this.fsPtr, pathPtr, this.outPtr) === Offsets.VFS_FS_OK) {
                totalDbBytes = Number(new DataView(this.wasmMemory.buffer, this.outPtr, 8).getBigUint64(0, true));
            }

            new DataView(this.wasmMemory.buffer, this.outPtr, 4).setUint32(0, 0, true);
            const openRc = mod._streamdb_open(this.fsPtr, pathPtr, this.outPtr);
            if (openRc !== 0) {
                const rotated = mod._streamdb_is_build_rotated() !== 0;
                const errCode = mod._streamdb_last_errcode(0) || openRc;
                const errMsg = readCString(this.wasmMemory.buffer, mod._streamdb_last_error(0)) || `streamdb_open failed: ${openRc}`;
                mod._vfs_fs_unmount(this.fsPtr);
                this.fsMounted = false;
                if (rotated) this.postBuildRotated(errMsg);
                this.postToMain({
                    type: 'OPEN_DB_RES',
                    id: msg.id,
                    ok: false,
                    rotated,
                    code: errCode,
                    error: errMsg,
                });
                return;
            }

            this.dbPtr = new DataView(this.wasmMemory.buffer, this.outPtr, 4).getUint32(0, true);
            this.postToMain({
                type: 'OPEN_DB_RES',
                id: msg.id,
                ok: true,
                totalDbBytes,
            });
        } finally {
            mod._free(pathPtr);
        }
    }

    handleQuery(msg) {
        const mod = this.wasmModule;
        if (!this.dbPtr) {
            this.postToMain({
                type: 'QUERY_RES',
                id: msg.id,
                ok: false,
                rotated: false,
                code: 21,
                error: 'database is not open',
            });
            return;
        }
        if (this.buildRotated || mod._streamdb_is_build_rotated() !== 0) {
            this.postBuildRotated('database build rotated');
            this.postToMain({
                type: 'QUERY_RES',
                id: msg.id,
                ok: false,
                rotated: true,
                code: 10,
                error: 'database build rotated',
            });
            return;
        }

        let sqlPtr = 0;
        let paramsPtr = 0;
        let resBufPtr = 0;

        try {
            const sqlBytes = textEncoder.encode(`${msg.sql ?? ''}\0`);
            sqlPtr = mod._malloc(sqlBytes.length);
            if (!sqlPtr) throw new Error('out of memory allocating SQL buffer');
            new Uint8Array(this.wasmMemory.buffer, sqlPtr, sqlBytes.length).set(sqlBytes);

            const paramsBytes = msg.paramsBytes instanceof Uint8Array ? msg.paramsBytes : null;
            const paramsLen = paramsBytes ? paramsBytes.byteLength : 0;
            if (paramsLen > 0) {
                paramsPtr = mod._malloc(paramsLen);
                if (!paramsPtr) throw new Error('out of memory allocating params buffer');
                new Uint8Array(this.wasmMemory.buffer, paramsPtr, paramsLen).set(paramsBytes);
            }

            const maxResultBytes = msg.maxResultBytes !== undefined ? Number(msg.maxResultBytes) : this.maxResultBytes;
            const outDvBefore = new DataView(this.wasmMemory.buffer, this.outPtr, 8);
            outDvBefore.setUint32(0, 0, true);
            outDvBefore.setUint32(4, 0, true);

            const rc = mod._streamdb_query_bin(
                this.dbPtr,
                sqlPtr,
                paramsPtr,
                paramsLen,
                maxResultBytes,
                this.outPtr,
                this.outPtr + 4,
            );

            // Re-read from fresh wasmMemory.buffer in case C grew WASM memory during query execution.
            const outDvAfter = new DataView(this.wasmMemory.buffer, this.outPtr, 8);
            resBufPtr = outDvAfter.getUint32(0, true);
            const resLen = outDvAfter.getUint32(4, true);

            if (rc !== 0) {
                const rotated = mod._streamdb_is_build_rotated() !== 0;
                const errCode = mod._streamdb_last_errcode(this.dbPtr) || rc;
                const errMsg = readCString(this.wasmMemory.buffer, mod._streamdb_last_error(this.dbPtr)) || `SQLite error ${rc}`;
                if (rotated) this.postBuildRotated(errMsg);
                this.postToMain({
                    type: 'QUERY_RES',
                    id: msg.id,
                    ok: false,
                    rotated,
                    code: errCode,
                    error: errMsg,
                });
                return;
            }

            const decoded = decodeQueryResult(new Uint8Array(this.wasmMemory.buffer, resBufPtr, resLen));
            this.postToMain(
                {
                    type: 'QUERY_RES',
                    id: msg.id,
                    ok: true,
                    columns: decoded.columns,
                    rows: decoded.rows,
                    rowCount: decoded.rowCount,
                },
                decoded.transferables,
            );
        } catch (err) {
            this.postToMain({
                type: 'QUERY_RES',
                id: msg.id,
                ok: false,
                rotated: false,
                code: -1,
                error: err.message,
            });
        } finally {
            if (resBufPtr) mod._streamdb_free(resBufPtr);
            if (paramsPtr) mod._free(paramsPtr);
            if (sqlPtr) mod._free(sqlPtr);
        }
    }

    handleCloseDb() {
        if (!this.wasmModule) return;
        if (this.dbPtr) {
            this.wasmModule._streamdb_close(this.dbPtr);
            this.dbPtr = 0;
        }
        if (this.fsMounted) {
            this.wasmModule._vfs_fs_unmount(this.fsPtr);
            this.fsMounted = false;
        }
    }
}

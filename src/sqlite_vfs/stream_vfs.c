#define _POSIX_C_SOURCE 200809L

#include "stream_vfs.h"
#include "vfs_fs.h"

#include <string.h>
#include <time.h>

typedef struct StreamVfsState {
    StreamVfsBackend backend;
    int              has_backend;
    int              build_rotated;
    uint64_t         rng_state;
} StreamVfsState;

typedef struct StreamVfsFile {
    sqlite3_file base;
    uint32_t     vfs_fd;
    uint64_t     file_size;
    int          is_open;
} StreamVfsFile;

static StreamVfsState g_state;

static int has_suffix(const char* s, const char* suffix) {
    size_t slen = strlen(s);
    size_t suflen = strlen(suffix);
    if (slen < suflen) return 0;
    return memcmp(s + slen - suflen, suffix, suflen) == 0;
}

static int has_sidecar_suffix(const char* path) {
    return has_suffix(path, "-wal") ||
           has_suffix(path, "-journal") ||
           has_suffix(path, "-shm");
}

static int backend_is_rotated(const StreamVfsState* st) {
    if (!st->has_backend || !st->backend.is_rotated_fn) return 0;
    return st->backend.is_rotated_fn(st->backend.ctx) != 0;
}

/* Production VfsFs adapter */
static int32_t vfs_fs_backend_stat(void* ctx, const char* path, uint64_t* size_out) {
    return vfs_fs_stat((VfsFs*)ctx, path, size_out);
}

static int32_t vfs_fs_backend_open(void* ctx, const char* path, uint32_t* fd_out) {
    return vfs_fs_open((VfsFs*)ctx, path, fd_out);
}

static int64_t vfs_fs_backend_pread(void* ctx, uint32_t fd, uint64_t offset, uint8_t* dst, size_t len) {
    return vfs_fs_pread((VfsFs*)ctx, fd, offset, dst, len);
}

static int32_t vfs_fs_backend_close(void* ctx, uint32_t fd) {
    return vfs_fs_close((VfsFs*)ctx, fd);
}

static int vfs_fs_backend_is_rotated(void* ctx) {
    VfsFs* fs = (VfsFs*)ctx;
    if (!fs || !fs->ctx || !fs->ctx->ctrl) return 0;
    return atomic_load_explicit(&fs->ctx->ctrl->build_rotated_flag, memory_order_acquire) != 0 ? 1 : 0;
}

/* sqlite3_io_methods (v1, read-only immutable) */
static int stream_xClose(sqlite3_file* pFile) {
    StreamVfsFile* f = (StreamVfsFile*)pFile;
    if (f->is_open && g_state.has_backend && g_state.backend.close_fn) {
        (void)g_state.backend.close_fn(g_state.backend.ctx, f->vfs_fd);
    }
    f->is_open = 0;
    return SQLITE_OK;
}

static int stream_xRead(sqlite3_file* pFile, void* zBuf, int iAmt, sqlite3_int64 iOfst) {
    if (iAmt == 0) return SQLITE_OK;
    StreamVfsFile* f = (StreamVfsFile*)pFile;
    if (!zBuf || iAmt < 0 || iOfst < 0 || !f->is_open || !g_state.has_backend) {
        return SQLITE_IOERR_READ;
    }

    if (g_state.build_rotated || backend_is_rotated(&g_state)) {
        g_state.build_rotated = 1;
        return SQLITE_IOERR_READ;
    }

    uint64_t off = (uint64_t)iOfst;
    size_t amt = (size_t)iAmt;
    uint8_t* dst = (uint8_t*)zBuf;

    int64_t rc = g_state.backend.pread_fn(g_state.backend.ctx, f->vfs_fd, off, dst, amt);
    if (rc < 0) {
        if (rc == VFS_FS_ERR_BUILD_ROTATED || backend_is_rotated(&g_state)) {
            g_state.build_rotated = 1;
        }
        return SQLITE_IOERR_READ;
    }

    if ((uint64_t)rc == (uint64_t)amt) {
        return SQLITE_OK;
    }

    if ((uint64_t)rc > (uint64_t)amt) {
        return SQLITE_IOERR_READ;
    }

    /* Partial read: check straddling-block Build Rotation before EOF */
    if (g_state.build_rotated || backend_is_rotated(&g_state)) {
        g_state.build_rotated = 1;
        return SQLITE_IOERR_READ;
    }

    if (off >= f->file_size || (uint64_t)rc >= f->file_size - off) {
        memset(dst + (size_t)rc, 0, amt - (size_t)rc);
        return SQLITE_IOERR_SHORT_READ;
    }

    /* Mid-read partial failure: never zero-fill */
    return SQLITE_IOERR_READ;
}

static int stream_xWrite(sqlite3_file* pFile, const void* zBuf, int iAmt, sqlite3_int64 iOfst) {
    (void)pFile; (void)zBuf; (void)iAmt; (void)iOfst;
    return SQLITE_READONLY;
}

static int stream_xTruncate(sqlite3_file* pFile, sqlite3_int64 size) {
    (void)pFile; (void)size;
    return SQLITE_READONLY;
}

static int stream_xSync(sqlite3_file* pFile, int flags) {
    (void)pFile; (void)flags;
    return SQLITE_OK;
}

static int stream_xFileSize(sqlite3_file* pFile, sqlite3_int64* pSize) {
    StreamVfsFile* f = (StreamVfsFile*)pFile;
    if (!pSize) return SQLITE_IOERR_FSTAT;
    *pSize = (sqlite3_int64)f->file_size;
    return SQLITE_OK;
}

static int stream_xLock(sqlite3_file* pFile, int eLock) {
    (void)pFile; (void)eLock;
    return SQLITE_OK;
}

static int stream_xUnlock(sqlite3_file* pFile, int eLock) {
    (void)pFile; (void)eLock;
    return SQLITE_OK;
}

static int stream_xCheckReservedLock(sqlite3_file* pFile, int* pResOut) {
    (void)pFile;
    if (pResOut) *pResOut = 0;
    return SQLITE_OK;
}

static int stream_xFileControl(sqlite3_file* pFile, int op, void* pArg) {
    (void)pFile;
    if (op == SQLITE_FCNTL_MMAP_SIZE) {
        if (pArg) *(sqlite3_int64*)pArg = 0;
        return SQLITE_OK;
    }
    return SQLITE_NOTFOUND;
}

static int stream_xSectorSize(sqlite3_file* pFile) {
    (void)pFile;
    return 4096;
}

static int stream_xDeviceCharacteristics(sqlite3_file* pFile) {
    (void)pFile;
    return SQLITE_IOCAP_IMMUTABLE;
}

static const sqlite3_io_methods g_io_methods = {
    1,
    stream_xClose,
    stream_xRead,
    stream_xWrite,
    stream_xTruncate,
    stream_xSync,
    stream_xFileSize,
    stream_xLock,
    stream_xUnlock,
    stream_xCheckReservedLock,
    stream_xFileControl,
    stream_xSectorSize,
    stream_xDeviceCharacteristics,
    NULL, NULL, NULL, NULL,
    NULL, NULL
};

/* sqlite3_vfs (v3) */
static int stream_xOpen(sqlite3_vfs* pVfs, sqlite3_filename zName, sqlite3_file* pFile,
                        int flags, int* pOutFlags) {
    (void)pVfs;
    pFile->pMethods = NULL;

    StreamVfsFile* f = (StreamVfsFile*)pFile;
    f->vfs_fd = 0;
    f->file_size = 0;
    f->is_open = 0;

    if (!g_state.has_backend || !zName || zName[0] == '\0') {
        return SQLITE_CANTOPEN;
    }
    if (!(flags & SQLITE_OPEN_MAIN_DB)) {
        return SQLITE_CANTOPEN;
    }
    if (flags & (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE |
                 SQLITE_OPEN_DELETEONCLOSE | SQLITE_OPEN_EXCLUSIVE)) {
        return SQLITE_CANTOPEN;
    }
    if (has_sidecar_suffix(zName)) {
        return SQLITE_CANTOPEN;
    }

    uint64_t size = 0;
    int32_t rc = g_state.backend.stat_fn(g_state.backend.ctx, zName, &size);
    if (rc != VFS_FS_OK) {
        if (rc == VFS_FS_ERR_BUILD_ROTATED) g_state.build_rotated = 1;
        return SQLITE_CANTOPEN;
    }

    uint32_t fd = 0;
    rc = g_state.backend.open_fn(g_state.backend.ctx, zName, &fd);
    if (rc != VFS_FS_OK) {
        if (rc == VFS_FS_ERR_BUILD_ROTATED) g_state.build_rotated = 1;
        return SQLITE_CANTOPEN;
    }

    f->vfs_fd = fd;
    f->file_size = size;
    f->is_open = 1;
    pFile->pMethods = &g_io_methods;
    if (pOutFlags) *pOutFlags = SQLITE_OPEN_READONLY;
    return SQLITE_OK;
}

static int stream_xDelete(sqlite3_vfs* pVfs, const char* zName, int syncDir) {
    (void)pVfs; (void)zName; (void)syncDir;
    return SQLITE_READONLY;
}

static int stream_xAccess(sqlite3_vfs* pVfs, const char* zName, int flags, int* pResOut) {
    (void)pVfs;
    if (!pResOut) return SQLITE_OK;
    *pResOut = 0;

    if (!g_state.has_backend || !zName || zName[0] == '\0') {
        return SQLITE_OK;
    }
    if (flags == SQLITE_ACCESS_READWRITE || has_sidecar_suffix(zName)) {
        return SQLITE_OK;
    }

    uint64_t size = 0;
    int32_t rc = g_state.backend.stat_fn(g_state.backend.ctx, zName, &size);
    if (rc == VFS_FS_OK) {
        *pResOut = 1;
    } else if (rc == VFS_FS_ERR_BUILD_ROTATED) {
        g_state.build_rotated = 1;
    }
    return SQLITE_OK;
}

static int stream_xFullPathname(sqlite3_vfs* pVfs, const char* zName, int nOut, char* zOut) {
    (void)pVfs;
    if (!zName || !zOut || nOut <= 0) return SQLITE_CANTOPEN;
    /* VFSI canonical paths reject leading '/'; strip a single leading slash for URI compatibility. */
    if (zName[0] == '/' && zName[1] != '/') {
        zName++;
    }
    size_t len = strlen(zName);
    if (len > VFS_FS_MAX_PATH_LEN || len + 1 > (size_t)nOut) {
        return SQLITE_CANTOPEN_FULLPATH;
    }
    memcpy(zOut, zName, len + 1);
    return SQLITE_OK;
}

static int stream_xRandomness(sqlite3_vfs* pVfs, int nByte, char* zOut) {
    (void)pVfs;
    if (nByte <= 0 || !zOut) return 0;
    if (g_state.rng_state == 0) {
        struct timespec ts = {0, 0};
        clock_gettime(CLOCK_MONOTONIC, &ts);
        g_state.rng_state = ((uint64_t)ts.tv_sec << 32) ^ (uint64_t)ts.tv_nsec ^ 0x9E3779B97F4A7C15ULL;
        if (g_state.rng_state == 0) g_state.rng_state = 1;
    }
    for (int i = 0; i < nByte; i++) {
        uint64_t x = g_state.rng_state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        g_state.rng_state = x;
        zOut[i] = (char)((x * 0x2545F4914F6CDD1DULL) >> 56);
    }
    return nByte;
}

static int stream_xSleep(sqlite3_vfs* pVfs, int microseconds) {
    (void)pVfs;
    if (microseconds > 0) {
        struct timespec ts;
        ts.tv_sec = microseconds / 1000000;
        ts.tv_nsec = (long)(microseconds % 1000000) * 1000L;
        nanosleep(&ts, NULL);
    }
    return microseconds;
}

static int stream_xCurrentTimeInt64(sqlite3_vfs* pVfs, sqlite3_int64* piNow) {
    (void)pVfs;
    if (!piNow) return SQLITE_ERROR;
    struct timespec ts = {0, 0};
    clock_gettime(CLOCK_REALTIME, &ts);
    *piNow = 210866760000000LL + (sqlite3_int64)ts.tv_sec * 1000LL + (sqlite3_int64)(ts.tv_nsec / 1000000L);
    return SQLITE_OK;
}

static int stream_xCurrentTime(sqlite3_vfs* pVfs, double* prNow) {
    if (!prNow) return SQLITE_ERROR;
    sqlite3_int64 ms = 0;
    int rc = stream_xCurrentTimeInt64(pVfs, &ms);
    if (rc == SQLITE_OK) *prNow = (double)ms / 86400000.0;
    return rc;
}

static int stream_xGetLastError(sqlite3_vfs* pVfs, int nBuf, char* zBuf) {
    (void)pVfs;
    if (nBuf > 0 && zBuf) zBuf[0] = '\0';
    return 0;
}

static sqlite3_vfs g_vfs = {
    3,
    (int)sizeof(StreamVfsFile),
    VFS_FS_MAX_PATH_LEN,
    NULL,
    STREAMDB_VFS_NAME,
    &g_state,
    stream_xOpen,
    stream_xDelete,
    stream_xAccess,
    stream_xFullPathname,
    NULL, NULL, NULL, NULL,
    stream_xRandomness,
    stream_xSleep,
    stream_xCurrentTime,
    stream_xGetLastError,
    stream_xCurrentTimeInt64,
    NULL, NULL, NULL
};

int sqlite3_os_init(void) {
    return sqlite3_vfs_register(&g_vfs, 1);
}

int sqlite3_os_end(void) {
    int rc = sqlite3_vfs_unregister(&g_vfs);
    memset(&g_state, 0, sizeof(g_state));
    return rc;
}

size_t streamdb_vfs_client_ctx_size(void) {
    return sizeof(VfsClientContext);
}

size_t streamdb_vfs_fs_struct_size(void) {
    return sizeof(VfsFs);
}

int streamdb_vfs_set_backend(const StreamVfsBackend* backend) {
    if (!backend || !backend->stat_fn || !backend->open_fn ||
        !backend->pread_fn || !backend->close_fn) {
        return SQLITE_MISUSE;
    }
    g_state.backend = *backend;
    g_state.has_backend = 1;
    g_state.build_rotated = 0;
    return SQLITE_OK;
}

int streamdb_vfs_attach_fs(struct VfsFs* fs) {
    if (!fs) return SQLITE_MISUSE;
    StreamVfsBackend b = {
        .ctx = fs,
        .stat_fn = vfs_fs_backend_stat,
        .open_fn = vfs_fs_backend_open,
        .pread_fn = vfs_fs_backend_pread,
        .close_fn = vfs_fs_backend_close,
        .is_rotated_fn = vfs_fs_backend_is_rotated,
    };
    return streamdb_vfs_set_backend(&b);
}

int streamdb_open(struct VfsFs* fs, const char* db_path, sqlite3** out_db) {
    if (!fs || !db_path || !out_db) return SQLITE_MISUSE;
    *out_db = NULL;

    int rc = streamdb_vfs_attach_fs(fs);
    if (rc != SQLITE_OK) return rc;

    sqlite3* db = NULL;
    rc = sqlite3_open_v2(db_path, &db, SQLITE_OPEN_READONLY, STREAMDB_VFS_NAME);
    if (rc != SQLITE_OK) {
        if (db) sqlite3_close(db);
        return rc;
    }
    *out_db = db;
    return SQLITE_OK;
}

int streamdb_close(sqlite3* db) {
    if (!db) return SQLITE_OK;
    return sqlite3_close(db);
}

int streamdb_is_build_rotated(void) {
    return g_state.build_rotated;
}

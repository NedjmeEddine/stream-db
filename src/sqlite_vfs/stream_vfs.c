#define _POSIX_C_SOURCE 200809L

#include "stream_vfs.h"
#include "vfs_fs.h"

#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct StreamVfsState {
    StreamVfsBackend backend;
    int              has_backend;
    int              build_rotated;
    int              last_errcode;
    char             last_errmsg[256];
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
    g_state.last_errcode = SQLITE_OK;
    g_state.last_errmsg[0] = '\0';

    int rc = streamdb_vfs_attach_fs(fs);
    if (rc != SQLITE_OK) return rc;

    sqlite3* db = NULL;
    rc = sqlite3_open_v2(db_path, &db, SQLITE_OPEN_READONLY, STREAMDB_VFS_NAME);
    if (rc != SQLITE_OK) {
        g_state.last_errcode = rc;
        snprintf(g_state.last_errmsg, sizeof(g_state.last_errmsg), "%s",
                 db ? sqlite3_errmsg(db) : sqlite3_errstr(rc));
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

/* Milestone 3: Binary query & positional '?' bind path */
static void* default_realloc(void* ptr, size_t size) {
    return realloc(ptr, size);
}

static void* (*g_realloc_fn)(void*, size_t) = default_realloc;

void streamdb_set_realloc_hook(void* (*fn)(void*, size_t)) {
    g_realloc_fn = fn ? fn : default_realloc;
}

void streamdb_free(void* ptr) {
    free(ptr);
}

static int set_custom_error(int code, const char* msg) {
    g_state.last_errcode = code;
    snprintf(g_state.last_errmsg, sizeof(g_state.last_errmsg), "%s", msg ? msg : "");
    return code;
}

static int set_sqlite_error(sqlite3* db, int code) {
    g_state.last_errcode = code;
    snprintf(g_state.last_errmsg, sizeof(g_state.last_errmsg), "%s",
             db ? sqlite3_errmsg(db) : sqlite3_errstr(code));
    return code;
}

const char* streamdb_last_error(sqlite3* db) {
    if (g_state.last_errmsg[0] != '\0') return g_state.last_errmsg;
    return db ? sqlite3_errmsg(db) : "invalid database handle";
}

int streamdb_last_errcode(sqlite3* db) {
    if (g_state.last_errcode != SQLITE_OK) return g_state.last_errcode;
    return db ? sqlite3_errcode(db) : SQLITE_MISUSE;
}

typedef struct ByteBuf {
    uint8_t* data;
    size_t   len;
    size_t   cap;
    size_t   max_bytes;
} ByteBuf;

static int buf_reserve(ByteBuf* b, size_t extra) {
    if (extra > SIZE_MAX - b->len) return SQLITE_NOMEM;
    size_t need = b->len + extra;
    if (b->max_bytes > 0 && need > b->max_bytes) return SQLITE_TOOBIG;
    if (need <= b->cap) return SQLITE_OK;

    size_t new_cap = b->cap ? b->cap : 256u;
    while (new_cap < need) {
        if (new_cap > SIZE_MAX / 2) {
            new_cap = need;
            break;
        }
        new_cap *= 2;
    }
    if (b->max_bytes > 0 && new_cap > b->max_bytes) {
        new_cap = b->max_bytes;
    }

    uint8_t* next = (uint8_t*)g_realloc_fn(b->data, new_cap);
    if (!next) return SQLITE_NOMEM;
    b->data = next;
    b->cap = new_cap;
    return SQLITE_OK;
}

static int buf_append_bytes(ByteBuf* b, const void* src, size_t n) {
    int rc = buf_reserve(b, n);
    if (rc != SQLITE_OK) return rc;
    if (n > 0) memcpy(b->data + b->len, src, n);
    b->len += n;
    return SQLITE_OK;
}

static int buf_append_u8(ByteBuf* b, uint8_t v) {
    return buf_append_bytes(b, &v, 1);
}

static void encode_le32(uint8_t out[4], uint32_t v) {
    out[0] = (uint8_t)(v & 0xFFu);
    out[1] = (uint8_t)((v >> 8) & 0xFFu);
    out[2] = (uint8_t)((v >> 16) & 0xFFu);
    out[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static int buf_append_u32(ByteBuf* b, uint32_t v) {
    uint8_t le[4];
    encode_le32(le, v);
    return buf_append_bytes(b, le, 4);
}

static int buf_append_u64(ByteBuf* b, uint64_t v) {
    uint8_t le[8];
    for (int i = 0; i < 8; i++) le[i] = (uint8_t)((v >> (i * 8)) & 0xFFu);
    return buf_append_bytes(b, le, 8);
}

static uint32_t decode_le32(const uint8_t* p) {
    return (uint32_t)p[0] |
           ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static uint64_t decode_le64(const uint8_t* p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v |= ((uint64_t)p[i]) << (i * 8);
    return v;
}

static int bind_params(sqlite3* db, sqlite3_stmt* stmt, const uint8_t* buf, size_t len) {
    if (!buf || len == 0) return SQLITE_OK;
    if (len < 4) return set_custom_error(SQLITE_MISUSE, "truncated params header");

    uint32_t count = decode_le32(buf);
    size_t pos = 4;

    for (uint32_t i = 0; i < count; i++) {
        if (pos >= len) return set_custom_error(SQLITE_MISUSE, "truncated params payload");
        if (i >= (uint32_t)INT_MAX) return set_custom_error(SQLITE_RANGE, "parameter index overflow");
        int idx = (int)i + 1;
        uint8_t tag = buf[pos++];
        int rc = SQLITE_OK;

        switch (tag) {
            case STREAMDB_TAG_NULL:
                rc = sqlite3_bind_null(stmt, idx);
                break;
            case STREAMDB_TAG_INT64: {
                if (len - pos < 8) return set_custom_error(SQLITE_MISUSE, "truncated INT64 param");
                uint64_t u = decode_le64(buf + pos);
                int64_t val = 0;
                memcpy(&val, &u, 8);
                pos += 8;
                rc = sqlite3_bind_int64(stmt, idx, (sqlite3_int64)val);
                break;
            }
            case STREAMDB_TAG_FLOAT64: {
                if (len - pos < 8) return set_custom_error(SQLITE_MISUSE, "truncated FLOAT64 param");
                uint64_t u = decode_le64(buf + pos);
                double val = 0.0;
                memcpy(&val, &u, 8);
                pos += 8;
                rc = sqlite3_bind_double(stmt, idx, val);
                break;
            }
            case STREAMDB_TAG_TEXT: {
                if (len - pos < 4) return set_custom_error(SQLITE_MISUSE, "truncated TEXT length");
                uint32_t blen = decode_le32(buf + pos);
                pos += 4;
                if (blen > (uint32_t)INT_MAX || len - pos < (size_t)blen) {
                    return set_custom_error(SQLITE_MISUSE, "truncated TEXT param");
                }
                const char* s = blen ? (const char*)(buf + pos) : "";
                rc = sqlite3_bind_text(stmt, idx, s, (int)blen, SQLITE_STATIC);
                pos += (size_t)blen;
                break;
            }
            case STREAMDB_TAG_BLOB: {
                if (len - pos < 4) return set_custom_error(SQLITE_MISUSE, "truncated BLOB length");
                uint32_t blen = decode_le32(buf + pos);
                pos += 4;
                if (blen > (uint32_t)INT_MAX || len - pos < (size_t)blen) {
                    return set_custom_error(SQLITE_MISUSE, "truncated BLOB param");
                }
                const void* p = blen ? (const void*)(buf + pos) : (const void*)"";
                rc = sqlite3_bind_blob(stmt, idx, p, (int)blen, SQLITE_STATIC);
                pos += (size_t)blen;
                break;
            }
            default:
                return set_custom_error(SQLITE_MISUSE, "unknown parameter tag");
        }

        if (rc != SQLITE_OK) return set_sqlite_error(db, rc);
    }

    if (pos != len) return set_custom_error(SQLITE_MISUSE, "trailing bytes in params buffer");
    return SQLITE_OK;
}

static int serialize_cell(sqlite3* db, sqlite3_stmt* stmt, int col, ByteBuf* b) {
    int ctype = sqlite3_column_type(stmt, col);
    int rc = SQLITE_OK;

    switch (ctype) {
        case SQLITE_NULL:
            return buf_append_u8(b, STREAMDB_TAG_NULL);
        case SQLITE_INTEGER: {
            int64_t val = (int64_t)sqlite3_column_int64(stmt, col);
            uint64_t u = 0;
            memcpy(&u, &val, 8);
            rc = buf_append_u8(b, STREAMDB_TAG_INT64);
            if (rc != SQLITE_OK) return rc;
            return buf_append_u64(b, u);
        }
        case SQLITE_FLOAT: {
            double val = sqlite3_column_double(stmt, col);
            uint64_t u = 0;
            memcpy(&u, &val, 8);
            rc = buf_append_u8(b, STREAMDB_TAG_FLOAT64);
            if (rc != SQLITE_OK) return rc;
            return buf_append_u64(b, u);
        }
        case SQLITE_TEXT: {
            const unsigned char* txt = sqlite3_column_text(stmt, col);
            int n = sqlite3_column_bytes(stmt, col);
            if (!txt || n < 0) return SQLITE_NOMEM;
            rc = buf_append_u8(b, STREAMDB_TAG_TEXT);
            if (rc != SQLITE_OK) return rc;
            rc = buf_append_u32(b, (uint32_t)n);
            if (rc != SQLITE_OK) return rc;
            return buf_append_bytes(b, txt, (size_t)n);
        }
        case SQLITE_BLOB:
        default: {
            const void* blob = sqlite3_column_blob(stmt, col);
            int n = sqlite3_column_bytes(stmt, col);
            if (n < 0 || (n > 0 && !blob) || sqlite3_errcode(db) == SQLITE_NOMEM) {
                return SQLITE_NOMEM;
            }
            rc = buf_append_u8(b, STREAMDB_TAG_BLOB);
            if (rc != SQLITE_OK) return rc;
            rc = buf_append_u32(b, (uint32_t)n);
            if (rc != SQLITE_OK) return rc;
            return buf_append_bytes(b, blob, (size_t)n);
        }
    }
}

int streamdb_query_bin(sqlite3* db,
                       const char* sql,
                       const uint8_t* params_buf,
                       size_t params_len,
                       size_t max_result_bytes,
                       uint8_t** out_buf,
                       size_t* out_len) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;

    if (!db || !sql || !out_buf || !out_len || (params_len > 0 && !params_buf)) {
        return set_custom_error(SQLITE_MISUSE, "invalid streamdb_query_bin argument");
    }

    g_state.last_errcode = SQLITE_OK;
    g_state.last_errmsg[0] = '\0';

    sqlite3_stmt* stmt = NULL;
    const char* tail = NULL;
    int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, &tail);
    if (rc != SQLITE_OK) {
        if (stmt) sqlite3_finalize(stmt);
        return set_sqlite_error(db, rc);
    }
    if (!stmt) {
        return set_custom_error(SQLITE_MISUSE, "empty SQL statement");
    }

    while (tail && *tail != '\0') {
        sqlite3_stmt* stmt2 = NULL;
        const char* next_tail = NULL;
        int rc2 = sqlite3_prepare_v2(db, tail, -1, &stmt2, &next_tail);
        if (rc2 != SQLITE_OK) {
            if (stmt2) sqlite3_finalize(stmt2);
            sqlite3_finalize(stmt);
            return set_sqlite_error(db, rc2);
        }
        if (stmt2 != NULL) {
            sqlite3_finalize(stmt2);
            sqlite3_finalize(stmt);
            return set_custom_error(SQLITE_MISUSE, "multi-statement SQL is not supported");
        }
        if (!next_tail || next_tail == tail) break;
        tail = next_tail;
    }

    rc = bind_params(db, stmt, params_buf, params_len);
    if (rc != SQLITE_OK) {
        sqlite3_finalize(stmt);
        return rc;
    }

    int col_count = sqlite3_column_count(stmt);
    ByteBuf buf = {NULL, 0, 0, max_result_bytes};

    rc = buf_append_u32(&buf, (uint32_t)col_count);
    if (rc == SQLITE_OK) rc = buf_append_u32(&buf, 0); /* row_count placeholder */

    for (int c = 0; c < col_count && rc == SQLITE_OK; c++) {
        const char* cname = sqlite3_column_name(stmt, c);
        if (!cname) {
            rc = SQLITE_NOMEM;
            break;
        }
        size_t nlen = strlen(cname);
        rc = buf_append_u32(&buf, (uint32_t)nlen);
        if (rc == SQLITE_OK) rc = buf_append_bytes(&buf, cname, nlen);
    }

    uint32_t row_count = 0;
    int step_rc = SQLITE_DONE;
    while (rc == SQLITE_OK && (step_rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        if (row_count == UINT32_MAX) {
            rc = SQLITE_TOOBIG;
            break;
        }
        row_count++;
        for (int c = 0; c < col_count && rc == SQLITE_OK; c++) {
            rc = serialize_cell(db, stmt, c, &buf);
        }
    }

    if (rc != SQLITE_OK) {
        free(buf.data);
        sqlite3_finalize(stmt);
        if (rc == SQLITE_TOOBIG) return set_custom_error(SQLITE_TOOBIG, "result exceeds maxResultBytes");
        if (rc == SQLITE_NOMEM) return set_custom_error(SQLITE_NOMEM, "out of memory serializing query result");
        return set_custom_error(rc, "query serialization failed");
    }

    if (step_rc != SQLITE_DONE) {
        free(buf.data);
        sqlite3_finalize(stmt);
        return set_sqlite_error(db, step_rc);
    }

    encode_le32(buf.data + 4, row_count);
    sqlite3_finalize(stmt);
    *out_buf = buf.data;
    *out_len = buf.len;
    return SQLITE_OK;
}

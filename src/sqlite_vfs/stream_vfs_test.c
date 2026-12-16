#define _POSIX_C_SOURCE 200809L

#include <assert.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "sqlite3.h"
#include "stream_vfs.h"
#include "vfs_fs.h"
#include "vfs_hal.h"
#include "vfs_policy.h"

#define MOCK_ERR_BUILD_ROTATED (-2)
#define MOCK_ERR_IO            (-3)
#define MOCK_ERR_NOT_FOUND     (-4)
#define MOCK_ERR_INVALID_PATH  (-100)

typedef struct MockStore {
    const char*    name;
    const uint8_t* data;
    uint64_t       size;
    int            open_calls;
    int            close_calls;
    int            force_err;        /* if < 0, pread returns this */
    int64_t        force_short_rc;   /* if >= 0, pread copies at most this many bytes */
    int            rotated;          /* returned by is_rotated_fn */
    int            rotate_on_pread;  /* if 1, sets rotated=1 during pread */
} MockStore;

static int32_t mock_stat(void* ctx, const char* path, uint64_t* size_out) {
    MockStore* s = (MockStore*)ctx;
    if (!path || path[0] == '/') return MOCK_ERR_INVALID_PATH;
    if (strcmp(path, s->name) != 0) return MOCK_ERR_NOT_FOUND;
    *size_out = s->size;
    return 0;
}

static int32_t mock_open(void* ctx, const char* path, uint32_t* fd_out) {
    MockStore* s = (MockStore*)ctx;
    if (!path || path[0] == '/') return MOCK_ERR_INVALID_PATH;
    if (strcmp(path, s->name) != 0) return MOCK_ERR_NOT_FOUND;
    s->open_calls++;
    *fd_out = 42u;
    return 0;
}

static int64_t mock_pread(void* ctx, uint32_t fd, uint64_t offset, uint8_t* dst, size_t len) {
    MockStore* s = (MockStore*)ctx;
    assert(fd == 42u);
    if (s->rotate_on_pread) {
        s->rotated = 1;
    }
    if (s->force_err < 0) {
        return s->force_err;
    }
    if (offset >= s->size) {
        return 0;
    }
    uint64_t avail = s->size - offset;
    size_t n = (len < avail) ? len : (size_t)avail;
    if (s->force_short_rc >= 0 && (uint64_t)s->force_short_rc < n) {
        n = (size_t)s->force_short_rc;
    }
    if (n > 0) {
        memcpy(dst, s->data + offset, n);
    }
    return (int64_t)n;
}

static int32_t mock_close(void* ctx, uint32_t fd) {
    MockStore* s = (MockStore*)ctx;
    assert(fd == 42u);
    s->close_calls++;
    return 0;
}

static int mock_is_rotated(void* ctx) {
    MockStore* s = (MockStore*)ctx;
    return s->rotated;
}

static void bind_mock(MockStore* s) {
    StreamVfsBackend b = {
        .ctx = s,
        .stat_fn = mock_stat,
        .open_fn = mock_open,
        .pread_fn = mock_pread,
        .close_fn = mock_close,
        .is_rotated_fn = mock_is_rotated,
    };
    assert(streamdb_vfs_set_backend(&b) == SQLITE_OK);
}

static void exec_ok(sqlite3* db, const char* sql) {
    char* err = NULL;
    int rc = sqlite3_exec(db, sql, NULL, NULL, &err);
    if (rc != SQLITE_OK) {
        fprintf(stderr, "SQL failed (%d): %s\nSQL: %s\n", rc, err ? err : "", sql);
        sqlite3_free(err);
        abort();
    }
}

static uint8_t* build_sample_sqlite_db(uint64_t* out_size) {
    sqlite3* mem = NULL;
    int rc = sqlite3_open_v2(":memory:", &mem,
                             SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    assert(rc == SQLITE_OK && mem != NULL);

    exec_ok(mem, "PRAGMA page_size = 8192;");
    exec_ok(mem, "CREATE TABLE products (id INTEGER PRIMARY KEY, cat TEXT, price INTEGER);");
    exec_ok(mem, "CREATE INDEX idx_products_cat ON products(cat, price);");
    exec_ok(mem, "CREATE TABLE orders (id INTEGER PRIMARY KEY, product_id INTEGER, qty INTEGER);");
    exec_ok(mem, "CREATE VIRTUAL TABLE docs_fts USING fts5(title, body);");

    exec_ok(mem, "BEGIN;");
    for (int i = 1; i <= 200; i++) {
        char sql[256];
        const char* cat = (i % 3 == 0) ? "books" : ((i % 3 == 1) ? "tools" : "audio");
        snprintf(sql, sizeof(sql),
                 "INSERT INTO products VALUES (%d, '%s', %d);", i, cat, i * 10);
        exec_ok(mem, sql);
        snprintf(sql, sizeof(sql),
                 "INSERT INTO orders VALUES (%d, %d, %d);", i, i, (i % 5) + 1);
        exec_ok(mem, sql);
    }
    exec_ok(mem, "INSERT INTO docs_fts VALUES ('streaming sqlite', 'zero copy page pool over http range');");
    exec_ok(mem, "INSERT INTO docs_fts VALUES ('opfs cache', 'persistent browser block storage');");
    exec_ok(mem, "COMMIT;");

    sqlite3_int64 sz = 0;
    unsigned char* raw = sqlite3_serialize(mem, "main", &sz, 0);
    assert(raw != NULL && sz > 0);

    uint8_t* copy = (uint8_t*)malloc((size_t)sz);
    assert(copy != NULL);
    memcpy(copy, raw, (size_t)sz);
    sqlite3_free(raw);
    assert(sqlite3_close(mem) == SQLITE_OK);

    *out_size = (uint64_t)sz;
    return copy;
}

static void test_struct_size_exports(void) {
    printf("  test_struct_size_exports...\n");
    assert(streamdb_vfs_client_ctx_size() > 0);
    assert(streamdb_vfs_fs_struct_size() > 0);
}

static void test_vfs_open_access_and_filecontrol_contracts(void) {
    printf("  test_vfs_open_access_and_filecontrol_contracts...\n");
    static const uint8_t payload[] = "0123456789abcdef";
    MockStore store = {
        .name = "db.sqlite",
        .data = payload,
        .size = 16,
        .force_short_rc = -1,
    };
    bind_mock(&store);

    sqlite3_vfs* vfs = sqlite3_vfs_find(STREAMDB_VFS_NAME);
    assert(vfs != NULL);
    assert(vfs->mxPathname == 512);

    /* xFullPathname preserves relative path and strips a single leading slash */
    char full[64];
    assert(vfs->xFullPathname(vfs, "db.sqlite", (int)sizeof(full), full) == SQLITE_OK);
    assert(strcmp(full, "db.sqlite") == 0);
    assert(vfs->xFullPathname(vfs, "/db.sqlite", (int)sizeof(full), full) == SQLITE_OK);
    assert(strcmp(full, "db.sqlite") == 0);

    /* xAccess: existing vs missing vs sidecar vs READWRITE */
    int res = -1;
    assert(vfs->xAccess(vfs, "db.sqlite", SQLITE_ACCESS_EXISTS, &res) == SQLITE_OK);
    assert(res == 1);
    assert(vfs->xAccess(vfs, "db.sqlite", SQLITE_ACCESS_READ, &res) == SQLITE_OK);
    assert(res == 1);
    assert(vfs->xAccess(vfs, "db.sqlite", SQLITE_ACCESS_READWRITE, &res) == SQLITE_OK);
    assert(res == 0);
    assert(vfs->xAccess(vfs, "db.sqlite-wal", SQLITE_ACCESS_EXISTS, &res) == SQLITE_OK);
    assert(res == 0);
    assert(vfs->xAccess(vfs, "db.sqlite-journal", SQLITE_ACCESS_EXISTS, &res) == SQLITE_OK);
    assert(res == 0);
    assert(vfs->xAccess(vfs, "missing.sqlite", SQLITE_ACCESS_EXISTS, &res) == SQLITE_OK);
    assert(res == 0);

    sqlite3_file* f = (sqlite3_file*)calloc(1, (size_t)vfs->szOsFile);
    assert(f != NULL);
    int out_flags = 0;

    /* Reject write, create, wal, journal, temp (NULL name), and missing file; pMethods MUST be NULL */
    const struct {
        const char* name;
        int         flags;
    } bad_opens[] = {
        {"db.sqlite", SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_READWRITE},
        {"db.sqlite", SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_CREATE},
        {"db.sqlite-wal", SQLITE_OPEN_WAL | SQLITE_OPEN_READONLY},
        {"db.sqlite-journal", SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_READONLY},
        {"db.sqlite-wal", SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_READONLY},
        {NULL, SQLITE_OPEN_TEMP_DB | SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE},
        {"missing.sqlite", SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_READONLY},
    };
    for (size_t i = 0; i < sizeof(bad_opens) / sizeof(bad_opens[0]); i++) {
        f->pMethods = (const sqlite3_io_methods*)0x1; /* poison to verify xOpen clears it */
        int rc = vfs->xOpen(vfs, bad_opens[i].name, f, bad_opens[i].flags, &out_flags);
        assert(rc == SQLITE_CANTOPEN);
        assert(f->pMethods == NULL);
    }

    /* Valid read-only open */
    int rc = vfs->xOpen(vfs, "db.sqlite", f, SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_READONLY, &out_flags);
    assert(rc == SQLITE_OK);
    assert(f->pMethods != NULL);
    assert(out_flags == SQLITE_OPEN_READONLY);
    assert(f->pMethods->xDeviceCharacteristics(f) == SQLITE_IOCAP_IMMUTABLE);

    sqlite3_int64 fsz = 0;
    assert(f->pMethods->xFileSize(f, &fsz) == SQLITE_OK);
    assert(fsz == 16);

    sqlite3_int64 mmap_sz = 1234;
    assert(f->pMethods->xFileControl(f, SQLITE_FCNTL_MMAP_SIZE, &mmap_sz) == SQLITE_OK);
    assert(mmap_sz == 0);
    assert(f->pMethods->xFileControl(f, 0x7FFF, NULL) == SQLITE_NOTFOUND);

    assert(f->pMethods->xClose(f) == SQLITE_OK);
    assert(store.open_calls == 1 && store.close_calls == 1);
    free(f);
}

static void test_xread_eof_midread_and_build_rotation(void) {
    printf("  test_xread_eof_midread_and_build_rotation...\n");
    static const uint8_t payload[] = "ABCDEFGHIJKLMNOP";
    MockStore store = {
        .name = "db.sqlite",
        .data = payload,
        .size = 16,
        .force_short_rc = -1,
    };
    bind_mock(&store);

    sqlite3_vfs* vfs = sqlite3_vfs_find(STREAMDB_VFS_NAME);
    assert(vfs != NULL);
    sqlite3_file* f = (sqlite3_file*)calloc(1, (size_t)vfs->szOsFile);
    assert(f != NULL);
    assert(vfs->xOpen(vfs, "db.sqlite", f, SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_READONLY, NULL) == SQLITE_OK);

    /* 1. True EOF short read MUST zero-fill tail and return SQLITE_IOERR_SHORT_READ */
    uint8_t buf[16];
    memset(buf, 0xAA, sizeof(buf));
    int rc = f->pMethods->xRead(f, buf, 16, 10);
    assert(rc == SQLITE_IOERR_SHORT_READ);
    assert(memcmp(buf, "KLMNOP", 6) == 0);
    for (size_t i = 6; i < 16; i++) {
        assert(buf[i] == 0x00);
    }
    assert(streamdb_is_build_rotated() == 0);

    /* 2. Mid-read partial error MUST return SQLITE_IOERR_READ and NEVER zero-fill tail */
    store.force_short_rc = 4;
    memset(buf, 0xCC, sizeof(buf));
    rc = f->pMethods->xRead(f, buf, 10, 0);
    assert(rc == SQLITE_IOERR_READ);
    assert(memcmp(buf, "ABCD", 4) == 0);
    for (size_t i = 4; i < 10; i++) {
        assert(buf[i] == 0xCC);
    }
    assert(streamdb_is_build_rotated() == 0);

    /* 3. Straddling-block Build Rotation (partial positive return + rotated flag) MUST latch sticky */
    store.force_short_rc = 4;
    store.rotate_on_pread = 1;
    memset(buf, 0xDD, sizeof(buf));
    rc = f->pMethods->xRead(f, buf, 10, 0);
    assert(rc == SQLITE_IOERR_READ);
    assert(buf[5] == 0xDD);
    assert(streamdb_is_build_rotated() == 1);

    /* 4. Direct VFS_FS_ERR_BUILD_ROTATED (-2) latches sticky even without is_rotated_fn */
    store.rotate_on_pread = 0;
    store.rotated = 0;
    store.force_short_rc = -1;
    store.force_err = MOCK_ERR_BUILD_ROTATED;
    StreamVfsBackend no_hook = {
        .ctx = &store,
        .stat_fn = mock_stat,
        .open_fn = mock_open,
        .pread_fn = mock_pread,
        .close_fn = mock_close,
        .is_rotated_fn = NULL,
    };
    assert(streamdb_vfs_set_backend(&no_hook) == SQLITE_OK);
    assert(streamdb_is_build_rotated() == 0);
    rc = f->pMethods->xRead(f, buf, 8, 0);
    assert(rc == SQLITE_IOERR_READ);
    assert(streamdb_is_build_rotated() == 1);

    /* Follow-up read must fail fast via sticky build_rotated even if backend recovers */
    store.force_err = 0;
    rc = f->pMethods->xRead(f, buf, 8, 0);
    assert(rc == SQLITE_IOERR_READ);

    assert(f->pMethods->xClose(f) == SQLITE_OK);
    free(f);
}

static void test_real_sqlite_queries_and_fts5_zero_temp_opens(void) {
    printf("  test_real_sqlite_queries_and_fts5_zero_temp_opens...\n");
    uint64_t db_size = 0;
    uint8_t* db_bytes = build_sample_sqlite_db(&db_size);

    MockStore store = {
        .name = "db.sqlite",
        .data = db_bytes,
        .size = db_size,
        .force_short_rc = -1,
    };
    bind_mock(&store);

    sqlite3* db = NULL;
    int rc = sqlite3_open_v2("db.sqlite", &db, SQLITE_OPEN_READONLY, STREAMDB_VFS_NAME);
    assert(rc == SQLITE_OK && db != NULL);

    /* Point SELECT by primary key */
    sqlite3_stmt* stmt = NULL;
    assert(sqlite3_prepare_v2(db, "SELECT cat, price FROM products WHERE id = 42;", -1, &stmt, NULL) == SQLITE_OK);
    assert(sqlite3_step(stmt) == SQLITE_ROW);
    assert(strcmp((const char*)sqlite3_column_text(stmt, 0), "books") == 0);
    assert(sqlite3_column_int(stmt, 1) == 420);
    assert(sqlite3_step(stmt) == SQLITE_DONE);
    sqlite3_finalize(stmt);

    /* Indexed range + JOIN + ORDER BY (must use RAM temp store, 0 extra xOpen calls) */
    const char* join_sql =
        "SELECT p.id, p.price * o.qty AS total "
        "FROM products p JOIN orders o ON o.product_id = p.id "
        "WHERE p.cat = 'books' AND p.price BETWEEN 100 AND 300 "
        "ORDER BY total DESC LIMIT 3;";
    assert(sqlite3_prepare_v2(db, join_sql, -1, &stmt, NULL) == SQLITE_OK);
    int rows = 0;
    int prev_total = 1000000;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        int total = sqlite3_column_int(stmt, 1);
        assert(total <= prev_total);
        prev_total = total;
        rows++;
    }
    assert(rc == SQLITE_DONE);
    assert(rows == 3);
    sqlite3_finalize(stmt);

    /* FTS5 MATCH */
    assert(sqlite3_prepare_v2(db, "SELECT title FROM docs_fts WHERE docs_fts MATCH 'range';", -1, &stmt, NULL) == SQLITE_OK);
    assert(sqlite3_step(stmt) == SQLITE_ROW);
    assert(strcmp((const char*)sqlite3_column_text(stmt, 0), "streaming sqlite") == 0);
    assert(sqlite3_step(stmt) == SQLITE_DONE);
    sqlite3_finalize(stmt);

    /* unixepoch('now') via xCurrentTimeInt64 must match wall-clock time within +/- 5s */
    time_t now_before = time(NULL);
    assert(sqlite3_prepare_v2(db, "SELECT unixepoch('now');", -1, &stmt, NULL) == SQLITE_OK);
    assert(sqlite3_step(stmt) == SQLITE_ROW);
    sqlite3_int64 sql_now = sqlite3_column_int64(stmt, 0);
    assert(sqlite3_step(stmt) == SQLITE_DONE);
    sqlite3_finalize(stmt);
    time_t now_after = time(NULL);
    assert(sql_now >= (sqlite3_int64)now_before - 5 && sql_now <= (sqlite3_int64)now_after + 5);

    /* Only the single main DB file was ever opened (0 temp files) */
    assert(store.open_calls == 1);

    assert(streamdb_close(db) == SQLITE_OK);
    assert(store.close_calls == 1);
    free(db_bytes);
}

static uint32_t test_crc32(const uint8_t* data, size_t len) {
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int k = 0; k < 8; k++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (-(crc & 1)));
        }
    }
    return ~crc;
}

static void put_le16(uint8_t* p, uint16_t v) { memcpy(p, &v, 2); }
static void put_le32(uint8_t* p, uint32_t v) { memcpy(p, &v, 4); }
static void put_le64(uint8_t* p, uint64_t v) { memcpy(p, &v, 8); }

/* Pack a single file into a valid VFSI v1 Archive */
static uint8_t* pack_vfsi_single_file(const char* name, const uint8_t* file_data,
                                      uint64_t file_size, uint64_t* out_archive_size) {
    uint32_t name_len = (uint32_t)strlen(name);
    uint32_t str_off = VFS_FS_HEADER_SIZE + VFS_FS_ENTRY_SIZE; /* 56 */
    uint64_t data_start = ((uint64_t)str_off + (uint64_t)name_len + 7ULL) & ~7ULL;
    uint64_t total_size = data_start + file_size;

    uint8_t* arc = (uint8_t*)calloc(1, (size_t)total_size);
    assert(arc != NULL);

    put_le32(arc + 0, VFS_FS_MAGIC);
    put_le16(arc + 4, (uint16_t)VFS_FS_VERSION);
    put_le16(arc + 6, 0);
    put_le32(arc + 8, 1); /* entry_count */
    put_le32(arc + 12, 0); /* crc placeholder */
    put_le32(arc + 16, str_off);
    put_le32(arc + 20, name_len);
    put_le64(arc + 24, data_start);

    /* Entry 0 */
    uint8_t* ep = arc + VFS_FS_HEADER_SIZE;
    put_le64(ep + 0, data_start);
    put_le64(ep + 8, file_size);
    put_le32(ep + 16, 0); /* name_off */
    put_le32(ep + 20, name_len);

    memcpy(arc + str_off, name, name_len);
    uint32_t crc = test_crc32(arc, (size_t)data_start);
    put_le32(arc + 12, crc);

    memcpy(arc + data_start, file_data, (size_t)file_size);
    *out_archive_size = total_size;
    return arc;
}

static void build_manifest_hdr(uint8_t hdr[32], uint64_t archive_size, uint32_t block_shift) {
    memset(hdr, 0, 32);
    uint32_t block_size = 1u << block_shift;
    uint32_t total_blocks = (uint32_t)((archive_size + block_size - 1) / block_size);
    put_le32(hdr + 0, 0x4D534656u); /* "VFSM" */
    put_le64(hdr + 8, archive_size);
    put_le64(hdr + 16, 0x123456789ABCDEF0ULL);
    put_le32(hdr + 24, total_blocks);
    hdr[28] = (uint8_t)block_shift;
    hdr[29] = 2;  /* neighbor_id_bytes */
    hdr[30] = 20; /* pack_shift (1 MiB) */
    hdr[31] = 16; /* default_pool_mb (16 MiB) */
}

typedef struct FakeWorkerB {
    VfsClientContext* ctx;
    const uint8_t*    archive;
    uint64_t          archive_size;
    uint32_t          rotate_on_block; /* VFS_INVALID_BLOCK => never rotate */
    _Atomic int       stop;
    _Atomic uint32_t  blocks_filled;
} FakeWorkerB;

static void* fake_worker_b_main(void* arg) {
    FakeWorkerB* wb = (FakeWorkerB*)arg;
    VfsClientContext* ctx = wb->ctx;
    SabControlHeader* ctrl = ctx->ctrl;
    uint32_t block_shift = ctrl->block_shift;
    uint32_t block_size = 1u << block_shift;

    while (!atomic_load_explicit(&wb->stop, memory_order_acquire)) {
        int32_t futex_val = atomic_load_explicit(&ctrl->miss_futex, memory_order_acquire);
        uint32_t r = atomic_load_explicit(&ctrl->miss_read_idx, memory_order_relaxed);
        uint32_t w = atomic_load_explicit(&ctrl->miss_write_idx, memory_order_acquire);

        if (r == w) {
            hal_futex_wait(&ctrl->miss_futex, futex_val, 5);
            continue;
        }

        while (r != w) {
            uint32_t slot = r & VFS_MISS_RING_MASK;
            uint32_t b = VFS_INVALID_BLOCK;
            while ((b = atomic_load_explicit(&ctrl->miss_ring[slot], memory_order_acquire)) == VFS_INVALID_BLOCK) {
                if (atomic_load_explicit(&wb->stop, memory_order_acquire)) return NULL;
            }
            atomic_store_explicit(&ctrl->miss_ring[slot], VFS_INVALID_BLOCK, memory_order_relaxed);
            r++;
            atomic_store_explicit(&ctrl->miss_read_idx, r, memory_order_release);

            if (b == wb->rotate_on_block) {
                atomic_store_explicit(&ctrl->build_rotated_flag, 1, memory_order_release);
                atomic_fetch_add_explicit(&ctrl->io_futex, 1, memory_order_release);
                hal_futex_wake(&ctrl->io_futex, INT32_MAX);
                continue;
            }

            if (is_block_ready_or_loading(ctx, b)) continue;

            uint32_t s = vfs_policy_set_index(b, ctrl->num_sets);
            size_t chosen = (size_t)-1;
            for (uint32_t way = 0; way < VFS_SET_WAYS; way++) {
                size_t f = (size_t)s * VFS_SET_WAYS + way;
                if (atomic_load_explicit(&ctx->dir[f].state, memory_order_acquire) == FRAME_EMPTY) {
                    chosen = f;
                    break;
                }
            }
            assert(chosen != (size_t)-1);

            uint64_t src_off = (uint64_t)b << block_shift;
            size_t copy_len = 0;
            if (src_off < wb->archive_size) {
                copy_len = block_size;
                if (src_off + copy_len > wb->archive_size) {
                    copy_len = (size_t)(wb->archive_size - src_off);
                }
                memcpy(ctx->slab + (chosen << block_shift), wb->archive + src_off, copy_len);
            }
            if (copy_len < block_size) {
                memset(ctx->slab + (chosen << block_shift) + copy_len, 0, block_size - copy_len);
            }
            atomic_store_explicit(&ctx->dir[chosen].block_id, b, memory_order_relaxed);
            atomic_store_explicit(&ctx->dir[chosen].state, FRAME_READY, memory_order_release);
            atomic_fetch_add_explicit(&wb->blocks_filled, 1, memory_order_relaxed);
            atomic_fetch_add_explicit(&ctrl->io_futex, 1, memory_order_release);
            hal_futex_wake(&ctrl->io_futex, INT32_MAX);
        }
    }
    return NULL;
}

static uint8_t* build_multiblock_sqlite_db(uint64_t* out_size) {
    sqlite3* mem = NULL;
    assert(sqlite3_open_v2(":memory:", &mem,
                           SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL) == SQLITE_OK);
    exec_ok(mem, "PRAGMA page_size = 8192;");
    exec_ok(mem, "CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
    exec_ok(mem, "BEGIN;");
    /* ~220 KiB DB spanning >= 4 x 64 KiB Blocks so queries trigger real multi-block misses */
    char pad[256];
    memset(pad, 'x', sizeof(pad) - 1);
    pad[sizeof(pad) - 1] = '\0';
    for (int i = 1; i <= 700; i++) {
        char sql[512];
        snprintf(sql, sizeof(sql), "INSERT INTO items VALUES (%d, 'row-%d-%s');", i, i, pad);
        exec_ok(mem, sql);
    }
    exec_ok(mem, "COMMIT;");

    sqlite3_int64 sz = 0;
    unsigned char* raw = sqlite3_serialize(mem, "main", &sz, 0);
    assert(raw != NULL && sz > 196608); /* > 3 x 64 KiB */
    uint8_t* copy = (uint8_t*)malloc((size_t)sz);
    assert(copy != NULL);
    memcpy(copy, raw, (size_t)sz);
    sqlite3_free(raw);
    assert(sqlite3_close(mem) == SQLITE_OK);
    *out_size = (uint64_t)sz;
    return copy;
}

static void test_vfsi_arena_pthread_miss_fill_and_build_rotation(void) {
    printf("  test_vfsi_arena_pthread_miss_fill_and_build_rotation...\n");
    uint64_t db_size = 0;
    uint8_t* db_bytes = build_multiblock_sqlite_db(&db_size);

    uint64_t archive_size = 0;
    uint8_t* archive = pack_vfsi_single_file("db.sqlite", db_bytes, db_size, &archive_size);
    free(db_bytes);

    uint8_t manifest_hdr[32];
    build_manifest_hdr(manifest_hdr, archive_size, 16);

    const size_t arena_bytes = VFS_ARENA_SLAB_OFFSET + (16u * 1024u * 1024u);
    void* arena = calloc(1, arena_bytes);
    assert(arena != NULL);

    /* Part A: Simulated Worker B fills all misses on demand under TSan */
    VfsClientContext ctx;
    assert(vfs_init_arena(&ctx, arena, manifest_hdr) == VFS_OK);

    FakeWorkerB wb = {
        .ctx = &ctx,
        .archive = archive,
        .archive_size = archive_size,
        .rotate_on_block = VFS_INVALID_BLOCK,
        .stop = 0,
        .blocks_filled = 0,
    };
    pthread_t th;
    assert(pthread_create(&th, NULL, fake_worker_b_main, &wb) == 0);

    VfsFs fs;
    memset(&fs, 0, sizeof(fs));
    uint8_t* toc_buf = (uint8_t*)malloc(4096);
    assert(toc_buf != NULL);
    assert(vfs_fs_mount(&fs, &ctx, toc_buf, 4096, VFS_FS_MOUNT_TELEM_HYBRID, NULL) == VFS_FS_OK);

    sqlite3* db = NULL;
    assert(streamdb_open(&fs, "missing.sqlite", &db) != SQLITE_OK && db == NULL);
    assert(streamdb_open(&fs, "db.sqlite", &db) == SQLITE_OK && db != NULL);
    assert(streamdb_is_build_rotated() == 0);

    sqlite3_stmt* stmt = NULL;
    assert(sqlite3_prepare_v2(db, "SELECT COUNT(*), SUM(id) FROM items;", -1, &stmt, NULL) == SQLITE_OK);
    assert(sqlite3_step(stmt) == SQLITE_ROW);
    assert(sqlite3_column_int(stmt, 0) == 700);
    assert(sqlite3_column_int(stmt, 1) == (700 * 701) / 2);
    assert(sqlite3_step(stmt) == SQLITE_DONE);
    sqlite3_finalize(stmt);

    assert(atomic_load_explicit(&wb.blocks_filled, memory_order_relaxed) >= 3);
    assert(atomic_load_explicit(&ctx.ctrl->l1_misses, memory_order_relaxed) >= 3);

    assert(streamdb_close(db) == SQLITE_OK);
    assert(vfs_fs_unmount(&fs) == VFS_FS_OK);

    atomic_store_explicit(&wb.stop, 1, memory_order_release);
    atomic_fetch_add_explicit(&ctx.ctrl->miss_futex, 1, memory_order_release);
    hal_futex_wake(&ctx.ctrl->miss_futex, 1);
    assert(pthread_join(th, NULL) == 0);

    /* Part B: Mid-query Build Rotation on Block 2 (including straddling-block pages) */
    memset(arena, 0, arena_bytes);
    assert(vfs_init_arena(&ctx, arena, manifest_hdr) == VFS_OK);

    wb.rotate_on_block = 2;
    atomic_store_explicit(&wb.stop, 0, memory_order_relaxed);
    atomic_store_explicit(&wb.blocks_filled, 0, memory_order_relaxed);
    assert(pthread_create(&th, NULL, fake_worker_b_main, &wb) == 0);

    memset(&fs, 0, sizeof(fs));
    assert(vfs_fs_mount(&fs, &ctx, toc_buf, 4096, VFS_FS_MOUNT_TELEM_HYBRID, NULL) == VFS_FS_OK);

    db = NULL;
    assert(streamdb_open(&fs, "db.sqlite", &db) == SQLITE_OK && db != NULL);
    assert(streamdb_is_build_rotated() == 0);

    int rc = sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM items WHERE body LIKE '%row-650%';", -1, &stmt, NULL);
    if (rc == SQLITE_OK) {
        rc = sqlite3_step(stmt);
        sqlite3_finalize(stmt);
    }
    assert((rc & 0xFF) == SQLITE_IOERR);
    assert(streamdb_is_build_rotated() == 1);

    assert(streamdb_close(db) == SQLITE_OK);
    assert(vfs_fs_unmount(&fs) == VFS_FS_OK);

    atomic_store_explicit(&wb.stop, 1, memory_order_release);
    atomic_fetch_add_explicit(&ctx.ctrl->miss_futex, 1, memory_order_release);
    hal_futex_wake(&ctx.ctrl->miss_futex, 1);
    assert(pthread_join(th, NULL) == 0);

    free(toc_buf);
    free(arena);
    free(archive);
}

static uint32_t read_le32(const uint8_t* p) {
    uint32_t v;
    memcpy(&v, p, 4);
    return v;
}

static int64_t read_le64_i(const uint8_t* p) {
    int64_t v;
    memcpy(&v, p, 8);
    return v;
}

static double read_le64_f(const uint8_t* p) {
    double v;
    memcpy(&v, p, 8);
    return v;
}

static void put_le64_f(uint8_t* p, double v) { memcpy(p, &v, 8); }

static int g_oom_fail_after = -1;
static int g_oom_alloc_count = 0;

static void* failing_realloc(void* ptr, size_t size) {
    if (g_oom_fail_after >= 0 && g_oom_alloc_count >= g_oom_fail_after) {
        return NULL;
    }
    g_oom_alloc_count++;
    return realloc(ptr, size);
}

static void test_query_bin_roundtrip_and_errors(void) {
    printf("  test_query_bin_roundtrip_and_errors...\n");
    sqlite3* mem = NULL;
    assert(sqlite3_open_v2(":memory:", &mem,
                           SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL) == SQLITE_OK);
    exec_ok(mem, "CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, f REAL, s TEXT, b BLOB);");
    exec_ok(mem, "INSERT INTO t VALUES (1, NULL, 1.5, 'ok', X'000102');");

    sqlite3_int64 db_sz = 0;
    unsigned char* raw = sqlite3_serialize(mem, "main", &db_sz, 0);
    assert(raw != NULL && db_sz > 0);
    uint8_t* db_bytes = (uint8_t*)malloc((size_t)db_sz);
    assert(db_bytes != NULL);
    memcpy(db_bytes, raw, (size_t)db_sz);
    sqlite3_free(raw);
    assert(sqlite3_close(mem) == SQLITE_OK);

    MockStore store = {
        .name = "db.sqlite",
        .data = db_bytes,
        .size = (uint64_t)db_sz,
        .force_short_rc = -1,
    };
    bind_mock(&store);

    sqlite3* db = NULL;
    assert(sqlite3_open_v2("db.sqlite", &db, SQLITE_OPEN_READONLY, STREAMDB_VFS_NAME) == SQLITE_OK);

    /* 1. Positional '?' bind + echo of NULL, unsafe INT64 (> 2^53), FLOAT64, UTF-8 TEXT, 256-byte BLOB */
    uint8_t all_bytes[256];
    for (int i = 0; i < 256; i++) all_bytes[i] = (uint8_t)i;
    const char* utf8 = "caf\xC3\xA9 \xF0\x9F\x9A\x80";
    size_t utf8_len = strlen(utf8);
    int64_t big_i64 = 9007199254740993LL; /* 2^53 + 1 */
    double fval = -123.456789;

    /* Encode 5 params: u32 count=5, NULL, INT64, FLOAT64, TEXT, BLOB */
    uint8_t params[512];
    size_t po = 0;
    put_le32(params + po, 5); po += 4;
    params[po++] = STREAMDB_TAG_NULL;
    params[po++] = STREAMDB_TAG_INT64;
    put_le64(params + po, (uint64_t)big_i64); po += 8;
    params[po++] = STREAMDB_TAG_FLOAT64;
    put_le64_f(params + po, fval); po += 8;
    params[po++] = STREAMDB_TAG_TEXT;
    put_le32(params + po, (uint32_t)utf8_len); po += 4;
    memcpy(params + po, utf8, utf8_len); po += utf8_len;
    params[po++] = STREAMDB_TAG_BLOB;
    put_le32(params + po, 256u); po += 4;
    memcpy(params + po, all_bytes, 256); po += 256;

    uint8_t* out = NULL;
    size_t out_len = 0;
    int rc = streamdb_query_bin(
        db,
        "SELECT ? AS c_null, ? AS c_int, ? AS c_real, ? AS c_text, ? AS c_blob, X'' AS c_empty_blob; -- trailing comment\n",
        params, po, 0, &out, &out_len);
    assert(rc == SQLITE_OK && out != NULL && out_len > 8);

    size_t off = 0;
    uint32_t cols = read_le32(out + off); off += 4;
    uint32_t rows = read_le32(out + off); off += 4;
    assert(cols == 6 && rows == 1);

    const char* expected_cols[6] = {"c_null", "c_int", "c_real", "c_text", "c_blob", "c_empty_blob"};
    for (uint32_t c = 0; c < cols; c++) {
        uint32_t nlen = read_le32(out + off); off += 4;
        assert(nlen == strlen(expected_cols[c]));
        assert(memcmp(out + off, expected_cols[c], nlen) == 0);
        off += nlen;
    }

    assert(out[off++] == STREAMDB_TAG_NULL);
    assert(out[off++] == STREAMDB_TAG_INT64);
    assert(read_le64_i(out + off) == big_i64); off += 8;
    assert(out[off++] == STREAMDB_TAG_FLOAT64);
    assert(read_le64_f(out + off) == fval); off += 8;
    assert(out[off++] == STREAMDB_TAG_TEXT);
    assert(read_le32(out + off) == utf8_len); off += 4;
    assert(memcmp(out + off, utf8, utf8_len) == 0); off += utf8_len;
    assert(out[off++] == STREAMDB_TAG_BLOB);
    assert(read_le32(out + off) == 256u); off += 4;
    assert(memcmp(out + off, all_bytes, 256) == 0); off += 256;
    assert(out[off++] == STREAMDB_TAG_BLOB);
    assert(read_le32(out + off) == 0u); off += 4;
    assert(off == out_len);
    streamdb_free(out);
    out = NULL;

    /* 2. Zero-row result keeps column metadata */
    rc = streamdb_query_bin(db, "SELECT id, s FROM t WHERE id = -1;", NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_OK && out != NULL);
    assert(read_le32(out + 0) == 2);
    assert(read_le32(out + 4) == 0);
    streamdb_free(out);
    out = NULL;

    /* 3. Empty SQL, multi-statement (including ';;'), & trailing syntax error */
    rc = streamdb_query_bin(db, "", NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_MISUSE && out == NULL && out_len == 0);

    rc = streamdb_query_bin(db, "   -- only a comment\n", NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_MISUSE && out == NULL && out_len == 0);

    rc = streamdb_query_bin(db, "SELECT 1; SELECT 2;", NULL, 0, 0, &out, &out_len);
    assert(rc != SQLITE_OK && out == NULL && out_len == 0);
    assert(streamdb_last_errcode(db) != SQLITE_OK);
    assert(strlen(streamdb_last_error(db)) > 0);

    rc = streamdb_query_bin(db, "SELECT 1;; SELECT 2;", NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_MISUSE && out == NULL && out_len == 0);

    rc = streamdb_query_bin(db, "SELECT 1; SYNTAX BROKEN", NULL, 0, 0, &out, &out_len);
    assert(rc != SQLITE_OK && out == NULL && out_len == 0);

    /* 4. Malformed params_buf rejection */
    uint8_t bad_params[5] = {1, 0, 0, 0, 99}; /* count=1, invalid tag 99 */
    rc = streamdb_query_bin(db, "SELECT ?;", bad_params, sizeof(bad_params), 0, &out, &out_len);
    assert(rc != SQLITE_OK && out == NULL);

    /* 5. max_result_bytes -> SQLITE_TOOBIG */
    rc = streamdb_query_bin(db, "SELECT 'abcdefghijklmnopqrstuvwxyz';", NULL, 0, 12, &out, &out_len);
    assert(rc == SQLITE_TOOBIG && out == NULL && out_len == 0);
    assert(streamdb_last_errcode(db) == SQLITE_TOOBIG);

    /* 6. Simulated OOM mid-serialization -> SQLITE_NOMEM with zero leaks */
    streamdb_set_realloc_hook(failing_realloc);
    g_oom_alloc_count = 0;
    g_oom_fail_after = 0; /* immediate OOM */
    rc = streamdb_query_bin(db, "SELECT id, s FROM t;", NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_NOMEM && out == NULL && out_len == 0);
    assert(streamdb_last_errcode(db) == SQLITE_NOMEM);

    g_oom_alloc_count = 0;
    g_oom_fail_after = 1; /* OOM on subsequent realloc growth */
    rc = streamdb_query_bin(db,
        "SELECT printf('%0300d', 1), printf('%0300d', 2) FROM t;",
        NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_NOMEM && out == NULL && out_len == 0);
    streamdb_set_realloc_hook(NULL);

    /* 7. DB remains healthy after all error/OOM paths */
    rc = streamdb_query_bin(db, "SELECT id FROM t;", NULL, 0, 0, &out, &out_len);
    assert(rc == SQLITE_OK && out != NULL);
    assert(read_le32(out + 0) == 1 && read_le32(out + 4) == 1);
    streamdb_free(out);
    out = NULL;

    /* 8. Mid-query Build Rotation inside streamdb_query_bin frees partial buffer cleanly */
    sqlite3* db2 = NULL;
    assert(sqlite3_open_v2("db.sqlite", &db2, SQLITE_OPEN_READONLY, STREAMDB_VFS_NAME) == SQLITE_OK);
    store.force_err = MOCK_ERR_BUILD_ROTATED;
    rc = streamdb_query_bin(db2, "SELECT id, s FROM t;", NULL, 0, 0, &out, &out_len);
    assert((rc & 0xFF) == SQLITE_IOERR && out == NULL && out_len == 0);
    assert(streamdb_is_build_rotated() == 1);
    assert(streamdb_close(db2) == SQLITE_OK);

    assert(streamdb_close(db) == SQLITE_OK);
    free(db_bytes);
}

int main(void) {
    assert(sqlite3_initialize() == SQLITE_OK);
    test_struct_size_exports();
    test_vfs_open_access_and_filecontrol_contracts();
    test_xread_eof_midread_and_build_rotation();
    test_real_sqlite_queries_and_fts5_zero_temp_opens();
    test_vfsi_arena_pthread_miss_fill_and_build_rotation();
    test_query_bin_roundtrip_and_errors();
    assert(sqlite3_shutdown() == SQLITE_OK);
    printf("ALL stream_vfs tests PASSED.\n");
    return 0;
}

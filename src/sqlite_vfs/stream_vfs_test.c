#define _POSIX_C_SOURCE 200809L

#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sqlite3.h"
#include "stream_vfs.h"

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

    /* 4. Direct VFS_FS_ERR_BUILD_ROTATED (-2) latches sticky */
    store.rotate_on_pread = 0;
    store.rotated = 0;
    store.force_short_rc = -1;
    store.force_err = MOCK_ERR_BUILD_ROTATED;
    bind_mock(&store);
    assert(streamdb_is_build_rotated() == 0);
    rc = f->pMethods->xRead(f, buf, 8, 0);
    assert(rc == SQLITE_IOERR_READ);
    assert(streamdb_is_build_rotated() == 1);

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

    /* Only the single main DB file was ever opened (0 temp files) */
    assert(store.open_calls == 1);

    assert(streamdb_close(db) == SQLITE_OK);
    assert(store.close_calls == 1);
    free(db_bytes);
}

int main(void) {
    assert(sqlite3_initialize() == SQLITE_OK);
    test_struct_size_exports();
    test_vfs_open_access_and_filecontrol_contracts();
    test_xread_eof_midread_and_build_rotation();
    test_real_sqlite_queries_and_fts5_zero_temp_opens();
    assert(sqlite3_shutdown() == SQLITE_OK);
    printf("ALL stream_vfs tests PASSED.\n");
    return 0;
}

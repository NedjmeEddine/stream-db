#ifndef STREAM_VFS_H
#define STREAM_VFS_H

#include <stddef.h>
#include <stdint.h>
#include "sqlite3.h"

struct VfsFs;

#define STREAMDB_VFS_NAME "stream_vfs"

/* STREAMDB_RES_V1 / parameter wire tags */
#define STREAMDB_TAG_NULL    0u
#define STREAMDB_TAG_INT64   1u
#define STREAMDB_TAG_FLOAT64 2u
#define STREAMDB_TAG_TEXT    3u
#define STREAMDB_TAG_BLOB    4u

typedef struct StreamVfsBackend {
    void*   ctx;
    int32_t (*stat_fn)(void* ctx, const char* path, uint64_t* size_out);
    int32_t (*open_fn)(void* ctx, const char* path, uint32_t* fd_out);
    int64_t (*pread_fn)(void* ctx, uint32_t fd, uint64_t offset, uint8_t* dst, size_t len);
    int32_t (*close_fn)(void* ctx, uint32_t fd);
    int     (*is_rotated_fn)(void* ctx);
} StreamVfsBackend;

size_t streamdb_vfs_client_ctx_size(void);
size_t streamdb_vfs_fs_struct_size(void);

int streamdb_vfs_attach_fs(struct VfsFs* fs);
int streamdb_vfs_set_backend(const StreamVfsBackend* backend);
int streamdb_open(struct VfsFs* fs, const char* db_path, sqlite3** out_db);
int streamdb_close(sqlite3* db);
int streamdb_is_build_rotated(void);

int         streamdb_query_bin(sqlite3* db,
                               const char* sql,
                               const uint8_t* params_buf,
                               size_t params_len,
                               size_t max_result_bytes,
                               uint8_t** out_buf,
                               size_t* out_len);
void        streamdb_free(void* ptr);
const char* streamdb_last_error(sqlite3* db);
int         streamdb_last_errcode(sqlite3* db);
void        streamdb_set_realloc_hook(void* (*fn)(void*, size_t));

#endif /* STREAM_VFS_H */

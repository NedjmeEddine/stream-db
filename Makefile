CC ?= gcc
EMCC ?= $(shell which emcc 2>/dev/null || echo $(HOME)/.local/share/emsdk/upstream/emscripten/emcc)
# Locked by Step 6.2 page-size bake-off (4096 vs 8192 vs 65536 @ 64 KiB blocks)
PAGE_SIZE ?= 8192

BUILD_DIR = build
VFS_DIR = externals/vfs-streamer/client/vfs
SQLITE_DIR = externals/sqlite
SQLITE_FLAGS = -DSQLITE_THREADSAFE=0 -DSQLITE_OS_OTHER=1 -DSQLITE_TEMP_STORE=3 \
               -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION=1

COMMON_CFLAGS = -std=c11 -O2 -g -pthread -fno-omit-frame-pointer -Wall -Wextra -Werror \
                -I$(VFS_DIR) -I$(SQLITE_DIR) -Isrc/sqlite_vfs
VFS_SRCS = $(VFS_DIR)/vfs_client.c $(VFS_DIR)/vfs_hal.c $(VFS_DIR)/vfs_policy.c $(VFS_DIR)/vfs_fs.c
VFS_HDRS = $(VFS_DIR)/vfs_client.h $(VFS_DIR)/vfs_hal.h $(VFS_DIR)/vfs_policy.h $(VFS_DIR)/vfs_fs.h
WASM_EXPORTS = ["_vfs_init_arena","_vfs_fs_mount","_vfs_fs_unmount","_vfs_fs_stat","_streamdb_vfs_client_ctx_size","_streamdb_vfs_fs_struct_size","_streamdb_open","_streamdb_close","_streamdb_is_build_rotated","_streamdb_query_bin","_streamdb_free","_streamdb_last_error","_streamdb_last_errcode","_aligned_alloc","_malloc","_free"]

all: server

fetch-sqlite:
	./scripts/fetch_sqlite.sh

$(BUILD_DIR)/sqlite3-asan.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p $(BUILD_DIR)
	$(CC) -O1 -g -pthread -fno-omit-frame-pointer -fsanitize=address,undefined $(SQLITE_FLAGS) -c $(SQLITE_DIR)/sqlite3.c -o $@

$(BUILD_DIR)/sqlite3-tsan.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p $(BUILD_DIR)
	$(CC) -O1 -g -pthread -fno-omit-frame-pointer -fsanitize=thread $(SQLITE_FLAGS) -c $(SQLITE_DIR)/sqlite3.c -o $@

$(BUILD_DIR)/stream_vfs_test_asan: src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c src/sqlite_vfs/stream_vfs.h $(VFS_SRCS) $(VFS_HDRS) $(BUILD_DIR)/sqlite3-asan.o
	$(CC) $(COMMON_CFLAGS) -fsanitize=address,undefined \
	  src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c $(VFS_SRCS) $(BUILD_DIR)/sqlite3-asan.o \
	  -o $@ -lm

$(BUILD_DIR)/stream_vfs_test_tsan: src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c src/sqlite_vfs/stream_vfs.h $(VFS_SRCS) $(VFS_HDRS) $(BUILD_DIR)/sqlite3-tsan.o
	$(CC) $(COMMON_CFLAGS) -fsanitize=thread \
	  src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c $(VFS_SRCS) $(BUILD_DIR)/sqlite3-tsan.o \
	  -o $@ -lm

test: $(BUILD_DIR)/stream_vfs_test_asan $(BUILD_DIR)/stream_vfs_test_tsan
	./$(BUILD_DIR)/stream_vfs_test_asan
	./$(BUILD_DIR)/stream_vfs_test_tsan

$(BUILD_DIR)/sqlite3-wasm.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p $(BUILD_DIR)
	$(EMCC) -O2 -pthread $(SQLITE_FLAGS) -c $(SQLITE_DIR)/sqlite3.c -o $@

web/streamdb.js: src/sqlite_vfs/stream_vfs.c src/sqlite_vfs/stream_vfs.h $(VFS_SRCS) $(VFS_HDRS) $(BUILD_DIR)/sqlite3-wasm.o
	$(EMCC) -std=c11 -O2 -pthread -Wall -Wextra -Werror -Wno-pthreads-mem-growth \
	  -I$(VFS_DIR) -I$(SQLITE_DIR) -Isrc/sqlite_vfs \
	  -sIMPORTED_MEMORY=1 -sINITIAL_MEMORY=67108864 -sMAXIMUM_MEMORY=4294967296 -sALLOW_MEMORY_GROWTH=1 \
	  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createStreamDbModule \
	  -sEXPORTED_FUNCTIONS='$(WASM_EXPORTS)' \
	  src/sqlite_vfs/stream_vfs.c $(VFS_SRCS) $(BUILD_DIR)/sqlite3-wasm.o \
	  -o web/streamdb.js

wasm: web/streamdb.js

server:
	mkdir -p bin
	cd externals/vfs-streamer && go build -buildvcs=false -o ../../bin/markov-pack ./cmd/markov-pack
	go build -buildvcs=false -o bin/streamdb-server ./cmd/streamdb-server

sample-db: server
	rm -rf data/db/demo data/db/secondary
	mkdir -p data/raw/demo data/raw/secondary data/db/demo data/db/secondary
	python3 scripts/gen_sample_db.py --profile demo --page-size $(PAGE_SIZE) --out data/raw/demo/db.sqlite
	python3 scripts/gen_sample_db.py --profile secondary --page-size $(PAGE_SIZE) --out data/raw/secondary/db.sqlite
	./bin/markov-pack -in-dir data/raw/demo -out-dir data/db/demo -block-shift 16
	./bin/markov-pack -in-dir data/raw/secondary -out-dir data/db/secondary -block-shift 16
	printf '%s\n' '{"databases":[{"id":"demo","name":"Demo (~15 MB)","dbPath":"db.sqlite","manifestUrl":"/db/demo/manifest.bin"},{"id":"secondary","name":"Secondary (Small)","dbPath":"db.sqlite","manifestUrl":"/db/secondary/manifest.bin"}]}' > data/catalog.json

clean:
	rm -rf $(BUILD_DIR) bin web/streamdb.js web/streamdb.wasm web/streamdb.worker.js

.PHONY: all fetch-sqlite test wasm server sample-db clean

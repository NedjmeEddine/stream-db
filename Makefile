CC ?= gcc
EMCC ?= emcc

BUILD_DIR = build
VFS_DIR = externals/vfs-streamer/client/vfs
SQLITE_DIR = externals/sqlite
SQLITE_FLAGS = -DSQLITE_THREADSAFE=0 -DSQLITE_OS_OTHER=1 -DSQLITE_TEMP_STORE=3 \
               -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_ENABLE_FTS5 -DSQLITE_OMIT_LOAD_EXTENSION=1

COMMON_CFLAGS = -std=c11 -O2 -g -pthread -fno-omit-frame-pointer -Wall -Wextra -Werror \
                -I$(VFS_DIR) -I$(SQLITE_DIR) -Isrc/sqlite_vfs
VFS_SRCS = $(VFS_DIR)/vfs_client.c $(VFS_DIR)/vfs_hal.c $(VFS_DIR)/vfs_policy.c $(VFS_DIR)/vfs_fs.c

all: server

fetch-sqlite:
	./scripts/fetch_sqlite.sh

$(BUILD_DIR)/sqlite3-asan.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p $(BUILD_DIR)
	$(CC) -O1 -g -pthread -fno-omit-frame-pointer -fsanitize=address,undefined $(SQLITE_FLAGS) -c $(SQLITE_DIR)/sqlite3.c -o $@

$(BUILD_DIR)/sqlite3-tsan.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p $(BUILD_DIR)
	$(CC) -O1 -g -pthread -fno-omit-frame-pointer -fsanitize=thread $(SQLITE_FLAGS) -c $(SQLITE_DIR)/sqlite3.c -o $@

$(BUILD_DIR)/stream_vfs_test_asan: src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c src/sqlite_vfs/stream_vfs.h $(VFS_SRCS) $(BUILD_DIR)/sqlite3-asan.o
	$(CC) $(COMMON_CFLAGS) -fsanitize=address,undefined \
	  src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c $(VFS_SRCS) $(BUILD_DIR)/sqlite3-asan.o \
	  -o $@ -lm

$(BUILD_DIR)/stream_vfs_test_tsan: src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c src/sqlite_vfs/stream_vfs.h $(VFS_SRCS) $(BUILD_DIR)/sqlite3-tsan.o
	$(CC) $(COMMON_CFLAGS) -fsanitize=thread \
	  src/sqlite_vfs/stream_vfs_test.c src/sqlite_vfs/stream_vfs.c $(VFS_SRCS) $(BUILD_DIR)/sqlite3-tsan.o \
	  -o $@ -lm

test: $(BUILD_DIR)/stream_vfs_test_asan $(BUILD_DIR)/stream_vfs_test_tsan
	./$(BUILD_DIR)/stream_vfs_test_asan
	./$(BUILD_DIR)/stream_vfs_test_tsan

server:
	mkdir -p bin
	cd externals/vfs-streamer && go build -o ../../bin/markov-pack ./cmd/markov-pack
	go build -o bin/streamdb-server ./cmd/streamdb-server

clean:
	rm -rf $(BUILD_DIR) bin

.PHONY: all fetch-sqlite test server clean

CC ?= gcc
EMCC ?= emcc

BUILD_DIR = build
VFS_DIR = externals/vfs-streamer/client/vfs

all: server

fetch-sqlite:
	./scripts/fetch_sqlite.sh

server:
	mkdir -p bin
	cd externals/vfs-streamer && go build -o ../../bin/markov-pack ./cmd/markov-pack
	@echo "Add cmd/streamdb-server build here when ready."

clean:
	rm -rf $(BUILD_DIR) bin

.PHONY: all fetch-sqlite server clean

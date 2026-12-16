package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestStaticWebCOOPCOEPMimeSymlinksAndCatalog(t *testing.T) {
	tmpDir := t.TempDir()
	webDir := filepath.Join(tmpDir, "web")
	sharedDir := filepath.Join(tmpDir, "externals")
	dataDir := filepath.Join(tmpDir, "data")

	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(sharedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<!doctype html><html></html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "app.mjs"), []byte("export const ok = true;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "streamdb.wasm"), []byte("\x00asm\x01\x00\x00\x00"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Symlink mimicking web/worker_b_core.mjs -> ../externals/vfs-streamer/client/web/worker_b_core.mjs
	targetFile := filepath.Join(sharedDir, "linked.mjs")
	if err := os.WriteFile(targetFile, []byte("export const linked = 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", "externals", "linked.mjs"), filepath.Join(webDir, "linked.mjs")); err != nil {
		t.Fatal(err)
	}

	catalogJSON := `{"databases":[{"id":"demo","name":"Demo DB","manifestUrl":"/db/demo/manifest.bin"}]}`
	if err := os.WriteFile(filepath.Join(dataDir, "catalog.json"), []byte(catalogJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newServer(Config{
		DataDir: dataDir,
		WebDir:  webDir,
	})
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	client := ts.Client()

	cases := []struct {
		name     string
		path     string
		wantMIME string
		wantBody string
	}{
		{
			name:     "html",
			path:     "/index.html",
			wantMIME: "text/html; charset=utf-8",
			wantBody: "<!doctype html><html></html>",
		},
		{
			name:     "mjs",
			path:     "/app.mjs",
			wantMIME: "text/javascript; charset=utf-8",
			wantBody: "export const ok = true;\n",
		},
		{
			name:     "wasm",
			path:     "/streamdb.wasm",
			wantMIME: "application/wasm",
			wantBody: "\x00asm\x01\x00\x00\x00",
		},
		{
			name:     "symlinked_mjs",
			path:     "/linked.mjs",
			wantMIME: "text/javascript; charset=utf-8",
			wantBody: "export const linked = 1;\n",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := client.Get(ts.URL + tc.path)
			if err != nil {
				t.Fatalf("GET %s failed: %v", tc.path, err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()

			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200", resp.StatusCode)
			}
			if got := resp.Header.Get("Cross-Origin-Opener-Policy"); got != "same-origin" {
				t.Errorf("COOP = %q, want same-origin", got)
			}
			if got := resp.Header.Get("Cross-Origin-Embedder-Policy"); got != "require-corp" {
				t.Errorf("COEP = %q, want require-corp", got)
			}
			if got := resp.Header.Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
				t.Errorf("CORP = %q, want cross-origin", got)
			}
			if got := resp.Header.Get("Content-Type"); got != tc.wantMIME {
				t.Errorf("Content-Type = %q, want %q", got, tc.wantMIME)
			}
			if string(body) != tc.wantBody {
				t.Errorf("body = %q, want %q", string(body), tc.wantBody)
			}
		})
	}

	// Catalog JSON
	respCat, err := client.Get(ts.URL + "/catalog.json")
	if err != nil {
		t.Fatalf("GET /catalog.json failed: %v", err)
	}
	catBody, _ := io.ReadAll(respCat.Body)
	respCat.Body.Close()
	if respCat.StatusCode != http.StatusOK {
		t.Fatalf("/catalog.json status = %d, want 200", respCat.StatusCode)
	}
	if got := respCat.Header.Get("Content-Type"); got != "application/json; charset=utf-8" {
		t.Errorf("/catalog.json Content-Type = %q, want application/json; charset=utf-8", got)
	}
	if string(catBody) != catalogJSON {
		t.Errorf("/catalog.json body = %q, want %q", string(catBody), catalogJSON)
	}

	// Path traversal returns 400 directly (not 200 or 301 redirect)
	clientNoRedirect := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	for _, badPath := range []string{"/../secret", "/%2e%2e/secret", "/db/../externals/linked.mjs"} {
		respBad, err := clientNoRedirect.Get(ts.URL + badPath)
		if err != nil {
			t.Fatalf("GET %s failed: %v", badPath, err)
		}
		respBad.Body.Close()
		if respBad.StatusCode != http.StatusBadRequest {
			t.Errorf("GET %s status = %d, want 400", badPath, respBad.StatusCode)
		}
	}

	// OPTIONS preflight returns 204 with CORS headers
	reqOpt, _ := http.NewRequest(http.MethodOptions, ts.URL+"/catalog.json", nil)
	respOpt, err := client.Do(reqOpt)
	if err != nil {
		t.Fatalf("OPTIONS failed: %v", err)
	}
	respOpt.Body.Close()
	if respOpt.StatusCode != http.StatusNoContent {
		t.Errorf("OPTIONS status = %d, want 204", respOpt.StatusCode)
	}
	if got := respOpt.Header.Get("Access-Control-Allow-Origin"); got != "*" {
		t.Errorf("Access-Control-Allow-Origin = %q, want *", got)
	}
}

type testBuildFixture struct {
	dbDir        string
	etagHex      string
	manifestETag string
	manifest     []byte
	packFiles    []string
	packData     [][]byte
}

func writeTestDBBuild(t *testing.T, dbDir string, totalBlocks uint32, packShift uint8, idBytes uint8, etag uint64, xorVal uint32) testBuildFixture {
	t.Helper()
	if err := os.MkdirAll(dbDir, 0o755); err != nil {
		t.Fatal(err)
	}

	const blockShift = 16 // 64 KiB
	const blockSize = 1 << blockShift
	const topK = 2
	archiveSize := uint64(totalBlocks) * uint64(blockSize)

	manifestSize := 32 + int(totalBlocks)*topK*int(idBytes)
	manifestBytes := make([]byte, manifestSize)
	binary.LittleEndian.PutUint32(manifestBytes[0:4], 0x4D534656) // "VFSM"
	binary.LittleEndian.PutUint16(manifestBytes[4:6], 1)
	binary.LittleEndian.PutUint16(manifestBytes[6:8], topK)
	binary.LittleEndian.PutUint64(manifestBytes[8:16], archiveSize)
	binary.LittleEndian.PutUint64(manifestBytes[16:24], etag)
	binary.LittleEndian.PutUint32(manifestBytes[24:28], totalBlocks)
	manifestBytes[28] = blockShift
	manifestBytes[29] = idBytes
	manifestBytes[30] = packShift
	manifestBytes[31] = 64

	// Fill neighbor table with empty sentinels (0xFFFF / 0xFFFFFFFF)
	for i := 32; i < len(manifestBytes); i++ {
		manifestBytes[i] = 0xFF
	}
	if err := os.WriteFile(filepath.Join(dbDir, "manifest.bin"), manifestBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	h := fnv.New64a()
	_, _ = h.Write(manifestBytes)
	manifestETag := fmt.Sprintf("\"%016x\"", h.Sum64())

	blocksPerPack := uint32(totalBlocks)
	if packShift > 0 {
		blocksPerPack = 1 << packShift
	}
	packCount := (totalBlocks + blocksPerPack - 1) / blocksPerPack
	var packFiles []string
	var packData [][]byte

	for p := uint32(0); p < packCount; p++ {
		startBlock := p * blocksPerPack
		count := blocksPerPack
		if startBlock+count > totalBlocks {
			count = totalBlocks - startBlock
		}
		buf := make([]byte, int(count)*blockSize)
		for off := 0; off < len(buf); off += 4 {
			globalOff := uint32(int(startBlock)*blockSize + off)
			binary.LittleEndian.PutUint32(buf[off:off+4], globalOff^xorVal)
		}
		name := fmt.Sprintf("pak_%016x_%04d.bin", etag, p)
		if err := os.WriteFile(filepath.Join(dbDir, name), buf, 0o644); err != nil {
			t.Fatal(err)
		}
		packFiles = append(packFiles, name)
		packData = append(packData, buf)
	}

	return testBuildFixture{
		dbDir:        dbDir,
		etagHex:      fmt.Sprintf("%016x", etag),
		manifestETag: manifestETag,
		manifest:     manifestBytes,
		packFiles:    packFiles,
		packData:     packData,
	}
}

func TestMultiDBManifestAndRangePacks(t *testing.T) {
	tmpDir := t.TempDir()
	dataDir := filepath.Join(tmpDir, "data")

	// alpha: 4 blocks (256 KiB), packShift=1 -> 2 packs; beta: 2 blocks (128 KiB), packShift=0 -> 1 pack
	alpha := writeTestDBBuild(t, filepath.Join(dataDir, "db", "alpha"), 4, 1, 2, 0x0102030405060708, 0x11111111)
	beta := writeTestDBBuild(t, filepath.Join(dataDir, "db", "beta"), 2, 0, 2, 0xaabbccddeeff0011, 0x22222222)

	srv := newServer(Config{DataDir: dataDir})
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	client := ts.Client()

	// 1. Multi-DB manifests & headers
	for _, tc := range []struct {
		id  string
		fix testBuildFixture
	}{
		{"alpha", alpha},
		{"beta", beta},
	} {
		resp, err := client.Get(ts.URL + "/db/" + tc.id + "/manifest.bin")
		if err != nil {
			t.Fatalf("GET %s manifest failed: %v", tc.id, err)
		}
		got, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s manifest status = %d, want 200", tc.id, resp.StatusCode)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
			t.Errorf("%s Cache-Control = %q, want no-cache", tc.id, cc)
		}
		if et := resp.Header.Get("ETag"); et != tc.fix.manifestETag {
			t.Errorf("%s ETag = %q, want %q", tc.id, et, tc.fix.manifestETag)
		}
		if lm := resp.Header.Get("Last-Modified"); lm != "" {
			t.Errorf("%s unexpected Last-Modified = %q", tc.id, lm)
		}
		if !bytes.Equal(got, tc.fix.manifest) {
			t.Errorf("%s manifest body mismatch (len %d vs %d)", tc.id, len(got), len(tc.fix.manifest))
		}
	}

	// 2. If-None-Match on manifest.bin -> 304 Not Modified without Last-Modified
	req304, _ := http.NewRequest(http.MethodGet, ts.URL+"/db/alpha/manifest.bin", nil)
	req304.Header.Set("If-None-Match", alpha.manifestETag)
	resp304, err := client.Do(req304)
	if err != nil {
		t.Fatalf("manifest 304 request failed: %v", err)
	}
	resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified {
		t.Errorf("If-None-Match status = %d, want 304", resp304.StatusCode)
	}
	if lm := resp304.Header.Get("Last-Modified"); lm != "" {
		t.Errorf("304 emitted Last-Modified = %q", lm)
	}

	// 3. HTTP 206 Partial Content on pack 0
	req206, _ := http.NewRequest(http.MethodGet, ts.URL+"/db/alpha/"+alpha.packFiles[0], nil)
	req206.Header.Set("Range", "bytes=0-1023")
	resp206, err := client.Do(req206)
	if err != nil {
		t.Fatalf("Range pack 0 failed: %v", err)
	}
	slice0, _ := io.ReadAll(resp206.Body)
	resp206.Body.Close()
	if resp206.StatusCode != http.StatusPartialContent {
		t.Fatalf("Range status = %d, want 206", resp206.StatusCode)
	}
	if got := resp206.Header.Get("Accept-Ranges"); got != "bytes" {
		t.Errorf("Accept-Ranges = %q, want bytes", got)
	}
	if got := resp206.Header.Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
		t.Errorf("pack Cache-Control = %q, want immutable", got)
	}
	if !bytes.Equal(slice0, alpha.packData[0][0:1024]) {
		t.Errorf("pack 0 slice mismatch")
	}

	// 4. Mismatched If-Range is stripped on pack 1 -> still 206 with exact bytes
	reqIfRange, _ := http.NewRequest(http.MethodGet, ts.URL+"/db/alpha/"+alpha.packFiles[1], nil)
	reqIfRange.Header.Set("Range", "bytes=4096-5119")
	reqIfRange.Header.Set("If-Range", `"stale-etag"`)
	respIfRange, err := client.Do(reqIfRange)
	if err != nil {
		t.Fatalf("If-Range request failed: %v", err)
	}
	slice1, _ := io.ReadAll(respIfRange.Body)
	respIfRange.Body.Close()
	if respIfRange.StatusCode != http.StatusPartialContent {
		t.Fatalf("If-Range status = %d, want 206", respIfRange.StatusCode)
	}
	if !bytes.Equal(slice1, alpha.packData[1][4096:5120]) {
		t.Errorf("pack 1 If-Range slice mismatch")
	}

	// 5. Out-of-bounds range -> 416
	req416, _ := http.NewRequest(http.MethodGet, ts.URL+"/db/beta/"+beta.packFiles[0], nil)
	req416.Header.Set("Range", "bytes=9999999-10000000")
	resp416, err := client.Do(req416)
	if err != nil {
		t.Fatalf("416 request failed: %v", err)
	}
	resp416.Body.Close()
	if resp416.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		t.Errorf("OOB range status = %d, want 416", resp416.StatusCode)
	}

	// 6. Concurrent HTTP 206 reads across DBs under -race
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			db := "alpha"
			packName := alpha.packFiles[0]
			want := alpha.packData[0]
			if id%2 == 1 {
				db = "beta"
				packName = beta.packFiles[0]
				want = beta.packData[0]
			}
			off := (id % 8) * 1024
			req, _ := http.NewRequest(http.MethodGet, ts.URL+"/db/"+db+"/"+packName, nil)
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", off, off+511))
			resp, rErr := client.Do(req)
			if rErr != nil {
				t.Errorf("concurrent GET failed: %v", rErr)
				return
			}
			got, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != http.StatusPartialContent {
				t.Errorf("concurrent status = %d, want 206", resp.StatusCode)
				return
			}
			if !bytes.Equal(got, want[off:off+512]) {
				t.Errorf("concurrent slice mismatch for %s off=%d", db, off)
			}
		}(g)
	}
	wg.Wait()

	// 7. Unknown dbId / missing pack -> 404 (without leaking local paths); invalid dbId -> 400
	for _, tc := range []struct {
		path string
		want int
	}{
		{"/db/missing/manifest.bin", http.StatusNotFound},
		{"/db/alpha/pak_0000000000000000_0000.bin", http.StatusNotFound},
		{"/db/.hidden/manifest.bin", http.StatusBadRequest},
		{"/db/bad$id/manifest.bin", http.StatusBadRequest},
	} {
		resp, err := client.Get(ts.URL + tc.path)
		if err != nil {
			t.Fatalf("GET %s failed: %v", tc.path, err)
		}
		errBody, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("GET %s status = %d, want %d", tc.path, resp.StatusCode, tc.want)
		}
		if strings.Contains(string(errBody), tmpDir) || strings.Contains(string(errBody), "no such file") {
			t.Errorf("GET %s leaked internal path in error body: %q", tc.path, string(errBody))
		}
	}
}

func encodeTransitionRec(idBytes uint8, prev, curr uint32) []byte {
	if idBytes == 4 {
		buf := make([]byte, 8)
		binary.LittleEndian.PutUint64(buf, (uint64(prev)<<32)|uint64(curr))
		return buf
	}
	buf := make([]byte, 4)
	binary.LittleEndian.PutUint32(buf, (prev<<16)|curr)
	return buf
}

func TestPerDBTelemetryValidationCapAndRateLimit(t *testing.T) {
	tmpDir := t.TempDir()
	dataDir := filepath.Join(tmpDir, "data")
	transDir := filepath.Join(tmpDir, "transitions")

	// DB with 4-byte neighbor IDs (8-byte transition records) and 2-byte IDs (4-byte records)
	db4 := writeTestDBBuild(t, filepath.Join(dataDir, "db", "db4"), 4, 0, 4, 0x1111222233334444, 0)
	db2 := writeTestDBBuild(t, filepath.Join(dataDir, "db", "db2"), 4, 0, 2, 0x5555666677778888, 0)

	// Pre-populate corrupt 5-byte transition log for db4 to verify 16-byte header recovery
	corruptLogPath := filepath.Join(transDir, "db4", fmt.Sprintf("transitions_%s.log", db4.etagHex))
	if err := os.MkdirAll(filepath.Dir(corruptLogPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(corruptLogPath, []byte{1, 2, 3, 4, 5}, 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newServer(Config{
		DataDir:        dataDir,
		TransitionsDir: transDir,
		MaxLogBytes:    128, // 16-byte header + up to 112 bytes of records
		TelemetryRPM:   5,
	})
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	client := ts.Client()

	url4 := ts.URL + "/db/db4/telemetry/transitions"

	// 1. Missing / mismatched ?build= returns 409 Conflict
	resp, err := client.Post(url4, "application/octet-stream", bytes.NewReader(encodeTransitionRec(4, 0, 1)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Errorf("missing ?build status = %d, want 409", resp.StatusCode)
	}

	resp, err = client.Post(url4+"?build=deadbeef", "application/octet-stream", bytes.NewReader(encodeTransitionRec(4, 0, 1)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Errorf("wrong ?build status = %d, want 409", resp.StatusCode)
	}

	// 2. Body > 256 KB returns 413 Request Entity Too Large
	resp, err = client.Post(url4+"?build="+db4.etagHex, "application/octet-stream", bytes.NewReader(make([]byte, 262145)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Errorf("huge body status = %d, want 413", resp.StatusCode)
	}

	// 3. Unaligned record size returns 400 Bad Request
	resp, err = client.Post(url4+"?build="+db4.etagHex, "application/octet-stream", bytes.NewReader([]byte{1, 2, 3, 4, 5}))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("unaligned body status = %d, want 400", resp.StatusCode)
	}

	// 4. Self-loop / out-of-range-only payload returns 204 No Content
	selfLoop := append(encodeTransitionRec(4, 2, 2), encodeTransitionRec(4, 0, 99)...)
	resp, err = client.Post(url4+"?build="+db4.etagHex, "application/octet-stream", bytes.NewReader(selfLoop))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Errorf("all-filtered status = %d, want 204", resp.StatusCode)
	}

	// 5. Sixth request from same IP hits 429 Too Many Requests (TelemetryRPM=5)
	valid4 := encodeTransitionRec(4, 0, 3)
	resp, err = client.Post(url4+"?build="+db4.etagHex, "application/octet-stream", bytes.NewReader(valid4))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Errorf("6th request status = %d, want 429", resp.StatusCode)
	}

	// 6. Fresh IP writes valid batch -> 202 Accepted; exceeding MaxLogBytes (128) -> 507 without appending
	handler := srv.Handler()
	reqOK, _ := http.NewRequest(http.MethodPost, "/db/db4/telemetry/transitions?build="+db4.etagHex, bytes.NewReader(valid4))
	reqOK.RemoteAddr = "10.0.0.10:1234"
	rwOK := httptest.NewRecorder()
	handler.ServeHTTP(rwOK, reqOK)
	if rwOK.Code != http.StatusAccepted {
		t.Fatalf("valid POST status = %d, want 202", rwOK.Code)
	}

	// Exceeding MaxLogBytes (current 16+8=24; sending 120 bytes -> 144 > 128)
	var bigValid []byte
	for i := 0; i < 15; i++ {
		bigValid = append(bigValid, encodeTransitionRec(4, 1, 2)...)
	}
	req507, _ := http.NewRequest(http.MethodPost, "/db/db4/telemetry/transitions?build="+db4.etagHex, bytes.NewReader(bigValid))
	req507.RemoteAddr = "10.0.0.11:1234"
	rw507 := httptest.NewRecorder()
	handler.ServeHTTP(rw507, req507)
	if rw507.Code != http.StatusInsufficientStorage {
		t.Fatalf("over-cap status = %d, want 507", rw507.Code)
	}

	// 7. Concurrent appends to 2-byte ID DB db2 under -race (different per-IP addresses)
	const workers = 12
	var wg sync.WaitGroup
	rec2 := encodeTransitionRec(2, 1, 3)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodPost, "/db/db2/telemetry/transitions?build="+db2.etagHex, bytes.NewReader(rec2))
			req.RemoteAddr = fmt.Sprintf("10.1.0.%d:9000", id)
			rw := httptest.NewRecorder()
			handler.ServeHTTP(rw, req)
			if rw.Code != http.StatusAccepted {
				t.Errorf("concurrent db2 POST status = %d, want 202", rw.Code)
			}
		}(i)
	}
	wg.Wait()

	if err := srv.Close(); err != nil {
		t.Fatalf("srv.Close failed: %v", err)
	}

	// Verify persisted logs on disk after Close() (16-byte header + valid records; 507 request not appended)
	raw4, err := os.ReadFile(corruptLogPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw4) != 16+8 {
		t.Fatalf("db4 log len = %d, want 24 (header+1 record, 507 rejected)", len(raw4))
	}
	if gotMagic := binary.LittleEndian.Uint32(raw4[0:4]); gotMagic != 0x54534656 {
		t.Errorf("db4 log magic = 0x%x, want 0x54534656", gotMagic)
	}
	if !bytes.Equal(raw4[16:24], valid4) {
		t.Errorf("db4 record mismatch: %x != %x", raw4[16:24], valid4)
	}

	log2Path := filepath.Join(transDir, "db2", fmt.Sprintf("transitions_%s.log", db2.etagHex))
	raw2, err := os.ReadFile(log2Path)
	if err != nil {
		t.Fatal(err)
	}
	if wantLen2 := 16 + workers*4; len(raw2) != wantLen2 {
		t.Fatalf("db2 log len = %d, want %d", len(raw2), wantLen2)
	}
}

func TestTransitionLogTruncatesUnalignedTailOnReopen(t *testing.T) {
	tmpDir := t.TempDir()
	dataDir := filepath.Join(tmpDir, "data")
	transDir := filepath.Join(tmpDir, "transitions")

	etag := uint64(0x123456789abcdef0)
	db := writeTestDBBuild(t, filepath.Join(dataDir, "db", "taildb"), 4, 0, 4, etag, 0)

	// Pre-populate valid 16B header + 1 valid 8B record + 5 corrupt trailing bytes (29B total).
	var hdr [16]byte
	binary.LittleEndian.PutUint32(hdr[0:4], transitionLogMagic)
	hdr[4] = transitionLogVersion
	hdr[5] = 4
	binary.LittleEndian.PutUint64(hdr[8:16], etag)
	rec1 := encodeTransitionRec(4, 0, 1)
	rec2 := encodeTransitionRec(4, 1, 2)

	initial := append(append([]byte{}, hdr[:]...), rec1...)
	initial = append(initial, 0xDE, 0xAD, 0xBE, 0xEF, 0x99)

	logPath := filepath.Join(transDir, "taildb", fmt.Sprintf("transitions_%s.log", db.etagHex))
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logPath, initial, 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newServer(Config{DataDir: dataDir, TransitionsDir: transDir})
	req := httptest.NewRequest(http.MethodPost, "/db/taildb/telemetry/transitions?build="+db.etagHex, bytes.NewReader(rec2))
	req.RemoteAddr = "10.3.0.1:1234"
	rw := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rw, req)
	if rw.Code != http.StatusAccepted {
		t.Fatalf("POST status = %d, want 202", rw.Code)
	}
	if err := srv.Close(); err != nil {
		t.Fatal(err)
	}

	got, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 16+8+8 {
		t.Fatalf("reopened log len = %d, want 32", len(got))
	}
	if !bytes.Equal(got[16:24], rec1) || !bytes.Equal(got[24:32], rec2) {
		t.Fatalf("records misaligned after tail truncation: %x", got[16:])
	}
}

func TestCorruptTelemetryLogDoesNotBreakReadsAndRateLimiterCapsEntries(t *testing.T) {
	tmpDir := t.TempDir()
	dataDir := filepath.Join(tmpDir, "data")
	transDir := filepath.Join(tmpDir, "transitions")

	demo := writeTestDBBuild(t, filepath.Join(dataDir, "db", "demo"), 2, 0, 2, 0x9988776655443322, 0)

	// Pre-populate a 20-byte corrupt transition log (>= 16 bytes with bad magic)
	badLog := filepath.Join(transDir, "demo", fmt.Sprintf("transitions_%s.log", demo.etagHex))
	if err := os.MkdirAll(filepath.Dir(badLog), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(badLog, bytes.Repeat([]byte{0xAB}, 20), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newServer(Config{
		DataDir:        dataDir,
		TransitionsDir: transDir,
		TelemetryRPM:   60,
	})
	defer srv.Close()

	handler := srv.Handler()

	// 1. Reads still succeed (200 manifest, 206 pack) despite broken telemetry log
	rwMan := httptest.NewRecorder()
	handler.ServeHTTP(rwMan, httptest.NewRequest(http.MethodGet, "/db/demo/manifest.bin", nil))
	if rwMan.Code != http.StatusOK {
		t.Fatalf("manifest status with broken telemetry log = %d, want 200", rwMan.Code)
	}

	reqPack := httptest.NewRequest(http.MethodGet, "/db/demo/"+demo.packFiles[0], nil)
	reqPack.Header.Set("Range", "bytes=0-63")
	rwPack := httptest.NewRecorder()
	handler.ServeHTTP(rwPack, reqPack)
	if rwPack.Code != http.StatusPartialContent {
		t.Fatalf("pack status with broken telemetry log = %d, want 206", rwPack.Code)
	}

	// 2. Telemetry POST returns 507 so the client stops posting
	reqTel := httptest.NewRequest(http.MethodPost, "/db/demo/telemetry/transitions?build="+demo.etagHex, bytes.NewReader(encodeTransitionRec(2, 0, 1)))
	reqTel.RemoteAddr = "10.2.0.1:1234"
	rwTel := httptest.NewRecorder()
	handler.ServeHTTP(rwTel, reqTel)
	if rwTel.Code != http.StatusInsufficientStorage {
		t.Fatalf("telemetry status with broken log = %d, want 507", rwTel.Code)
	}

	// 3. Rate limiter bounds map to maxLimiterEntries (4096) across 4100 distinct IPs
	for i := 0; i < 4100; i++ {
		req := httptest.NewRequest(http.MethodPost, "/db/demo/telemetry/transitions?build="+demo.etagHex, bytes.NewReader(encodeTransitionRec(2, 0, 1)))
		req.RemoteAddr = fmt.Sprintf("10.%d.%d.%d:1234", (i>>16)&0xFF, (i>>8)&0xFF, i&0xFF)
		rw := httptest.NewRecorder()
		handler.ServeHTTP(rw, req)
		if rw.Code == http.StatusTooManyRequests {
			t.Fatalf("fresh IP %s unexpectedly rate-limited", req.RemoteAddr)
		}
	}
	srv.limiterMu.Lock()
	limiterCount := len(srv.limiters)
	srv.limiterMu.Unlock()
	if limiterCount > maxLimiterEntries {
		t.Fatalf("rate limiter map grew to %d, want <= %d", limiterCount, maxLimiterEntries)
	}
}

func TestCLIRunServesAndShutsDown(t *testing.T) {
	tmpDir := t.TempDir()
	dataDir := filepath.Join(tmpDir, "data")
	webDir := filepath.Join(tmpDir, "web")
	transDir := filepath.Join(tmpDir, "transitions")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "catalog.json"), []byte(`{"databases":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// Bad flag returns non-zero exit code
	var errOut bytes.Buffer
	if code := runContext(context.Background(), []string{"-unknown-flag"}, io.Discard, &errOut); code == 0 {
		t.Fatalf("expected non-zero exit code on bad flag")
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	pr, pw := io.Pipe()
	done := make(chan int, 1)
	go func() {
		defer pw.Close()
		done <- runContext(ctx, []string{
			"-addr", "127.0.0.1:0",
			"-data-dir", dataDir,
			"-transitions-dir", transDir,
			"-web-dir", webDir,
		}, pw, &errOut)
	}()

	line, err := bufio.NewReader(pr).ReadString('\n')
	if err != nil {
		t.Fatalf("failed reading startup line: %v (%s)", err, errOut.String())
	}
	const prefix = "streamdb-server listening on "
	if !strings.HasPrefix(line, prefix) {
		t.Fatalf("unexpected startup line %q", line)
	}
	addr := strings.TrimSpace(strings.SplitN(strings.TrimPrefix(line, prefix), " ", 2)[0])

	resp, err := http.Get("http://" + addr + "/catalog.json")
	if err != nil {
		t.Fatalf("GET live /catalog.json failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("live /catalog.json status = %d, want 200", resp.StatusCode)
	}

	cancel()
	select {
	case code := <-done:
		if code != 0 {
			t.Errorf("runContext exit code = %d, want 0 (%s)", code, errOut.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("runContext did not shut down within 5s")
	}
}

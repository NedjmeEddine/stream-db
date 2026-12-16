package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

func init() {
	_ = mime.AddExtensionType(".mjs", "text/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".wasm", "application/wasm")
}

const (
	manifestHeaderSize = 32
	manifestMagic      = uint32(0x4D534656) // "VFSM" LE
	manifestVersion    = uint16(1)
)

// Config configures the streamdb HTTP server.
type Config struct {
	DataDir string
	WebDir  string
}

type manifestHeader struct {
	topK            uint16
	archiveByteSize uint64
	buildEtagHash   uint64
	totalBlocks     uint32
	blockShift      uint8
	neighborIDBytes uint8
	packShift       uint8
	defaultPoolMB   uint8
}

type packHandle struct {
	file    *os.File
	size    int64
	modTime time.Time
}

type dbSnapshot struct {
	mu              sync.RWMutex
	closed          bool
	header          manifestHeader
	manifestBytes   []byte
	manifestETag    string
	buildEtagHex    string
	quotedBuildEtag string
	packHandles     map[string]packHandle
}

// Server serves static assets, database catalogs, builds, and transition telemetry.
type Server struct {
	dataDir    string
	webDir     string
	webHandler http.Handler

	dbsMu  sync.RWMutex
	closed bool
	dbs    map[string]*dbSnapshot
}

func newServer(cfg Config) *Server {
	var webHandler http.Handler
	if cfg.WebDir != "" {
		webHandler = http.FileServer(http.Dir(cfg.WebDir))
	}
	return &Server{
		dataDir:    cfg.DataDir,
		webDir:     cfg.WebDir,
		webHandler: webHandler,
		dbs:        make(map[string]*dbSnapshot),
	}
}

func (s *Server) Close() error {
	s.dbsMu.Lock()
	if s.closed {
		s.dbsMu.Unlock()
		return nil
	}
	s.closed = true
	snaps := make([]*dbSnapshot, 0, len(s.dbs))
	for _, snap := range s.dbs {
		snaps = append(snaps, snap)
	}
	s.dbs = nil
	s.dbsMu.Unlock()

	for _, snap := range snaps {
		snap.mu.Lock()
		snap.closed = true
		for _, ph := range snap.packHandles {
			_ = ph.file.Close()
		}
		snap.packHandles = nil
		snap.mu.Unlock()
	}
	return nil
}

func hasPathTraversal(r *http.Request) bool {
	if strings.ContainsRune(r.URL.Path, '\\') || strings.ContainsRune(r.URL.Path, 0) {
		return true
	}
	for _, seg := range strings.Split(r.URL.Path, "/") {
		if seg == ".." {
			return true
		}
	}
	return strings.Contains(strings.ToLower(r.URL.RawPath), "%2e%2e")
}

func isValidDBID(dbID string) bool {
	if dbID == "" || len(dbID) > 128 || dbID == "." || dbID == ".." {
		return false
	}
	for i := 0; i < len(dbID); i++ {
		c := dbID[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != '-' && c != '_' && c != '.' {
			return false
		}
	}
	return true
}

func parseManifest(data []byte) (manifestHeader, error) {
	if len(data) < manifestHeaderSize {
		return manifestHeader{}, io.ErrUnexpectedEOF
	}
	if binary.LittleEndian.Uint32(data[0:4]) != manifestMagic {
		return manifestHeader{}, errors.New("manifest: invalid magic")
	}
	if binary.LittleEndian.Uint16(data[4:6]) != manifestVersion {
		return manifestHeader{}, errors.New("manifest: unsupported version")
	}
	h := manifestHeader{
		topK:            binary.LittleEndian.Uint16(data[6:8]),
		archiveByteSize: binary.LittleEndian.Uint64(data[8:16]),
		buildEtagHash:   binary.LittleEndian.Uint64(data[16:24]),
		totalBlocks:     binary.LittleEndian.Uint32(data[24:28]),
		blockShift:      data[28],
		neighborIDBytes: data[29],
		packShift:       data[30],
		defaultPoolMB:   data[31],
	}
	if h.blockShift != 16 && h.blockShift != 18 && h.blockShift != 19 {
		return manifestHeader{}, errors.New("manifest: invalid block-shift")
	}
	if h.neighborIDBytes != 2 && h.neighborIDBytes != 4 {
		return manifestHeader{}, errors.New("manifest: invalid id-bytes")
	}
	if h.packShift > 28-h.blockShift || h.defaultPoolMB < 16 || h.topK < 1 || h.topK > 16 {
		return manifestHeader{}, errors.New("manifest: invalid geometry config")
	}
	if h.archiveByteSize == 0 {
		return manifestHeader{}, errors.New("manifest: empty archive")
	}
	mask := (uint64(1) << h.blockShift) - 1
	wantBlocks := (h.archiveByteSize + mask) >> h.blockShift
	if uint64(h.totalBlocks) != wantBlocks {
		return manifestHeader{}, fmt.Errorf("manifest: total_blocks %d != expected %d", h.totalBlocks, wantBlocks)
	}
	wantLen := uint64(manifestHeaderSize) + uint64(h.totalBlocks)*uint64(h.topK)*uint64(h.neighborIDBytes)
	if uint64(len(data)) != wantLen {
		return manifestHeader{}, fmt.Errorf("manifest: size %d != expected %d", len(data), wantLen)
	}
	return h, nil
}

func expectedPackCount(h manifestHeader) uint32 {
	if h.packShift == 0 {
		return 1
	}
	blocksPerPack := uint64(1) << h.packShift
	return uint32((uint64(h.totalBlocks) + blocksPerPack - 1) >> h.packShift)
}

func expectedPackByteSize(h manifestHeader, packIndex uint32) int64 {
	if h.packShift == 0 {
		if packIndex != 0 {
			return 0
		}
		return int64(uint64(h.totalBlocks) << h.blockShift)
	}
	blocksPerPack := uint64(1) << h.packShift
	startBlock := uint64(packIndex) << h.packShift
	if startBlock >= uint64(h.totalBlocks) {
		return 0
	}
	rem := uint64(h.totalBlocks) - startBlock
	if rem > blocksPerPack {
		rem = blocksPerPack
	}
	return int64(rem << h.blockShift)
}

func (s *Server) loadDBSnapshot(dbID string) (*dbSnapshot, error) {
	if s.dataDir == "" {
		return nil, os.ErrNotExist
	}
	dbDir := filepath.Join(s.dataDir, "db", dbID)
	manifestData, err := os.ReadFile(filepath.Join(dbDir, "manifest.bin"))
	if err != nil {
		return nil, err
	}
	h, err := parseManifest(manifestData)
	if err != nil {
		return nil, err
	}

	packCount := expectedPackCount(h)
	packHandles := make(map[string]packHandle, packCount)
	closePacks := func() {
		for _, ph := range packHandles {
			_ = ph.file.Close()
		}
	}

	for idx := uint32(0); idx < packCount; idx++ {
		filename := fmt.Sprintf("pak_%016x_%04d.bin", h.buildEtagHash, idx)
		f, err := os.Open(filepath.Join(dbDir, filename))
		if err != nil {
			closePacks()
			return nil, err
		}
		st, err := f.Stat()
		if err != nil {
			_ = f.Close()
			closePacks()
			return nil, err
		}
		if want := expectedPackByteSize(h, idx); st.Size() != want {
			_ = f.Close()
			closePacks()
			return nil, fmt.Errorf("pack %s size %d != expected %d", filename, st.Size(), want)
		}
		packHandles[filename] = packHandle{file: f, size: st.Size(), modTime: st.ModTime()}
	}

	hasher := fnv.New64a()
	_, _ = hasher.Write(manifestData)
	buildEtagHex := fmt.Sprintf("%016x", h.buildEtagHash)

	return &dbSnapshot{
		header:          h,
		manifestBytes:   manifestData,
		manifestETag:    fmt.Sprintf("\"%016x\"", hasher.Sum64()),
		buildEtagHex:    buildEtagHex,
		quotedBuildEtag: fmt.Sprintf("\"%s\"", buildEtagHex),
		packHandles:     packHandles,
	}, nil
}

// acquireDB returns a snapshot with RLock held; caller must call snap.mu.RUnlock().
func (s *Server) acquireDB(dbID string) (*dbSnapshot, int, error) {
	s.dbsMu.RLock()
	if s.closed {
		s.dbsMu.RUnlock()
		return nil, http.StatusServiceUnavailable, errors.New("server closed")
	}
	snap := s.dbs[dbID]
	s.dbsMu.RUnlock()

	if snap == nil {
		loaded, err := s.loadDBSnapshot(dbID)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, http.StatusNotFound, err
			}
			return nil, http.StatusInternalServerError, err
		}

		s.dbsMu.Lock()
		if s.closed {
			s.dbsMu.Unlock()
			for _, ph := range loaded.packHandles {
				_ = ph.file.Close()
			}
			return nil, http.StatusServiceUnavailable, errors.New("server closed")
		}
		if existing := s.dbs[dbID]; existing != nil {
			s.dbsMu.Unlock()
			for _, ph := range loaded.packHandles {
				_ = ph.file.Close()
			}
			snap = existing
		} else {
			s.dbs[dbID] = loaded
			s.dbsMu.Unlock()
			snap = loaded
		}
	}

	snap.mu.RLock()
	if snap.closed {
		snap.mu.RUnlock()
		return nil, http.StatusServiceUnavailable, errors.New("server closed")
	}
	return snap, http.StatusOK, nil
}

// Handler builds the HTTP handler with CORS, CORP, and traversal checks.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Range, If-None-Match, Content-Type")
		w.Header().Set("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges, ETag")
		w.Header().Set("Access-Control-Max-Age", "86400")
		w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		if hasPathTraversal(r) {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}

		cleaned := path.Clean("/" + r.URL.Path)
		if cleaned == "/catalog.json" {
			s.handleCatalog(w, r)
			return
		}

		if strings.HasPrefix(cleaned, "/db/") {
			s.handleDB(w, r, strings.TrimPrefix(cleaned, "/db/"))
			return
		}

		if s.webHandler != nil {
			w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
			w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
			s.webHandler.ServeHTTP(w, r)
			return
		}

		http.NotFound(w, r)
	})
}

func (s *Server) handleCatalog(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.dataDir == "" {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(filepath.Join(s.dataDir, "catalog.json"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "catalog.json", st.ModTime(), f)
}

func (s *Server) handleDB(w http.ResponseWriter, r *http.Request, rest string) {
	dbID, subPath, ok := strings.Cut(rest, "/")
	if !ok || subPath == "" {
		http.NotFound(w, r)
		return
	}
	if !isValidDBID(dbID) {
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}

	if subPath == "manifest.bin" {
		s.handleManifest(w, r, dbID)
		return
	}

	if strings.HasPrefix(subPath, "pak_") && !strings.Contains(subPath, "/") {
		s.handlePack(w, r, dbID, subPath)
		return
	}

	http.NotFound(w, r)
}

func (s *Server) handleManifest(w http.ResponseWriter, r *http.Request, dbID string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	snap, code, err := s.acquireDB(dbID)
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	defer snap.mu.RUnlock()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("ETag", snap.manifestETag)
	http.ServeContent(w, r, "manifest.bin", time.Time{}, bytes.NewReader(snap.manifestBytes))
}

func (s *Server) handlePack(w http.ResponseWriter, r *http.Request, dbID, filename string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	snap, code, err := s.acquireDB(dbID)
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	defer snap.mu.RUnlock()

	ph, ok := snap.packHandles[filename]
	if !ok {
		http.NotFound(w, r)
		return
	}

	// Strip If-Range so stale client ETags on immutable packs never trigger a full 200 download.
	r.Header.Del("If-Range")
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("ETag", snap.quotedBuildEtag)
	http.ServeContent(w, r, filename, ph.modTime, io.NewSectionReader(ph.file, 0, ph.size))
}

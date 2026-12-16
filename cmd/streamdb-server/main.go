package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

func init() {
	_ = mime.AddExtensionType(".mjs", "text/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".wasm", "application/wasm")
}

const (
	manifestHeaderSize    = 32
	manifestMagic         = uint32(0x4D534656) // "VFSM" LE
	manifestVersion       = uint16(1)
	transitionHeaderSize  = 16
	transitionLogMagic    = uint32(0x54534656) // "VFST" LE
	transitionLogVersion  = uint8(1)
	defaultMaxLogBytes    = int64(64 << 20)
	defaultTelemetryRPM   = 60
	maxTelemetryBodyBytes = int64(262144)
	maxLimiterEntries     = 4096
)

// Config configures the streamdb HTTP server.
type Config struct {
	DataDir        string
	TransitionsDir string
	WebDir         string
	MaxLogBytes    int64
	TelemetryRPM   int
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

	logMu   sync.Mutex
	logFile *os.File
	logSize int64
}

type rateWindow struct {
	start time.Time
	count int
}

// Server serves static assets, database catalogs, builds, and transition telemetry.
type Server struct {
	dataDir        string
	transitionsDir string
	webHandler     http.Handler
	maxLogBytes    int64
	telemetryRPM   int

	dbsMu  sync.RWMutex
	loadMu sync.Mutex
	closed bool
	dbs    map[string]*dbSnapshot

	limiterMu sync.Mutex
	limiters  map[string]*rateWindow
}

func newServer(cfg Config) *Server {
	if cfg.MaxLogBytes <= 0 {
		cfg.MaxLogBytes = defaultMaxLogBytes
	}
	if cfg.TelemetryRPM <= 0 {
		cfg.TelemetryRPM = defaultTelemetryRPM
	}
	var webHandler http.Handler
	if cfg.WebDir != "" {
		webHandler = http.FileServer(http.Dir(cfg.WebDir))
	}
	return &Server{
		dataDir:        cfg.DataDir,
		transitionsDir: cfg.TransitionsDir,
		webHandler:     webHandler,
		maxLogBytes:    cfg.MaxLogBytes,
		telemetryRPM:   cfg.TelemetryRPM,
		dbs:            make(map[string]*dbSnapshot),
		limiters:       make(map[string]*rateWindow),
	}
}

func closeSnapshotHandles(snap *dbSnapshot) {
	if snap == nil {
		return
	}
	snap.mu.Lock()
	snap.closed = true
	snap.logMu.Lock()
	if snap.logFile != nil {
		_ = snap.logFile.Sync()
		_ = snap.logFile.Close()
		snap.logFile = nil
	}
	snap.logMu.Unlock()
	for _, ph := range snap.packHandles {
		_ = ph.file.Close()
	}
	snap.packHandles = nil
	snap.mu.Unlock()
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
		closeSnapshotHandles(snap)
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

func openTransitionLog(dir string, h manifestHeader) (*os.File, int64, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, 0, err
	}
	logPath := filepath.Join(dir, fmt.Sprintf("transitions_%016x.log", h.buildEtagHash))
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return nil, 0, err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, err
	}

	var hdr [transitionHeaderSize]byte
	if st.Size() < transitionHeaderSize {
		if err := f.Truncate(0); err != nil {
			_ = f.Close()
			return nil, 0, err
		}
		binary.LittleEndian.PutUint32(hdr[0:4], transitionLogMagic)
		hdr[4] = transitionLogVersion
		hdr[5] = h.neighborIDBytes
		binary.LittleEndian.PutUint16(hdr[6:8], 0)
		binary.LittleEndian.PutUint64(hdr[8:16], h.buildEtagHash)
		if _, err := f.Write(hdr[:]); err != nil {
			_ = f.Close()
			return nil, 0, err
		}
		if err := f.Sync(); err != nil {
			_ = f.Close()
			return nil, 0, err
		}
		return f, transitionHeaderSize, nil
	}

	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		_ = f.Close()
		return nil, 0, err
	}
	magic := binary.LittleEndian.Uint32(hdr[0:4])
	ver := hdr[4]
	idBytes := hdr[5]
	etag := binary.LittleEndian.Uint64(hdr[8:16])
	if magic != transitionLogMagic || ver != transitionLogVersion || idBytes != h.neighborIDBytes || etag != h.buildEtagHash {
		_ = f.Close()
		return nil, 0, errors.New("telemetry: transitions log header mismatch")
	}
	recSize := int64(h.neighborIDBytes) * 2
	size := st.Size()
	if rem := (size - transitionHeaderSize) % recSize; rem != 0 {
		size -= rem
		if err := f.Truncate(size); err != nil {
			_ = f.Close()
			return nil, 0, err
		}
	}
	return f, size, nil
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

	var logFile *os.File
	var logSize int64
	if s.transitionsDir != "" {
		logFile, logSize, err = openTransitionLog(filepath.Join(s.transitionsDir, dbID), h)
		if err != nil {
			log.Printf("telemetry disabled for %s: %v", dbID, err)
			logFile = nil
			logSize = 0
		}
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
		logFile:         logFile,
		logSize:         logSize,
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
		s.loadMu.Lock()
		s.dbsMu.RLock()
		if s.closed {
			s.dbsMu.RUnlock()
			s.loadMu.Unlock()
			return nil, http.StatusServiceUnavailable, errors.New("server closed")
		}
		snap = s.dbs[dbID]
		s.dbsMu.RUnlock()

		if snap == nil {
			loaded, err := s.loadDBSnapshot(dbID)
			if err != nil {
				s.loadMu.Unlock()
				if errors.Is(err, os.ErrNotExist) {
					return nil, http.StatusNotFound, err
				}
				return nil, http.StatusInternalServerError, err
			}

			s.dbsMu.Lock()
			if s.closed {
				s.dbsMu.Unlock()
				s.loadMu.Unlock()
				closeSnapshotHandles(loaded)
				return nil, http.StatusServiceUnavailable, errors.New("server closed")
			}
			s.dbs[dbID] = loaded
			s.dbsMu.Unlock()
			snap = loaded
		}
		s.loadMu.Unlock()
	}

	snap.mu.RLock()
	if snap.closed {
		snap.mu.RUnlock()
		return nil, http.StatusServiceUnavailable, errors.New("server closed")
	}
	return snap, http.StatusOK, nil
}

func (s *Server) checkRateLimit(remoteAddr string) bool {
	ip, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		ip = remoteAddr
	}

	s.limiterMu.Lock()
	defer s.limiterMu.Unlock()

	now := time.Now()
	if win, ok := s.limiters[ip]; ok {
		if now.Sub(win.start) <= time.Minute {
			if win.count >= s.telemetryRPM {
				return false
			}
			win.count++
			return true
		}
		win.start = now
		win.count = 1
		return true
	}

	if len(s.limiters) >= maxLimiterEntries {
		evicted := false
		probed := 0
		for k, v := range s.limiters {
			if now.Sub(v.start) > time.Minute {
				delete(s.limiters, k)
				evicted = true
				break
			}
			probed++
			if probed >= 16 {
				break
			}
		}
		if !evicted {
			for k := range s.limiters {
				delete(s.limiters, k)
				break
			}
		}
	}

	s.limiters[ip] = &rateWindow{start: now, count: 1}
	return true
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

	if subPath == "telemetry/transitions" {
		s.handleTelemetry(w, r, dbID)
		return
	}

	if strings.HasPrefix(subPath, "pak_") && !strings.Contains(subPath, "/") {
		s.handlePack(w, r, dbID, subPath)
		return
	}

	http.NotFound(w, r)
}

func writeDBError(w http.ResponseWriter, dbID string, code int, err error) {
	if code >= http.StatusInternalServerError {
		log.Printf("db %s load error: %v", dbID, err)
	}
	http.Error(w, http.StatusText(code), code)
}

func (s *Server) handleManifest(w http.ResponseWriter, r *http.Request, dbID string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	snap, code, err := s.acquireDB(dbID)
	if err != nil {
		writeDBError(w, dbID, code, err)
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
		writeDBError(w, dbID, code, err)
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

func (s *Server) handleTelemetry(w http.ResponseWriter, r *http.Request, dbID string) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkRateLimit(r.RemoteAddr) {
		http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
		return
	}

	snap, code, err := s.acquireDB(dbID)
	if err != nil {
		writeDBError(w, dbID, code, err)
		return
	}
	defer snap.mu.RUnlock()

	if snap.logFile == nil {
		http.Error(w, "Insufficient Storage", http.StatusInsufficientStorage)
		return
	}

	buildParam := strings.Trim(r.URL.Query().Get("build"), "\"")
	if !strings.EqualFold(buildParam, snap.buildEtagHex) {
		http.Error(w, "Conflict", http.StatusConflict)
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxTelemetryBodyBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "Request Entity Too Large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}

	recSize := int(snap.header.neighborIDBytes) * 2
	if len(body) == 0 || len(body)%recSize != 0 {
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}

	validBuf := make([]byte, 0, len(body))
	totalBlocks := snap.header.totalBlocks
	for off := 0; off < len(body); off += recSize {
		var prev, curr uint32
		if recSize == 8 {
			v := binary.LittleEndian.Uint64(body[off : off+8])
			prev, curr = uint32(v>>32), uint32(v)
		} else {
			v := binary.LittleEndian.Uint32(body[off : off+4])
			prev, curr = v>>16, v&0xFFFF
		}
		if prev != curr && prev < totalBlocks && curr < totalBlocks {
			validBuf = append(validBuf, body[off:off+recSize]...)
		}
	}

	if len(validBuf) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	snap.logMu.Lock()
	defer snap.logMu.Unlock()

	if snap.logSize+int64(len(validBuf)) > s.maxLogBytes {
		http.Error(w, "Insufficient Storage", http.StatusInsufficientStorage)
		return
	}

	if n, err := snap.logFile.Write(validBuf); err != nil {
		if n > 0 {
			_ = snap.logFile.Truncate(snap.logSize)
		}
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}
	snap.logSize += int64(len(validBuf))
	w.WriteHeader(http.StatusAccepted)
}

func runContext(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("streamdb-server", flag.ContinueOnError)
	fs.SetOutput(stderr)

	addr := fs.String("addr", ":8080", "TCP listen address")
	dataDir := fs.String("data-dir", "./data", "Root directory containing catalog.json and db/<dbId>/")
	transitionsDir := fs.String("transitions-dir", "./transitions", "Root directory for per-DB transition logs")
	webDir := fs.String("web-dir", "./web", "Static web directory served with COOP/COEP headers")
	maxLogBytes := fs.Int64("max-log-bytes", defaultMaxLogBytes, "Maximum bytes per build transition log")
	telemetryRPM := fs.Int("telemetry-rpm", defaultTelemetryRPM, "Per-IP rate limit on transition telemetry POSTs")

	if err := fs.Parse(args); err != nil {
		return 1
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		fmt.Fprintf(stderr, "listen error: %v\n", err)
		return 1
	}

	srv := newServer(Config{
		DataDir:        *dataDir,
		TransitionsDir: *transitionsDir,
		WebDir:         *webDir,
		MaxLogBytes:    *maxLogBytes,
		TelemetryRPM:   *telemetryRPM,
	})
	defer srv.Close()

	httpServer := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	fmt.Fprintf(stdout, "streamdb-server listening on %s (data-dir=%s web-dir=%s)\n", ln.Addr().String(), *dataDir, *webDir)

	errCh := make(chan error, 1)
	go func() {
		err := httpServer.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		errCh <- err
	}()

	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(shutCtx); err != nil {
			fmt.Fprintf(stderr, "shutdown error: %v\n", err)
			return 1
		}
		if err := <-errCh; err != nil {
			fmt.Fprintf(stderr, "server error: %v\n", err)
			return 1
		}
		return 0
	case err := <-errCh:
		if err != nil {
			fmt.Fprintf(stderr, "server error: %v\n", err)
			return 1
		}
		return 0
	}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(runContext(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

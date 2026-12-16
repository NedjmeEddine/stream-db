package main

import (
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

func init() {
	_ = mime.AddExtensionType(".mjs", "text/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".wasm", "application/wasm")
}

// Config configures the streamdb HTTP server.
type Config struct {
	DataDir string
	WebDir  string
}

// Server serves static assets, database catalogs, builds, and transition telemetry.
type Server struct {
	dataDir    string
	webDir     string
	webHandler http.Handler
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
	}
}

func (s *Server) Close() error {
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

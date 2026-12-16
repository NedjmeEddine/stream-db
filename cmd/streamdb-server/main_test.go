package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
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

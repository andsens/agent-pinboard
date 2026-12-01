package server

import (
	"bufio"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/andsens/agent-pinboard/internal/pinboard"
)

func TestDevRebuildsAndReloads(t *testing.T) {
	web := t.TempDir()
	for _, d := range []string{"src", "static"} {
		if err := os.Mkdir(filepath.Join(web, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(p, s string) {
		if err := os.WriteFile(filepath.Join(web, p), []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("static/index.html", "<p>view</p>")
	write("src/main.ts", "one")
	dev := Dev{WebDir: web, Build: []string{"sh", "-c", "mkdir -p dist && cp static/index.html dist/ && cp src/main.ts dist/app.js"}, Poll: 20 * time.Millisecond}

	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(store, dev.Dist())
	srv.EnableDev()
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	if err := dev.Watch(srv.Reload); err != nil {
		t.Fatal(err)
	}
	if code, body := do(t, "GET", ts.URL+"/app.js", "", ""); code != 200 || body != "one" {
		t.Fatalf("first build: %d %q", code, body)
	}
	if code, _ := do(t, "GET", ts.URL+"/api/dev", "", ""); code != 200 {
		t.Fatalf("GET /api/dev in dev mode: %d", code)
	}

	res, err := http.Get(ts.URL + "/api/events")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	lines := make(chan string, 16)
	go func() {
		sc := bufio.NewScanner(res.Body)
		for sc.Scan() {
			lines <- sc.Text()
		}
	}()
	<-lines // ": connected"
	write("src/main.ts", "two, longer")
	deadline := time.After(5 * time.Second)
	for {
		select {
		case l := <-lines:
			if l != "event: reload" {
				continue
			}
			if code, body := do(t, "GET", ts.URL+"/app.js", "", ""); code != 200 || body != "two, longer" {
				t.Fatalf("rebuild: %d %q", code, body)
			}
			return
		case <-deadline:
			t.Fatal("no event: reload after a change")
		}
	}
}

func TestNoDevEndpointOutsideDevMode(t *testing.T) {
	ts, _ := start(t)
	if code, _ := do(t, "GET", ts.URL+"/api/dev", "", ""); code != 404 {
		t.Fatalf("GET /api/dev without --dev: %d", code)
	}
}

func TestDevWantsSources(t *testing.T) {
	err := Dev{WebDir: t.TempDir(), Build: []string{"true"}, Poll: time.Second}.Watch(func() {})
	if err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("got %v", err)
	}
}

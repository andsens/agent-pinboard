package main

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// With AGENT_PINBOARD_TEST_MAIN set, the test binary is the core, so detach can start it as itself.
func TestMain(m *testing.M) {
	if os.Getenv("AGENT_PINBOARD_TEST_MAIN") != "" {
		main()
		return
	}
	os.Exit(m.Run())
}

func TestDetachStartsACoreThatOutlivesIt(t *testing.T) {
	t.Setenv("AGENT_PINBOARD_TEST_MAIN", "1")
	state := t.TempDir()
	line, pid, err := detach(state, []string{"serve", "--listen", "127.0.0.1:0", "--state", state})
	if err != nil {
		t.Fatal(err)
	}
	if p, err := os.FindProcess(pid); err == nil {
		t.Cleanup(func() { p.Kill() })
	}
	url, ok := strings.CutPrefix(line, "listening ")
	if !ok {
		t.Fatalf("line %q, want listening <url>", line)
	}
	res, err := http.Get(url + "/api/boards")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Errorf("GET /api/boards: %s", res.Status)
	}
	if b, _ := os.ReadFile(filepath.Join(state, "core.log")); !strings.Contains(string(b), line) {
		t.Errorf("core.log should hold %q, has %q", line, b)
	}
}

func TestDetachReportsACoreThatExits(t *testing.T) {
	t.Setenv("AGENT_PINBOARD_TEST_MAIN", "1")
	state := t.TempDir()
	_, _, err := detach(state, []string{"serve", "--listen", "not an address", "--state", state})
	if err == nil || !strings.Contains(err.Error(), "the core exited") {
		t.Errorf("err %v, want the core exited with the end of its log", err)
	}
}

func TestListenRetryWaitsForAFreedPort(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := held.Addr().String()
	go func() {
		time.Sleep(300 * time.Millisecond)
		held.Close()
	}()
	ln, err := listenRetry(addr, 3*time.Second)
	if err != nil {
		t.Fatalf("listenRetry: %v", err)
	}
	defer ln.Close()
	if ln.Addr().String() != addr {
		t.Fatalf("listening on %s, want %s", ln.Addr(), addr)
	}
}

func TestListenRetryNamesATakenPort(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	addr := held.Addr().String()
	_, err = listenRetry(addr, 200*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), addr+" is taken") || !strings.Contains(err.Error(), "address already in use") {
		t.Fatalf("err = %v, want one naming %s as taken", err, addr)
	}
}

// A core with two --listen addresses answers on both, prints the first, and allows the origin of the second
func TestServeListensOnEveryAddress(t *testing.T) {
	t.Setenv("AGENT_PINBOARD_TEST_MAIN", "1")
	state := t.TempDir()
	free, err := net.Listen("tcp", "127.0.0.2:0")
	if err != nil {
		t.Skipf("no 127.0.0.2: %v", err)
	}
	extra := free.Addr().String()
	free.Close()
	line, pid, err := detach(state, []string{"serve", "--listen", "127.0.0.1:0", "--listen", extra, "--public-url", "http://" + extra, "--state", state})
	if err != nil {
		t.Fatal(err)
	}
	if p, err := os.FindProcess(pid); err == nil {
		t.Cleanup(func() { p.Kill() })
	}
	first, _ := strings.CutPrefix(line, "listening ")
	if !strings.HasPrefix(first, "http://127.0.0.1:") {
		t.Fatalf("line %q, want the first address", line)
	}
	for _, base := range []string{first, "http://" + extra} {
		req, _ := http.NewRequest("POST", base+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		req.Header.Set("Origin", "http://"+extra)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Errorf("POST %s/mcp with Origin http://%s: %s", base, extra, res.Status)
		}
	}
}

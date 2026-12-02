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

// With PINBOARD_TEST_MAIN set, the test binary is the core, so detach can start it as itself.
func TestMain(m *testing.M) {
	if os.Getenv("PINBOARD_TEST_MAIN") != "" {
		main()
		return
	}
	os.Exit(m.Run())
}

func TestDetachStartsACoreThatOutlivesIt(t *testing.T) {
	t.Setenv("PINBOARD_TEST_MAIN", "1")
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
	t.Setenv("PINBOARD_TEST_MAIN", "1")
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
	t.Setenv("PINBOARD_TEST_MAIN", "1")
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

func TestMoveOldStateRenamesTheOldDirectory(t *testing.T) {
	home := t.TempDir()
	old, dir := filepath.Join(home, "agent-pinboard"), filepath.Join(home, "pinboard")
	if err := os.MkdirAll(filepath.Join(old, "boards"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "boards", "b-x.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := moveOldState(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "boards", "b-x.json")); err != nil {
		t.Errorf("board not moved: %v", err)
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("old directory still there: %v", err)
	}
}

func TestMoveOldStateLeavesAnExistingDirectory(t *testing.T) {
	home := t.TempDir()
	old, dir := filepath.Join(home, "agent-pinboard"), filepath.Join(home, "pinboard")
	for _, d := range []string{old, dir} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := moveOldState(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(old); err != nil {
		t.Errorf("old directory gone though the new one existed: %v", err)
	}
}

func TestMoveOldStateWithoutAnOldDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "pinboard")
	if err := moveOldState(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Errorf("state directory made: %v", err)
	}
}

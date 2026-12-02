package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// With PINBOARD_TEST_MAIN set, the test binary is the core, so detach can start it as itself. The value is how many
// processes may run as the core in a row, each starting the next, so a core that keeps detaching ends.
func TestMain(m *testing.M) {
	if left := os.Getenv("PINBOARD_TEST_MAIN"); left != "" {
		n, _ := strconv.Atoi(left)
		if n < 1 {
			fmt.Fprintln(os.Stderr, "the core started itself once too often")
			os.Exit(3)
		}
		os.Setenv("PINBOARD_TEST_MAIN", strconv.Itoa(n-1))
		main()
		return
	}
	os.Exit(m.Run())
}

// The detached core must serve whichever way the flag was spelled, where one that got the flag again detaches again.
func TestDetachSpelledWithAValue(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, flag := range []string{"--detach", "--detach=true", "-detach=1"} {
		state := t.TempDir()
		// The address fails the listen, so the detached core reports it and nothing is left running
		cmd := exec.Command(exe, "serve", flag, "--listen", "not an address", "--state", state)
		cmd.Env = append(os.Environ(), "PINBOARD_TEST_MAIN=2")
		out, _ := cmd.CombinedOutput()
		if !strings.Contains(string(out), "not an address") || strings.Contains(string(out), "once too often") {
			t.Errorf("%s: %s\nwant the listen error of the detached core", flag, out)
		}
	}
}

func TestHeaderTimeoutDropsASilentConnection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := httpServer(http.NotFoundHandler())
	go srv.Serve(ln)
	defer srv.Close()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprint(conn, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n")
	conn.SetReadDeadline(time.Now().Add(headerTimeout + 3*time.Second))
	started := time.Now()
	if _, err := io.ReadAll(conn); err != nil {
		t.Fatalf("the connection stayed open: %v", err)
	}
	if d := time.Since(started); d < headerTimeout-time.Second {
		t.Errorf("dropped after %s, before the %s a client gets", d, headerTimeout)
	}
}

func TestLoopback(t *testing.T) {
	for addr, want := range map[string]bool{"127.0.0.1:1": true, "[::1]:1": true, "127.8.9.10:1": true, "0.0.0.0:1": false, "[::]:1": false, "192.0.2.7:1": false} {
		tcp, err := net.ResolveTCPAddr("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		if got := loopback(tcp); got != want {
			t.Errorf("loopback(%s) = %v, want %v", addr, got, want)
		}
	}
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

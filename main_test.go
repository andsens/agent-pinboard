package main

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

// The detached core must serve, where one that got the flag again detaches again. Docopt takes an unambiguous start
// of a long option for the option.
func TestDetachedCoreServes(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, flag := range []string{"--detach", "--det"} {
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

func TestParseArgs(t *testing.T) {
	for _, c := range []struct {
		argv string
		want args
	}{
		{"serve", args{Listen: "127.0.0.1:0"}},
		{"serve --listen [::1]:48790 --state /tmp/s --detach", args{"[::1]:48790", "/tmp/s", true}},
		{"serve --detach --state=s --listen=:1", args{":1", "s", true}},
	} {
		got, help, err := parseArgs(strings.Fields(c.argv))
		if err != nil || help || got != c.want {
			t.Errorf("%q: %+v, help %v, err %v, want %+v", c.argv, got, help, err, c.want)
		}
	}
	for _, argv := range []string{"-h", "--help", "serve --help"} {
		if _, help, err := parseArgs(strings.Fields(argv)); !help || err != nil {
			t.Errorf("%q: help %v, err %v, want help", argv, help, err)
		}
	}
	for _, argv := range []string{"", "bogus", "serve extra", "serve --listen", "serve --detach=true", "serve --port 1", "--detach"} {
		if _, help, err := parseArgs(strings.Fields(argv)); help || err == nil {
			t.Errorf("%q: help %v, err %v, want an error", argv, help, err)
		}
	}
}

// The exit codes: 0 with the usage text on stdout for help, 2 with it on stderr for a command line it doesn't allow.
func TestUsageExitCodes(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for argv, want := range map[string]int{"--help": 0, "": 2, "serve --detach=true": 2} {
		cmd := exec.Command(exe, strings.Fields(argv)...)
		cmd.Env = append(os.Environ(), "PINBOARD_TEST_MAIN=1")
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		cmd.Run()
		wantOut, wantErr := usage, ""
		if want != 0 {
			wantOut, wantErr = "", usage
		}
		if cmd.ProcessState.ExitCode() != want || stdout.String() != wantOut || stderr.String() != wantErr {
			t.Errorf("%q: exit %d, stdout %q, stderr %q", argv, cmd.ProcessState.ExitCode(), stdout.String(), stderr.String())
		}
	}
}

func TestStateDirByOS(t *testing.T) {
	dir := func(d string) func() (string, error) { return func() (string, error) { return d, nil } }
	none := func() (string, error) { return "", os.ErrNotExist }
	for _, c := range []struct{ goos, xdg, want string }{
		{"windows", "xdg", filepath.Join("cache", "pinboard")},
		{"darwin", "xdg", filepath.Join("config", "pinboard")},
		{"linux", "xdg", filepath.Join("xdg", "pinboard")},
		{"linux", "", filepath.Join("home", ".local", "state", "pinboard")},
		{"freebsd", "", filepath.Join("home", ".local", "state", "pinboard")},
	} {
		got, err := stateDir(c.goos, c.xdg, dir("cache"), dir("config"), dir("home"))
		if err != nil || got != c.want {
			t.Errorf("%s with XDG_STATE_HOME %q: %q, %v, want %q", c.goos, c.xdg, got, err, c.want)
		}
	}
	for _, goos := range []string{"windows", "darwin", "linux"} {
		if got, err := stateDir(goos, "", none, none, none); err == nil {
			t.Errorf("%s without a directory of the user: %q, want an error", goos, got)
		}
	}
}

// The directory on the system the test runs on, from the environment the standard library reads there
func TestDefaultStateHere(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_STATE_HOME", "")
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg-config"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	want := filepath.Join(home, ".local", "state", "pinboard")
	switch runtime.GOOS {
	case "windows":
		want = filepath.Join(home, "AppData", "Local", "pinboard")
	case "darwin":
		want = filepath.Join(home, "Library", "Application Support", "pinboard")
	}
	if got, err := defaultState(); err != nil || got != want {
		t.Errorf("defaultState() = %q, %v, want %q", got, err, want)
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

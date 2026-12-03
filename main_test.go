package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/andsens/pinboard/internal/server"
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
		{"serve --listen [::1]:48790 --state /tmp/s --detach", args{Listen: "[::1]:48790", State: "/tmp/s", Detach: true}},
		{"serve --detach --state=s --listen=:1", args{Listen: ":1", State: "s", Detach: true}},
		{"stop", args{Listen: "127.0.0.1:0", Stop: true}},
		{"stop --state /tmp/s", args{Listen: "127.0.0.1:0", State: "/tmp/s", Stop: true}},
		{"--version", args{Listen: "127.0.0.1:0", Version: true}},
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
	for _, argv := range []string{"", "bogus", "serve extra", "serve --listen", "serve --detach=true", "serve --port 1", "--detach", "stop --listen :1", "stop --detach", "serve --version", "--version --listen :1"} {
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
	for argv, want := range map[string]int{"--help": 0, "--version": 0, "": 2, "serve --detach=true": 2} {
		cmd := exec.Command(exe, strings.Fields(argv)...)
		cmd.Env = append(os.Environ(), "PINBOARD_TEST_MAIN=1")
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		cmd.Run()
		wantOut, wantErr := usage, ""
		if want != 0 {
			wantOut, wantErr = "", usage
		}
		if argv == "--version" {
			wantOut = server.BuildVersion() + "\n"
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

// testCore is the test binary running as a core
type testCore struct {
	cmd    *exec.Cmd
	line   chan string
	stderr bytes.Buffer
	exited chan error
}

// startCore runs a core on listen and state. It is killed with the test.
func startCore(t *testing.T, listen, state string) *testCore {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	c := &testCore{cmd: exec.Command(exe, "serve", "--listen", listen, "--state", state), line: make(chan string, 1), exited: make(chan error, 1)}
	c.cmd.Env = append(os.Environ(), "PINBOARD_TEST_MAIN=1")
	c.cmd.Stderr = &c.stderr
	stdout, err := c.cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() {
		line, _ := bufio.NewReader(stdout).ReadString('\n')
		c.line <- line
		c.exited <- c.cmd.Wait()
		close(c.exited)
	}()
	// gone before the state directory is removed: on Windows the lock file can't be deleted while a core has it
	t.Cleanup(c.kill)
	return c
}

// kill ends the core and waits for it.
func (c *testCore) kill() {
	c.cmd.Process.Kill()
	for range c.exited {
	}
}

// url waits for the core to listen.
func (c *testCore) url(t *testing.T) string {
	t.Helper()
	select {
	case line := <-c.line:
		url, ok := strings.CutPrefix(strings.TrimSpace(line), "listening ")
		if !ok {
			t.Fatalf("first line %q, want listening <url>", line)
		}
		return url
	case <-time.After(10 * time.Second):
		t.Fatal("the core printed no listening line")
		return ""
	}
}

// exits waits for the core to end with exit code 0 and the one line about it.
func (c *testCore) exits(t *testing.T, within time.Duration) {
	t.Helper()
	select {
	case err := <-c.exited:
		if err != nil || !strings.Contains(c.stderr.String(), "pinboard: exiting on request\n") {
			t.Errorf("the core ended with %v and stderr %q, want exit code 0 and the line about the exit", err, c.stderr.String())
		}
	case <-time.After(within):
		t.Fatalf("the core still runs %s after the exit was accepted", within)
	}
}

func post(t *testing.T, url, body string) (int, string) {
	t.Helper()
	res, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(out)
}

const pinCall = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pin_status","arguments":{"summary":"kept"}}}`

// runCore runs the test binary with a command line that ends by itself.
func runCore(t *testing.T, argv ...string) (int, string) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	// killed when it serves on instead of ending
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, argv...)
	cmd.Env = append(os.Environ(), "PINBOARD_TEST_MAIN=1")
	out, _ := cmd.CombinedOutput()
	return cmd.ProcessState.ExitCode(), string(out)
}

func readCore(t *testing.T, state string) coreFile {
	t.Helper()
	c, ok := readCoreFile(state)
	if !ok {
		b, err := os.ReadFile(filepath.Join(state, "core.json"))
		t.Fatalf("core.json: %q, %v", b, err)
	}
	return c
}

func TestSecondCoreOnAServedStateExitsAtOnce(t *testing.T) {
	state := t.TempDir()
	core := startCore(t, "127.0.0.1:0", state)
	url := core.url(t)
	started := time.Now()
	code, out := runCore(t, "serve", "--listen", "127.0.0.1:0", "--state", state)
	want := fmt.Sprintf("pinboard: %s is served by the core at %s (pid %d, version %s)\n", state, url, core.cmd.Process.Pid, server.BuildVersion())
	if code != 1 || out != want {
		t.Errorf("exit code %d, %q, want 1 and %q", code, out, want)
	}
	// the lock of a core that doesn't answer is tried for 5 seconds
	if d := time.Since(started); d > 3*time.Second {
		t.Errorf("the second core took %s to give up", d)
	}
	if got := readCore(t, state); got.URL != url {
		t.Errorf("core.json names %s after the second core, want %s", got.URL, url)
	}
}

// The core that exits finishes a request while the next one waits for the lock, then reads what that request wrote.
func TestExitHandsStateAndPortToTheNextCore(t *testing.T) {
	state := t.TempDir()
	old := startCore(t, "127.0.0.1:0", state)
	url := old.url(t)
	addr := strings.TrimPrefix(url, "http://")
	stream, err := http.Get(url + "/api/events")
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "POST /mcp?agent=ag HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s", addr, len(pinCall), pinCall[:20])
	// the core has the headers before it is told to exit
	time.Sleep(300 * time.Millisecond)
	if code, out := post(t, url+"/api/exit", `{"version":"9.9.9"}`); code != 409 || !strings.Contains(out, `"name":"pinboard"`) {
		t.Fatalf("exit for another version: %d %s", code, out)
	}
	if code, out := post(t, url+"/api/exit", `{"version":"`+server.BuildVersion()+`"}`); code != 202 || !strings.Contains(out, `"name":"pinboard"`) {
		t.Fatalf("exit: %d %s", code, out)
	}
	ended := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, stream.Body)
		ended <- err
	}()
	select {
	case err := <-ended:
		if err != nil {
			t.Errorf("the event stream broke off: %v, want a clean end", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the event stream stayed open after the exit was accepted")
	}
	if c, err := net.Dial("tcp", addr); err == nil {
		c.Close()
		t.Fatal("the core still takes connections after the exit was accepted")
	}
	next := startCore(t, "127.0.0.1:0", state)
	select {
	case line := <-next.line:
		t.Fatalf("the next core didn't wait for the one that exits: %q, stderr %q", line, next.stderr.String())
	case err := <-old.exited:
		t.Fatalf("the core ended (%v) with a request in flight", err)
	case <-time.After(500 * time.Millisecond):
	}
	fmt.Fprint(conn, pinCall[20:])
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("the request in flight got no answer: %v", err)
	}
	out, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || !strings.Contains(string(out), `"board"`) {
		t.Fatalf("the request in flight: %s %s", res.Status, out)
	}
	old.exits(t, 2*time.Second)
	served := next.url(t)
	if served != url {
		t.Errorf("the next core listens on %s, want the %s of the one before", served, url)
	}
	res, err = http.Get(served + "/api/boards")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if out, _ := io.ReadAll(res.Body); !strings.Contains(string(out), `"pins":1`) {
		t.Errorf("boards of the next core: %s, want the board pinned as the first one exited", out)
	}
}

func TestKilledCoreLeavesLockAndPort(t *testing.T) {
	state := t.TempDir()
	core := startCore(t, "127.0.0.1:0", state)
	url := core.url(t)
	core.kill()
	started := time.Now()
	core = startCore(t, "127.0.0.1:0", state)
	if got := core.url(t); got != url {
		t.Errorf("the core after a kill listens on %s, want %s again", got, url)
	}
	if d := time.Since(started); d > 3*time.Second {
		t.Errorf("the core after a kill took %s to listen: it waited for a lock nobody holds", d)
	}
	core.kill()
	// another program has the port now
	held, err := net.Listen("tcp", strings.TrimPrefix(url, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	core = startCore(t, "127.0.0.1:0", state)
	moved := core.url(t)
	if moved == url {
		t.Fatalf("the core listens on %s, which another program holds", moved)
	}
	if got := readCore(t, state); got.URL != moved || got.PID != core.cmd.Process.Pid || got.Version != server.BuildVersion() {
		t.Errorf("core.json holds %+v, want %s, pid %d, version %s", got, moved, core.cmd.Process.Pid, server.BuildVersion())
	}
}

// A port given with --listen is the port, whatever core.json names.
func TestFixedPortIgnoresCoreFile(t *testing.T) {
	state := t.TempDir()
	core := startCore(t, "127.0.0.1:0", state)
	first := core.url(t)
	core.kill()
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := free.Addr().String()
	free.Close()
	core = startCore(t, addr, state)
	if got := core.url(t); got != "http://"+addr || got == first {
		t.Errorf("the core listens on %s, want %s", got, addr)
	}
}

func TestStopEndsADetachedCore(t *testing.T) {
	t.Setenv("PINBOARD_TEST_MAIN", "1")
	state := t.TempDir()
	line, pid, err := detach(state, []string{"serve", "--listen", "127.0.0.1:0", "--state", state})
	if err != nil {
		t.Fatal(err)
	}
	if p, err := os.FindProcess(pid); err == nil {
		t.Cleanup(func() { p.Kill() })
	}
	url := strings.TrimPrefix(line, "listening ")
	if got := readCore(t, state); got.URL != url || got.PID != pid || got.Version != server.BuildVersion() {
		t.Errorf("core.json holds %+v as detach returns, want %s, pid %d, version %s", got, url, pid, server.BuildVersion())
	}
	want := fmt.Sprintf("pinboard %s at %s exits (pid %d, state %s)\n", server.BuildVersion(), url, pid, state)
	if code, out := runCore(t, "stop", "--state", state); code != 0 || out != want {
		t.Fatalf("stop: exit code %d, %q, want 0 and %q", code, out, want)
	}
	logged := func() bool {
		b, _ := os.ReadFile(filepath.Join(state, "core.log"))
		return strings.Contains(string(b), "pinboard: exiting on request\n")
	}
	for deadline := time.Now().Add(3 * time.Second); !logged(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("core.log has no line about the exit")
		}
	}
	// core.json stays, with no core behind it
	if code, out := runCore(t, "stop", "--state", state); code != 1 || out != "pinboard: no core serves "+state+"\n" {
		t.Errorf("stop after the core ended: exit code %d, %q", code, out)
	}
	if code, out := runCore(t, "stop", "--state", t.TempDir()); code != 1 || !strings.Contains(out, "pinboard: no core serves ") {
		t.Errorf("stop of a directory no core served: exit code %d, %q", code, out)
	}
}

// What core.json names is asked to exit only when it is the core that wrote the file: its health has the ID of the
// file, whatever state it reports, or neither has an ID and health reports the directory.
func TestStopLeavesOtherHoldersOfThePort(t *testing.T) {
	for _, c := range []struct{ what, name, fileID, healthID, healthState string }{
		{"another program", "other", "one", "one", ""},
		{"another program without an ID", "other", "", "", ""},
		{"a core with another ID", "pinboard", "one", "two", ""},
		{"a core with an ID and a core.json without", "pinboard", "", "two", ""},
		{"a core without an ID and a core.json with one", "pinboard", "one", "", ""},
		{"a core without an ID of another directory", "pinboard", "", "", t.TempDir()},
	} {
		state := t.TempDir()
		if c.healthState == "" {
			c.healthState = state
		}
		asked := make(chan string, 4)
		other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/health" {
				asked <- r.Method + " " + r.URL.Path
			}
			health := map[string]string{"name": c.name, "version": "1.0.0", "state": c.healthState}
			if c.healthID != "" {
				health["id"] = c.healthID
			}
			json.NewEncoder(w).Encode(health)
		}))
		defer other.Close()
		if err := writeCoreFile(state, coreFile{other.URL, 1, "1.0.0", c.fileID}); err != nil {
			t.Fatal(err)
		}
		if code, out := runCore(t, "stop", "--state", state); code != 1 || out != "pinboard: no core serves "+state+"\n" {
			t.Errorf("stop with %s on the port: exit code %d, %q", c.what, code, out)
		}
		select {
		case req := <-asked:
			t.Errorf("stop with %s on the port sent it %s", c.what, req)
		default:
		}
	}
}

// The port of a stale core.json belongs to the core of another directory now: that core is not the core of this
// directory and stays.
func TestStopLeavesTheCoreOfAnotherState(t *testing.T) {
	other := startCore(t, "127.0.0.1:0", t.TempDir())
	url := other.url(t)
	state := t.TempDir()
	if err := writeCoreFile(state, coreFile{url, 1, server.BuildVersion(), "stale"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := liveCore(state); ok {
		t.Errorf("the core of another directory at %s counts as the core of %s", url, state)
	}
	if code, out := runCore(t, "stop", "--state", state); code != 1 || out != "pinboard: no core serves "+state+"\n" {
		t.Errorf("stop: exit code %d, %q", code, out)
	}
	if code, out := post(t, url+"/api/exit", `{"id":"stale"}`); code != 409 {
		t.Errorf("exit with the ID of another core: %d %s, want 409", code, out)
	}
	select {
	case err := <-other.exited:
		t.Fatalf("the core of the other directory ended (%v)", err)
	case <-time.After(300 * time.Millisecond):
	}
}

// stop names the ID it probed, so a core that took the port after the probe stays.
func TestStopNamesTheIDOfTheCore(t *testing.T) {
	state := t.TempDir()
	bodies := make(chan string, 1)
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/exit" {
			b, _ := io.ReadAll(r.Body)
			bodies <- string(b)
			w.WriteHeader(http.StatusConflict)
		}
		json.NewEncoder(w).Encode(map[string]string{"name": "pinboard", "version": "1.0.0", "id": "one"})
	}))
	defer core.Close()
	if err := writeCoreFile(state, coreFile{core.URL, 1, "1.0.0", "one"}); err != nil {
		t.Fatal(err)
	}
	// 409: the core on the port is another one by now
	if code, out := runCore(t, "stop", "--state", state); code != 1 || out != "pinboard: no core serves "+state+"\n" {
		t.Errorf("stop: exit code %d, %q", code, out)
	}
	select {
	case body := <-bodies:
		if body != `{"id":"one"}` {
			t.Errorf("stop posted %q, want the ID of core.json", body)
		}
	default:
		t.Error("stop posted no exit")
	}
}

// oldCore stands in for a core of a build before the IDs, serving state: health has no id, the exit takes a version
// and refuses a body with any other field, and core.json has no id. The bodies of the exits it got arrive on exits.
func oldCore(t *testing.T, state string) (url string, exits chan string) {
	t.Helper()
	exits = make(chan string, 4)
	health := map[string]string{"name": "pinboard", "version": "0.3.0-old", "state": state}
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/exit" {
			b, _ := io.ReadAll(r.Body)
			exits <- string(b)
			var body struct {
				Version string `json:"version"`
			}
			d := json.NewDecoder(bytes.NewReader(b))
			d.DisallowUnknownFields()
			if err := d.Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
			} else if body.Version != health["version"] {
				w.WriteHeader(http.StatusConflict)
			} else {
				w.WriteHeader(http.StatusAccepted)
			}
		}
		json.NewEncoder(w).Encode(health)
	}))
	t.Cleanup(core.Close)
	file := fmt.Sprintf(`{"url":%q,"pid":4242,"version":"0.3.0-old"}`+"\n", core.URL)
	if err := os.WriteFile(filepath.Join(state, "core.json"), []byte(file), 0o600); err != nil {
		t.Fatal(err)
	}
	return core.URL, exits
}

// A core of a build before the IDs is stopped with the version it reports.
func TestStopOfACoreWithoutAnID(t *testing.T) {
	state := t.TempDir()
	url, exits := oldCore(t, state)
	want := fmt.Sprintf("pinboard 0.3.0-old at %s exits (pid 4242, state %s)\n", url, state)
	if code, out := runCore(t, "stop", "--state", state); code != 0 || out != want {
		t.Errorf("stop: exit code %d, %q, want 0 and %q", code, out, want)
	}
	select {
	case body := <-exits:
		if body != `{"version":"0.3.0-old"}` {
			t.Errorf("stop posted %q, want the version of the core", body)
		}
	default:
		t.Error("stop posted no exit")
	}
}

// A second core names the core without an ID that holds the lock, as soon as that one answers.
func TestSecondCoreNamesACoreWithoutAnID(t *testing.T) {
	state := t.TempDir()
	startCore(t, "127.0.0.1:0", state).url(t) // holds the lock
	url, _ := oldCore(t, state)
	started := time.Now()
	code, out := runCore(t, "serve", "--listen", "127.0.0.1:0", "--state", state)
	want := fmt.Sprintf("pinboard: %s is served by the core at %s (pid 4242, version 0.3.0-old)\n", state, url)
	if code != 1 || out != want {
		t.Errorf("exit code %d, %q, want 1 and %q", code, out, want)
	}
	if d := time.Since(started); d > 3*time.Second {
		t.Errorf("the second core took %s to give up", d)
	}
}

// The holder of the lock that isn't the core of core.json: the message has what the file names.
func TestLockMessageHasWhatCoreFileNames(t *testing.T) {
	state := t.TempDir()
	holder := startCore(t, "127.0.0.1:0", state)
	url := holder.url(t)
	for file, want := range map[string]string{
		fmt.Sprintf(`{"url":%q,"pid":7,"id":"another"}`, url): fmt.Sprintf("; core.json names %s (pid 7)", url),
		fmt.Sprintf(`{"url":%q}`, url):                        "; core.json names " + url,
		`{"pid":7}`:                                           "",
		"":                                                    "",
	} {
		if err := os.WriteFile(filepath.Join(state, "core.json"), []byte(file), 0o600); err != nil {
			t.Fatal(err)
		}
		want = state + " is locked by another core, which doesn't answer" + want
		if err := lockWait(state, 300*time.Millisecond); err == nil || err.Error() != want {
			t.Errorf("core.json %q: %v, want %q", file, err, want)
		}
	}
}

func getHealth(t *testing.T, url string) (h struct{ Name, Version, State, ID string }) {
	t.Helper()
	res, err := http.Get(url + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if err := json.NewDecoder(res.Body).Decode(&h); err != nil {
		t.Fatal(err)
	}
	return h
}

// core.json and health name the same ID, and each core has its own.
func TestCoreFileAndHealthShareAnID(t *testing.T) {
	state := t.TempDir()
	core := startCore(t, "127.0.0.1:0", state)
	first := getHealth(t, core.url(t)).ID
	if got := readCore(t, state).ID; got == "" || got != first {
		t.Errorf("core.json has the ID %q, health %q, want one ID in both", got, first)
	}
	core.kill()
	core = startCore(t, "127.0.0.1:0", state)
	second := getHealth(t, core.url(t)).ID
	if got := readCore(t, state).ID; got != second || second == first {
		t.Errorf("the next core: core.json has the ID %q, health %q, the core before had %q", got, second, first)
	}
}

// The core of a directory is recognised under every spelling of the directory, by a second serve and by stop.
func TestStateSpelledAnotherWay(t *testing.T) {
	state := t.TempDir()
	core := startCore(t, "127.0.0.1:0", state)
	url := core.url(t)
	sep := string(filepath.Separator)
	spellings := []string{state + sep + "." + sep, filepath.Join(state, "..", filepath.Base(state)) + sep}
	if link := filepath.Join(t.TempDir(), "link"); os.Symlink(state, link) == nil {
		spellings = append(spellings, link)
	}
	for _, spelled := range spellings {
		started := time.Now()
		code, out := runCore(t, "serve", "--listen", "127.0.0.1:0", "--state", spelled)
		if code != 1 || !strings.Contains(out, " is served by the core at "+url+" ") {
			t.Errorf("serve --state %s: exit code %d, %q, want 1 and the core at %s", spelled, code, out, url)
		}
		if d := time.Since(started); d > 3*time.Second {
			t.Errorf("serve --state %s took %s to find the core", spelled, d)
		}
	}
	for _, spelled := range spellings {
		if code, out := runCore(t, "stop", "--state", spelled); code != 0 || !strings.Contains(out, " at "+url+" exits ") {
			t.Fatalf("stop --state %s: exit code %d, %q", spelled, code, out)
		}
		core.exits(t, 5*time.Second)
		core = startCore(t, "127.0.0.1:0", state)
		url = core.url(t)
	}
}

// A core on a wildcard address writes a loopback URL of the same family, which stop reaches on every system.
func TestWildcardListenWritesALoopbackURL(t *testing.T) {
	for listen, host := range map[string]string{"0.0.0.0:0": "127.0.0.1", "[::]:0": "[::1]"} {
		if ln, err := net.Listen("tcp", host+":0"); err != nil {
			t.Logf("%s: no such address here: %v", host, err)
			continue
		} else {
			ln.Close()
		}
		state := t.TempDir()
		core := startCore(t, listen, state)
		_, port, _ := net.SplitHostPort(strings.TrimPrefix(core.url(t), "http://"))
		want := "http://" + host + ":" + port
		if got := readCore(t, state).URL; got != want {
			t.Errorf("--listen %s: core.json names %s, want %s", listen, got, want)
		}
		if code, out := runCore(t, "stop", "--state", state); code != 0 || !strings.Contains(out, " at "+want+" exits ") {
			t.Errorf("--listen %s: stop: exit code %d, %q", listen, code, out)
		}
		core.exits(t, 5*time.Second)
	}
}

// A program that only has the lock file open holds no lock.
func TestOpenLockFileIsNoLock(t *testing.T) {
	state := t.TempDir()
	f, err := os.OpenFile(filepath.Join(state, "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	core := startCore(t, "127.0.0.1:0", state)
	select {
	case line := <-core.line:
		if !strings.HasPrefix(line, "listening ") {
			t.Errorf("the core printed %q, stderr %q, want it to listen", line, core.stderr.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the core printed no listening line")
	}
}

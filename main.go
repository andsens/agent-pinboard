// Command pinboard serves the boards agents pin to: the HTTP API and the MCP server.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/andsens/pinboard/internal/pinboard"
	"github.com/andsens/pinboard/internal/server"
	"github.com/docopt/docopt-go"
)

const usage = `pinboard - a board where agents pin what needs the user

Usage:
  pinboard serve [--listen <addr>] [--state <dir>] [--detach]
  pinboard stop [--state <dir>]
  pinboard --version
  pinboard -h | --help

Options:
  --listen <addr>  Address to listen on. Port 0 is the port the last core of
                   the state directory had, or a free port when that one is
                   taken. Another port that is taken is tried again for 5
                   seconds [default: 127.0.0.1:0].
  --state <dir>    State directory. Without it: %LOCALAPPDATA%\pinboard on
                   Windows, ~/Library/Application Support/pinboard on macOS,
                   elsewhere $XDG_STATE_HOME/pinboard, or
                   ~/.local/state/pinboard without that variable. One core
                   serves a directory at a time.
  --detach         Run the core as a process of its own that outlives the
                   caller (a new session; on Windows, no console), with its
                   output appended to core.log in the state directory; exit
                   once it listens, or with the end of the log when it fails.

serve prints "listening <url>" as its first line on stdout, with --detach too.
stop asks the core of the state directory to exit: it answers the requests it
has, then ends.
`

// args is the command line
type args struct {
	Listen  string
	State   string
	Detach  bool
	Stop    bool
	Version bool
}

// parseArgs reads argv (without the program name) by the usage text. help says the caller asked for the usage text;
// an error is a command line the usage text doesn't allow.
func parseArgs(argv []string) (a args, help bool, err error) {
	parser := docopt.Parser{HelpHandler: func(err error, _ string) { help = err == nil }}
	opts, err := parser.ParseArgs(usage, argv, "")
	if err != nil || help {
		return a, help, err
	}
	a.Listen, _ = opts.String("--listen")
	a.State, _ = opts.String("--state") // unset without the option
	a.Detach, _ = opts.Bool("--detach")
	a.Stop, _ = opts.Bool("stop")
	a.Version, _ = opts.Bool("--version")
	return a, false, nil
}

func main() {
	log.SetFlags(0)
	a, help, err := parseArgs(os.Args[1:])
	if help {
		fmt.Print(usage)
		return
	}
	if err != nil {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if a.Version {
		fmt.Println(server.BuildVersion())
		return
	}
	if a.State == "" {
		if a.State, err = defaultState(); err != nil {
			log.Fatalf("pinboard: no state directory: %v", err)
		}
	}
	// health reports the directory to callers with another working directory
	if a.State, err = filepath.Abs(a.State); err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	if a.Stop {
		msg, err := stop(a.State)
		if err != nil {
			log.Fatalf("pinboard: %v", err)
		}
		fmt.Println(msg)
		return
	}
	if a.Detach {
		line, _, err := detach(a.State, []string{"serve", "--listen", a.Listen, "--state", a.State})
		if err != nil {
			log.Fatalf("pinboard: %v", err)
		}
		fmt.Println(line)
		return
	}
	if err := os.MkdirAll(a.State, 0o700); err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	// The lock comes first: the core before this one has written all it will write
	if err := lockWait(a.State, lockRetry); err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	ln, err := listen(a.Listen, a.State)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	store, err := pinboard.Open(a.State)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	host, _, _ := net.SplitHostPort(a.Listen)
	id := rand.Text()
	if err := writeCoreFile(a.State, coreFile{"http://" + reachable(host, ln.Addr()), os.Getpid(), server.BuildVersion(), id}); err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	fmt.Printf("listening http://%s\n", ln.Addr())
	os.Stdout.Sync()
	if !loopback(ln.Addr()) {
		log.Printf("pinboard: listening on %s, which other machines can reach, and the core asks nobody who they are", ln.Addr())
	}
	srv := httpServer(nil)
	var once sync.Once
	stopped := make(chan error, 1)
	// exit closes the listener, then lets the requests in flight finish, for up to exitWait
	exit := func() {
		once.Do(func() {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), exitWait)
				defer cancel()
				stopped <- srv.Shutdown(ctx)
			}()
		})
	}
	core := server.New(store, host, a.State, id, exit)
	srv.Handler = core
	// Shutdown waits for every connection with a request, and an event stream never ends by itself
	srv.RegisterOnShutdown(core.CloseEvents)
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	if err := <-stopped; err != nil {
		log.Printf("pinboard: exiting on request, with requests still running after %s", exitWait)
		return
	}
	log.Print("pinboard: exiting on request")
}

// exitWait is how long requests in flight get to finish after POST /api/exit. It is less than the lockRetry a core
// that starts waits for the lock.
const exitWait = 3 * time.Second

const (
	// lockRetry is how long a core that starts tries a lock that is taken
	lockRetry = 5 * time.Second
	// portRetry is how long it tries a port that is taken
	portRetry = 5 * time.Second
	// probeWait is what a holder of the port that says nothing costs a probe
	probeWait = 2 * time.Second
)

// coreFile is core.json in the state directory: where the core that serves the directory listens, or the last one
// did. The core writes it and never removes it. ID is the random ID of that core, which its health repeats.
type coreFile struct {
	URL     string `json:"url"`
	PID     int    `json:"pid"`
	Version string `json:"version"`
	ID      string `json:"id"`
}

// reachable is addr as this machine connects to it: for a wildcard address the loopback address, since Windows
// connects to no wildcard address. host is the host of --listen, which names the family: Go listens on both for
// either wildcard and reports [::].
func reachable(host string, addr net.Addr) string {
	tcp, ok := addr.(*net.TCPAddr)
	if !ok || !tcp.IP.IsUnspecified() {
		return addr.String()
	}
	loop := "127.0.0.1"
	if ip := net.ParseIP(host); ip != nil && ip.To4() == nil {
		loop = "::1"
	}
	return net.JoinHostPort(loop, strconv.Itoa(tcp.Port))
}

func readCoreFile(state string) (c coreFile, ok bool) {
	data, err := os.ReadFile(filepath.Join(state, "core.json"))
	return c, err == nil && json.Unmarshal(data, &c) == nil && c.URL != ""
}

func writeCoreFile(state string, c coreFile) error {
	data, _ := json.Marshal(c)
	path := filepath.Join(state, "core.json")
	if err := os.WriteFile(path+".new", append(data, '\n'), 0o600); err != nil {
		return err
	}
	// Windows refuses the rename while another program has either file open (a reader of core.json, a scanner)
	err := os.Rename(path+".new", path)
	for range 10 {
		if err == nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
		err = os.Rename(path+".new", path)
	}
	return err
}

// probe is the client that asks a core of a core.json
var probe = http.Client{Timeout: probeWait}

// liveCore is the core that serves state by core.json, with the version it reports: the one whose health has the ID
// of the file. A core of a build before the IDs has none in either place and is the one whose health names state. A
// file without a core behind it, another program on the port and another core there all give ok false.
func liveCore(state string) (c coreFile, ok bool) {
	if c, ok = readCoreFile(state); !ok {
		return c, false
	}
	res, err := probe.Get(c.URL + "/api/health")
	if err != nil {
		return c, false
	}
	defer res.Body.Close()
	var health struct{ Name, Version, State, ID string }
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&health) != nil {
		return c, false
	}
	c.Version = health.Version
	return c, health.Name == "pinboard" && health.ID == c.ID && (c.ID != "" || health.State == state)
}

// lockWait takes the lock of the state directory, which the process then holds until it ends: one core serves a
// directory. A lock that is taken is tried again for up to wait (a core that exits finishes its requests first),
// unless the core that holds it answers.
func lockWait(state string, wait time.Duration) error {
	deadline := time.Now().Add(wait)
	for {
		held, err := lockState(filepath.Join(state, "lock"))
		if held || err != nil {
			return err
		}
		c, ok := liveCore(state)
		if ok {
			return fmt.Errorf("%s is served by the core at %s (pid %d, version %s)", state, c.URL, c.PID, c.Version)
		}
		if time.Now().After(deadline) {
			// the file may be of the core before the one with the lock
			named := ""
			if c.URL != "" {
				named = "; core.json names " + c.URL
				if c.PID != 0 {
					named += fmt.Sprintf(" (pid %d)", c.PID)
				}
			}
			return fmt.Errorf("%s is locked by another core, which doesn't answer%s", state, named)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// listen binds addr. With port 0 it tries the port of core.json first, so the URL of a state directory stays the
// same from one core to the next.
func listen(addr, state string) (net.Listener, error) {
	if host, port, _ := net.SplitHostPort(addr); port == "0" {
		if last, ok := readCoreFile(state); ok {
			if u, err := url.Parse(last.URL); err == nil && u.Port() != "" {
				if ln, err := net.Listen("tcp", net.JoinHostPort(host, u.Port())); err == nil {
					return ln, nil
				}
			}
		}
	}
	return listenRetry(addr, portRetry)
}

// stop asks the core that serves state to exit, whatever its version, and says what it stopped. The exit names the
// ID of the core, so a core that took the port since the probe stays. A core without an ID takes its version.
func stop(state string) (string, error) {
	c, ok := liveCore(state)
	if !ok {
		return "", fmt.Errorf("no core serves %s", state)
	}
	body, _ := json.Marshal(map[string]string{"id": c.ID})
	if c.ID == "" {
		body, _ = json.Marshal(map[string]string{"version": c.Version})
	}
	res, err := probe.Post(c.URL+"/api/exit", "application/json", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	res.Body.Close()
	if res.StatusCode == http.StatusConflict {
		return "", fmt.Errorf("no core serves %s", state)
	}
	if res.StatusCode != http.StatusAccepted {
		return "", fmt.Errorf("the core at %s refused to exit: %s", c.URL, res.Status)
	}
	return fmt.Sprintf("pinboard %s at %s exits (pid %d, state %s)", c.Version, c.URL, c.PID, state), nil
}

// headerTimeout is how long a client gets to send its request headers
const headerTimeout = 5 * time.Second

// httpServer drops connections that send no request. It has no read or write timeout: those would end the event stream.
func httpServer(h http.Handler) *http.Server {
	return &http.Server{Handler: h, ReadHeaderTimeout: headerTimeout, IdleTimeout: 2 * time.Minute}
}

// loopback says whether only this machine reaches addr.
func loopback(addr net.Addr) bool {
	tcp, ok := addr.(*net.TCPAddr)
	return ok && tcp.IP.IsLoopback()
}

// listenRetry listens on addr, trying again for up to wait while the address is in use, so a core that starts while
// the previous one still stops gets the same port.
func listenRetry(addr string, wait time.Duration) (net.Listener, error) {
	deadline := time.Now().Add(wait)
	for {
		ln, err := net.Listen("tcp", addr)
		if err == nil {
			return ln, nil
		}
		if !addrInUse(err) {
			return nil, err
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("%s is taken by another program (address already in use); stop it or listen elsewhere with --listen", addr)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// defaultState is the state directory without --state.
func defaultState() (string, error) {
	return stateDir(runtime.GOOS, os.Getenv("XDG_STATE_HOME"), os.UserCacheDir, os.UserConfigDir, os.UserHomeDir)
}

// stateDir is the state directory by the convention of goos, from the directories of the user there: cache is
// %LOCALAPPDATA% on Windows, config is ~/Library/Application Support on macOS.
func stateDir(goos, xdgState string, cache, config, home func() (string, error)) (string, error) {
	var dir string
	var err error
	switch {
	case goos == "windows":
		dir, err = cache()
	case goos == "darwin":
		dir, err = config()
	case xdgState != "":
		dir = xdgState
	default:
		dir, err = home()
		dir = filepath.Join(dir, ".local", "state")
	}
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "pinboard"), nil
}

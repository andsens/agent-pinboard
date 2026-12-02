// Command pinboard serves the boards agents pin to: the HTTP API and the MCP server.
package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/andsens/pinboard/internal/pinboard"
	"github.com/andsens/pinboard/internal/server"
	"github.com/docopt/docopt-go"
)

const usage = `pinboard - a board where agents pin what needs the user

Usage:
  pinboard serve [--listen <addr>] [--state <dir>] [--detach]
  pinboard -h | --help

Options:
  --listen <addr>  Address to listen on; port 0 is a free port. A port that is
                   taken is tried again for 5 seconds (a core that is stopping
                   may still hold it) [default: 127.0.0.1:0].
  --state <dir>    State directory. Without it: %LOCALAPPDATA%\pinboard on
                   Windows, ~/Library/Application Support/pinboard on macOS,
                   elsewhere $XDG_STATE_HOME/pinboard, or
                   ~/.local/state/pinboard without that variable.
  --detach         Run the core as a process of its own that outlives the
                   caller (a new session; on Windows, no console), with its
                   output appended to core.log in the state directory; exit
                   once it listens, or with the end of the log when it fails.

serve prints "listening <url>" as its first line on stdout, with --detach too.
`

// args is the command line of serve
type args struct {
	Listen string
	State  string
	Detach bool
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
	if a.State == "" {
		if a.State, err = defaultState(); err != nil {
			log.Fatalf("pinboard: no state directory: %v", err)
		}
	}
	if a.Detach {
		line, _, err := detach(a.State, []string{"serve", "--listen", a.Listen, "--state", a.State})
		if err != nil {
			log.Fatalf("pinboard: %v", err)
		}
		fmt.Println(line)
		return
	}
	store, err := pinboard.Open(a.State)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	ln, err := listenRetry(a.Listen, 5*time.Second)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	fmt.Printf("listening http://%s\n", ln.Addr())
	os.Stdout.Sync()
	if !loopback(ln.Addr()) {
		log.Printf("pinboard: listening on %s, which other machines can reach, and the core asks nobody who they are", ln.Addr())
	}
	host, _, _ := net.SplitHostPort(a.Listen)
	log.Fatal(httpServer(server.New(store, host)).Serve(ln))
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

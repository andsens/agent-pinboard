// Command pinboard serves the boards agents pin to: the HTTP API and the MCP server.
package main

import (
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/andsens/pinboard/internal/pinboard"
	"github.com/andsens/pinboard/internal/server"
)

const usage = `pinboard - a board where agents pin what needs the user

Usage:
  pinboard serve [--listen <addr>] [--state <dir>] [--detach]
  pinboard -h | --help

Options:
  --listen <addr>  Address to listen on [default: 127.0.0.1:0, a free port].
                   A port that is taken is tried again for 5 seconds (a core
                   that is stopping may still hold it).
  --state <dir>    State directory [default: $XDG_STATE_HOME/pinboard].
  --detach         Run the core as a process of its own that outlives the
                   caller (a new session; on Windows, no console), with its
                   output appended to core.log in the state directory; exit
                   once it listens, or with the end of the log when it fails.

serve prints "listening <url>" as its first line on stdout, with --detach too.
`

func main() {
	log.SetFlags(0)
	if len(os.Args) < 2 || os.Args[1] != "serve" {
		if len(os.Args) >= 2 && (os.Args[1] == "-h" || os.Args[1] == "--help") {
			fmt.Print(usage)
			return
		}
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	fs.Usage = func() { fmt.Fprint(os.Stderr, usage) }
	listen := fs.String("listen", "127.0.0.1:0", "")
	state := fs.String("state", "", "")
	detached := fs.Bool("detach", false, "")
	fs.Parse(os.Args[2:])
	if fs.NArg() > 0 {
		fs.Usage()
		os.Exit(2)
	}
	if *state == "" {
		*state = defaultState()
		if err := moveOldState(*state); err != nil {
			log.Printf("pinboard: %v", err)
		}
	}
	if *detached {
		line, _, err := detach(*state, []string{"serve", "--listen", *listen, "--state", *state})
		if err != nil {
			log.Fatalf("pinboard: %v", err)
		}
		fmt.Println(line)
		return
	}
	store, err := pinboard.Open(*state)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	ln, err := listenRetry(*listen, 5*time.Second)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	fmt.Printf("listening http://%s\n", ln.Addr())
	os.Stdout.Sync()
	if !loopback(ln.Addr()) {
		log.Printf("pinboard: listening on %s, which other machines can reach, and the core asks nobody who they are", ln.Addr())
	}
	host, _, _ := net.SplitHostPort(*listen)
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

// moveOldState renames the state directory of the time the core was called agent-pinboard, the sibling
// agent-pinboard of dir, to dir when dir doesn't exist yet.
func moveOldState(dir string) error {
	if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
		return nil
	}
	old := filepath.Join(filepath.Dir(dir), "agent-pinboard")
	if _, err := os.Lstat(old); err != nil {
		return nil
	}
	if err := os.Rename(old, dir); err != nil {
		return fmt.Errorf("moving the state directory %s to %s: %w", old, dir, err)
	}
	log.Printf("pinboard: moved the state directory %s to %s", old, dir)
	return nil
}

func defaultState() string {
	if d := os.Getenv("XDG_STATE_HOME"); d != "" {
		return filepath.Join(d, "pinboard")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatalf("pinboard: no state directory: %v", err)
	}
	return filepath.Join(home, ".local", "state", "pinboard")
}

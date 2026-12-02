// Command pinboard serves the boards agents pin to: the view, the HTTP API and the MCP server.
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
	"strings"
	"time"

	"github.com/andsens/pinboard/internal/pinboard"
	"github.com/andsens/pinboard/internal/server"
)

const usage = `pinboard - a board where agents pin what needs the user

Usage:
  pinboard serve [--listen <addr>]... [--public-url <url>] [--state <dir>]
                       [--web <dir> | --dev <web-dir>] [--detach]
  pinboard -h | --help

Options:
  --listen <addr>     Address to listen on [default: 127.0.0.1:0, a free port].
                      A port that is taken is tried again for 5 seconds (a core
                      that is stopping may still hold it). Repeat it to listen
                      on more addresses: the first is the one serve prints.
  --public-url <url>  The URL of the core in links meant for the user, such as
                      the board link in the MCP instructions [default: the
                      address the agent reached the core on]. Its origin is
                      allowed, as is that of every further --listen address.
  --state <dir>       State directory [default: $XDG_STATE_HOME/pinboard].
  --web <dir>         Directory of the built view [default:
                      ../share/pinboard/web beside the binary, else
                      web/dist in the working directory].
  --dev <web-dir>     Dev mode: serve <web-dir>/dist, rebuild it with npm run
                      build on every change under <web-dir>/src or
                      <web-dir>/static, and send event: reload to open views
                      after each rebuild.
  --detach            Run the core as a process of its own that outlives the
                      caller (a new session; on Windows, no console), with its
                      output appended to core.log in the state directory; exit
                      once it listens, or with the end of the log when it fails.

serve prints.
  --public-url <url>  The URL of the core in links meant for the user, such as
                   the board link in the MCP instructions [default: the
                   address the agent reached the core on]. Its origin is
                   allowed, as is that of every further --listen address.
  --state <dir>    State directory [default: $XDG_STATE_HOME/pinboard].
  --web <dir>      Directory of the built view [default: ../share/pinboard/web
                   beside the binary, else web/dist in the working directory].
  --dev <web-dir>  Dev mode: serve <web-dir>/dist, rebuild it with npm run build
                   on every change under <web-dir>/src or <web-dir>/static, and
                   send event: reload to open views after each rebuild.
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
	var listen addrs
	fs.Var(&listen, "listen", "")
	public := fs.String("public-url", "", "")
	state := fs.String("state", "", "")
	web := fs.String("web", "", "")
	devDir := fs.String("dev", "", "")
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
	if *web != "" && *devDir != "" {
		fs.Usage()
		os.Exit(2)
	}
	if *detached {
		var args []string
		for _, a := range os.Args[1:] {
			if a != "--detach" && a != "-detach" {
				args = append(args, a)
			}
		}
		line, _, err := detach(*state, args)
		if err != nil {
			log.Fatalf("pinboard: %v", err)
		}
		fmt.Println(line)
		return
	}
	var dev *server.Dev
	if *devDir != "" {
		d := server.NewDev(*devDir)
		dev = &d
		*web = d.Dist()
	} else if *web == "" {
		*web = defaultWeb()
	}
	store, err := pinboard.Open(*state)
	if err != nil {
		log.Fatalf("pinboard: %v", err)
	}
	if len(listen) == 0 {
		listen = addrs{"127.0.0.1:0"}
	}
	var lns []net.Listener
	for _, addr := range listen {
		ln, err := listenRetry(addr, 5*time.Second)
		if err != nil {
			log.Fatalf("pinboard: %v", err)
		}
		lns = append(lns, ln)
	}
	srv := server.New(store, *web)
	for _, ln := range lns[1:] {
		if a, ok := ln.Addr().(*net.TCPAddr); ok && !a.IP.IsUnspecified() {
			srv.AllowOrigin("http://" + ln.Addr().String())
		}
	}
	if *public != "" {
		srv.SetPublic(*public)
	}
	if dev != nil {
		srv.EnableDev()
		if err := dev.Watch(srv.Reload); err != nil {
			log.Fatalf("pinboard: %v", err)
		}
	}
	fmt.Printf("listening http://%s\n", lns[0].Addr())
	os.Stdout.Sync()
	for _, ln := range lns[1:] {
		go func() { log.Fatal(http.Serve(ln, srv)) }()
	}
	log.Fatal(http.Serve(lns[0], srv))
}

// addrs collects the values of a flag given more than once
type addrs []string

func (a *addrs) String() string     { return strings.Join(*a, ",") }
func (a *addrs) Set(v string) error { *a = append(*a, v); return nil }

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

// defaultWeb finds the built view: shipped beside the binary (Nix), else web/dist of a checkout; "" for none
func defaultWeb() string {
	var dirs []string
	if exe, err := os.Executable(); err == nil {
		if exe, err = filepath.EvalSymlinks(exe); err == nil {
			dirs = append(dirs, filepath.Join(filepath.Dir(exe), "..", "share", "pinboard", "web"))
		}
	}
	dirs = append(dirs, filepath.Join("web", "dist"))
	for _, d := range dirs {
		if st, err := os.Stat(filepath.Join(d, "index.html")); err == nil && !st.IsDir() {
			abs, _ := filepath.Abs(d)
			return abs
		}
	}
	return ""
}

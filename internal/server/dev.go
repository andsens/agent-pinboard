package server

// Dev mode of docs/contracts.md section 7: the view served from <web-dir>/dist on disk, rebuilt on every change under
// <web-dir>/src or <web-dir>/static, and `event: reload` sent to the open views after each rebuild that succeeded.

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Dev says how dev mode builds and watches the view.
type Dev struct {
	WebDir string        // the view sources: src/ and static/ are watched, dist/ is served
	Build  []string      // run in WebDir; by default npm run --silent build
	Poll   time.Duration // how often the sources are looked at
}

func NewDev(webDir string) Dev {
	return Dev{WebDir: webDir, Build: []string{"npm", "run", "--silent", "build"}, Poll: 200 * time.Millisecond}
}

func (d Dev) Dist() string { return filepath.Join(d.WebDir, "dist") }

// RunBuild runs the build once. Its output goes to stderr: stdout carries only the listening line.
func (d Dev) RunBuild() error {
	if len(d.Build) == 0 {
		return fmt.Errorf("empty build command")
	}
	cmd := exec.Command(d.Build[0], d.Build[1:]...)
	cmd.Dir = d.WebDir
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s in %s: %w", strings.Join(d.Build, " "), d.WebDir, err)
	}
	return nil
}

// Watch builds once now, then polls the sources in a goroutine of its own and calls rebuilt after every rebuild that
// succeeded. A failed rebuild is logged and sends nothing, so the open views stay as they were.
func (d Dev) Watch(rebuilt func()) error {
	sources := []string{filepath.Join(d.WebDir, "src"), filepath.Join(d.WebDir, "static")}
	for _, s := range sources {
		if st, err := os.Stat(s); err != nil || !st.IsDir() {
			return fmt.Errorf("%s is not a directory: --dev wants the web/ directory of the view", s)
		}
	}
	if err := d.RunBuild(); err != nil {
		return fmt.Errorf("building the view: %w", err)
	}
	last := fingerprint(sources)
	go func() {
		for {
			time.Sleep(d.Poll)
			if now := fingerprint(sources); slices.Equal(now, last) {
				continue
			}
			// an editor save can be several writes: let them land before building
			time.Sleep(30 * time.Millisecond)
			last = fingerprint(sources)
			if err := d.RunBuild(); err != nil {
				log.Printf("agent-pinboard: %v", err)
				continue
			}
			log.Printf("agent-pinboard: view rebuilt")
			rebuilt()
		}
	}()
	return nil
}

// fingerprint lists every file under the directories with its modification time and size, sorted: any edit,
// addition, removal or rename changes it.
func fingerprint(dirs []string) []string {
	var out []string
	for _, d := range dirs {
		filepath.WalkDir(d, func(p string, e os.DirEntry, err error) error {
			if err != nil || e.IsDir() {
				return nil
			}
			if info, err := e.Info(); err == nil {
				out = append(out, fmt.Sprintf("%s\x00%d\x00%d", p, info.ModTime().UnixNano(), info.Size()))
			}
			return nil
		})
	}
	slices.Sort(out)
	return out
}

// EnableDev answers GET /api/dev, so the view knows it runs in dev mode. Call it before serving.
func (s *Server) EnableDev() {
	s.mux.HandleFunc("GET /api/dev", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"dev": true})
	})
}

// Reload tells every open view to reload itself (dev mode).
func (s *Server) Reload() { s.events.publish("event: reload\ndata: \n\n") }

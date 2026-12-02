// Package server serves the HTTP API with server-sent events, the view and the MCP server of docs/contracts.md
// (sections 6 and 7).
package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andsens/agent-pinboard/internal/pinboard"
)

// Bodies larger than this are refused; the largest valid MCP call (an approval with five text attachments of
// 32,000 characters, escaped) stays well below it
const maxBody = 4 << 20

type Server struct {
	store   *pinboard.Store
	web     string // directory of the built view, or ""
	events  *hub
	mux     *http.ServeMux
	public  string          // the URL links for the user point at (SetPublic), or ""
	origins map[string]bool // origins allowed besides loopback ones (AllowOrigin)
}

// SetPublic makes url the address of the core in links meant for the user, such as the board link in the MCP
// instructions, and allows its origin. Agents keep the address they reached the core on.
func (s *Server) SetPublic(url string) {
	s.public = strings.TrimRight(url, "/")
	if o := originOf(url); o != "" {
		s.AllowOrigin(o)
	}
}

// AllowOrigin allows origin (scheme://host[:port]) where only loopback origins are allowed otherwise
func (s *Server) AllowOrigin(origin string) {
	if s.origins == nil {
		s.origins = map[string]bool{}
	}
	s.origins[strings.ToLower(origin)] = true
}

// originOf gives scheme://host[:port] of an absolute URL, else ""
func originOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// New wires a store to the HTTP handlers. web is the directory of the built view; "" serves a placeholder page.
func New(store *pinboard.Store, web string) *Server {
	s := &Server{store: store, web: web, events: newHub(), mux: http.NewServeMux()}
	store.OnChange = s.events.changed
	m := s.mux
	// For probes, such as a memo injector asking whether the board is up: answers at once, touches no board
	m.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	m.HandleFunc("GET /api/boards", s.listBoards)
	m.HandleFunc("GET /api/boards/{board}", s.getBoard)
	m.HandleFunc("DELETE /api/boards/{board}", s.deleteBoard)
	m.HandleFunc("PUT /api/boards/{board}/owner", s.putOwner)
	m.HandleFunc("PUT /api/boards/{board}/name", s.putName)
	m.HandleFunc("PUT /api/boards/{board}/pins/{pin}/draft", s.putDraft)
	m.HandleFunc("DELETE /api/boards/{board}/pins/{pin}/draft", s.deleteDraft)
	m.HandleFunc("PUT /api/boards/{board}/pins/{pin}/answer", s.putAnswer)
	m.HandleFunc("DELETE /api/boards/{board}/pins/{pin}/answer", s.deleteAnswer)
	m.HandleFunc("POST /api/boards/{board}/pins/{pin}/seen", s.seen)
	m.HandleFunc("GET /api/boards/{board}/attachments/{pin}/{n}", s.attachment)
	m.HandleFunc("POST /api/boards/{board}/flush", s.flush)
	m.HandleFunc("POST /api/boards/{board}/unflush", s.unflush)
	m.HandleFunc("GET /api/events", s.events.serve)
	m.HandleFunc("POST /mcp", s.mcpPost)
	m.HandleFunc("GET /mcp", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Allow", "POST")
		http.Error(w, "POST JSON-RPC messages here", http.StatusMethodNotAllowed)
	})
	m.HandleFunc("GET /", s.view)
	return s
}

// ServeHTTP refuses requests from pages elsewhere (DNS rebinding) for /mcp and every write under /api
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	write := r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions
	if (r.URL.Path == "/mcp" || (write && strings.HasPrefix(r.URL.Path, "/api/"))) && !s.originAllowed(r.Header.Get("Origin")) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	s.mux.ServeHTTP(w, r)
}

// originAllowed: no Origin header, a loopback one with any port, or one allowed with AllowOrigin
func (s *Server) originAllowed(origin string) bool {
	if origin == "" || s.origins[strings.ToLower(origin)] {
		return true
	}
	return loopback(strings.TrimPrefix(origin, "http://"), origin)
}

// loopback reports whether host (host[:port]) is a loopback name; full must start with http:// for an origin
func loopback(host, full string) bool {
	if full != "" && !strings.HasPrefix(full, "http://") {
		return false
	}
	if i := strings.LastIndex(host, ":"); i >= 0 && !strings.HasSuffix(host, "]") {
		port := host[i+1:]
		if _, err := strconv.Atoi(port); err != nil {
			return false
		}
		host = host[:i]
	}
	return host == "127.0.0.1" || host == "localhost" || host == "[::1]"
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, err error) {
	var pe *pinboard.Error
	if errors.As(err, &pe) {
		writeJSON(w, pe.Status, map[string]string{"error": pe.Msg})
		return
	}
	log.Printf("agent-pinboard: %v", err)
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
}

func done(w http.ResponseWriter, err error) {
	if err != nil {
		fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "body: " + err.Error()})
		return false
	}
	return true
}

func (s *Server) listBoards(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"boards": s.store.List()})
}

func (s *Server) getBoard(w http.ResponseWriter, r *http.Request) {
	b, err := s.store.Get(r.PathValue("board"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, b)
}

func (s *Server) deleteBoard(w http.ResponseWriter, r *http.Request) {
	done(w, s.store.Delete(r.PathValue("board")))
}

func (s *Server) putOwner(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Agent *string `json:"agent"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	agent := ""
	if body.Agent != nil {
		agent = strings.TrimSpace(*body.Agent)
	}
	b, err := s.store.SetOwner(r.PathValue("board"), agent)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, b)
}

func (s *Server) putName(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name *string `json:"name"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	name := ""
	if body.Name != nil {
		name = strings.TrimSpace(*body.Name)
	}
	b, err := s.store.SetName(r.PathValue("board"), name)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, b)
}

func (s *Server) putDraft(w http.ResponseWriter, r *http.Request) {
	var reply pinboard.Reply
	if readJSON(w, r, &reply) {
		done(w, s.store.PutDraft(r.PathValue("board"), r.PathValue("pin"), reply))
	}
}

func (s *Server) deleteDraft(w http.ResponseWriter, r *http.Request) {
	done(w, s.store.DeleteDraft(r.PathValue("board"), r.PathValue("pin")))
}

func (s *Server) putAnswer(w http.ResponseWriter, r *http.Request) {
	var reply pinboard.Reply
	if readJSON(w, r, &reply) {
		done(w, s.store.PutAnswer(r.PathValue("board"), r.PathValue("pin"), reply))
	}
}

func (s *Server) deleteAnswer(w http.ResponseWriter, r *http.Request) {
	done(w, s.store.DeleteAnswer(r.PathValue("board"), r.PathValue("pin")))
}

func (s *Server) seen(w http.ResponseWriter, r *http.Request) {
	done(w, s.store.Seen(r.PathValue("board"), r.PathValue("pin")))
}

func (s *Server) attachment(w http.ResponseWriter, r *http.Request) {
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	path, err := s.store.AttachmentFile(r.PathValue("board"), r.PathValue("pin"), n)
	if err != nil {
		fail(w, err)
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", http.DetectContentType(data))
	w.Write(data)
}

func (s *Server) flush(w http.ResponseWriter, r *http.Request) {
	text, answers, err := s.store.Flush(r.PathValue("board"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"text": text, "answers": answers})
}

func (s *Server) unflush(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Answers []pinboard.AnswerOut `json:"answers"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	n, err := s.store.Unflush(r.PathValue("board"), body.Answers)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]int{"restored": n})
}

const placeholder = `<!doctype html><meta charset=utf-8><title>agent-pinboard</title>
<p>The board view isn't built. Build it in <code>web/</code> (it lands in <code>web/dist</code>) or start the core
with <code>--web &lt;dir&gt;</code>. The API is at <a href="/api/boards">/api/boards</a>.</p>
`

func (s *Server) view(w http.ResponseWriter, r *http.Request) {
	if s.web == "" {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, placeholder)
		return
	}
	// The view changes under the same file names on every build (dev mode rebuilds it in place), so the browser
	// revalidates each file instead of keeping a copy it guesses is still fresh from Last-Modified.
	w.Header().Set("Cache-Control", "no-cache")
	if r.URL.Path == "/" || r.URL.Path == "/index.html" {
		s.page(w, r, "index.html")
		return
	}
	if r.URL.Path == "/pin.html" {
		s.page(w, r, "pin.html")
		return
	}
	http.FileServer(http.Dir(s.web)).ServeHTTP(w, r)
}

// assetRef matches the references of the pages of the view (index.html, and pin.html for one free-form pin) to the
// files of the build.
var assetRef = regexp.MustCompile(`(src|href)="(app\.js|pin\.js|style\.css)"`)

// page serves a page of the view with each reference to app.js, pin.js and style.css carrying the modification time
// of that file, so a browser that still holds an older copy under the plain name (from before no-cache) fetches the
// new one.
func (s *Server) page(w http.ResponseWriter, r *http.Request, name string) {
	page, err := os.ReadFile(filepath.Join(s.web, name))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	page = assetRef.ReplaceAllFunc(page, func(m []byte) []byte {
		sub := assetRef.FindSubmatch(m)
		info, err := os.Stat(filepath.Join(s.web, string(sub[2])))
		if err != nil {
			return m
		}
		return []byte(fmt.Sprintf(`%s="%s?v=%d"`, sub[1], sub[2], info.ModTime().UnixNano()))
	})
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write(page)
}

// hub fans board changes out to the clients of GET /api/events
type hub struct {
	mu      sync.Mutex
	clients map[*client]struct{}
}

type client struct {
	ch     chan string
	kick   chan struct{}
	behind atomic.Bool
}

func newHub() *hub { return &hub{clients: map[*client]struct{}{}} }

func (h *hub) changed(board string, list bool) {
	id, _ := json.Marshal(map[string]string{"id": board})
	h.publish(fmt.Sprintf("event: board\ndata: %s\n\n", id))
	if list {
		h.publish("event: boards\ndata: \n\n")
	}
}

func (h *hub) publish(msg string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		select {
		case c.ch <- msg:
		default:
			// fell behind: drop events and tell it to refetch
			c.behind.Store(true)
			select {
			case c.kick <- struct{}{}:
			default:
			}
		}
	}
}

func (h *hub) serve(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	c := &client{ch: make(chan string, 64), kick: make(chan struct{}, 1)}
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.clients, c)
		h.mu.Unlock()
	}()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(200)
	io.WriteString(w, ": connected\n\n")
	fl.Flush()
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		var msg string
		select {
		case <-r.Context().Done():
			return
		case msg = <-c.ch:
		case <-c.kick:
		case <-ping.C:
			msg = ": ping\n\n"
		}
		if c.behind.Swap(false) {
			for len(c.ch) > 0 {
				<-c.ch
			}
			msg = "event: boards\ndata: \n\n"
		}
		if msg == "" {
			continue
		}
		if _, err := io.WriteString(w, msg); err != nil {
			return
		}
		fl.Flush()
	}
}

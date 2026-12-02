// Package server serves the HTTP API with server-sent events and the MCP server of docs/contracts.md (sections 5 and
// 6).
package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/andsens/pinboard/internal/pinboard"
)

// Bodies larger than this are refused; the largest valid MCP call (an approval with five text attachments of
// 32,000 characters, escaped) stays well below it
const maxBody = 4 << 20

type Server struct {
	store  *pinboard.Store
	events *hub
	mux    *http.ServeMux
	host   string
	state  string
	id     string
	exit   func()
}

// New wires a store to the HTTP handlers. host is the host the core listens on, a name requests may carry as Host.
// state is the state directory of the store as an absolute path. id is the random ID of this core, which core.json
// names too. exit starts the shutdown of the core and returns at once.
func New(store *pinboard.Store, host, state, id string, exit func()) *Server {
	s := &Server{store: store, events: newHub(), mux: http.NewServeMux(), host: strings.ToLower(host), state: state, id: id, exit: exit}
	store.OnChange = s.events.changed
	m := s.mux
	// For probes: says which program holds the port, in which version, on which state and which core it is; touches
	// no board
	m.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, http.StatusOK, s.health()) })
	m.HandleFunc("POST /api/exit", s.exitCore)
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
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST JSON-RPC messages here"})
	})
	return s
}

// CloseEvents ends every event stream, open and to come, so a shutdown doesn't wait for them.
func (s *Server) CloseEvents() { s.events.close() }

type health struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	State   string `json:"state"`
	ID      string `json:"id"`
}

func (s *Server) health() health { return health{"pinboard", BuildVersion(), s.state, s.id} }

// exitCore ends the core for a caller on this machine. A body names the version or the ID the caller saw, or both,
// so a core that replaced that one in the meantime stays; no body ends any core.
func (s *Server) exitCore(w http.ResponseWriter, r *http.Request) {
	if remote, err := netip.ParseAddrPort(r.RemoteAddr); err != nil || !remote.Addr().Unmap().IsLoopback() {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "exit is for callers on this machine"})
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "body: " + err.Error()})
		return
	}
	if len(bytes.TrimSpace(data)) > 0 {
		var body struct {
			Version string `json:"version"`
			ID      string `json:"id"`
		}
		d := json.NewDecoder(bytes.NewReader(data))
		d.DisallowUnknownFields()
		if err := d.Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "body: " + err.Error()})
			return
		}
		if body.Version == "" && body.ID == "" || body.Version != "" && body.Version != BuildVersion() || body.ID != "" && body.ID != s.id {
			writeJSON(w, http.StatusConflict, s.health())
			return
		}
	}
	writeJSON(w, http.StatusAccepted, s.health())
	s.exit()
}

// ServeHTTP refuses requests from pages elsewhere: a Host that names another site (DNS rebinding) and an Origin that
// isn't loopback. The 404 and 405 of the mux go out as JSON.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.hostAllowed(r.Host) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "host not allowed"})
		return
	}
	if !originAllowed(r.Header.Get("Origin")) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "origin not allowed"})
		return
	}
	if _, pattern := s.mux.Handler(r); pattern == "" {
		w = &jsonErrors{ResponseWriter: w}
	}
	s.mux.ServeHTTP(w, r)
}

// hostAllowed: an IP address, localhost or the host the core listens on, with any port. A rebound name is none of
// these, and a page can't make a browser send another Host than the name it was loaded from.
func (s *Server) hostAllowed(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.ToLower(strings.Trim(host, "[]"))
	if _, err := netip.ParseAddr(host); err == nil {
		return true
	}
	return host == "localhost" || host != "" && host == s.host
}

// jsonErrors turns the plain text of a 404 or 405 into {"error": …}
type jsonErrors struct {
	http.ResponseWriter
	rewrite bool
}

func (w *jsonErrors) WriteHeader(code int) {
	if w.rewrite = code == http.StatusNotFound || code == http.StatusMethodNotAllowed; w.rewrite {
		w.Header().Set("Content-Type", "application/json")
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *jsonErrors) Write(b []byte) (int, error) {
	if !w.rewrite {
		return w.ResponseWriter.Write(b)
	}
	return len(b), json.NewEncoder(w.ResponseWriter).Encode(map[string]string{"error": strings.TrimSpace(string(b))})
}

// originAllowed: no Origin header, or a loopback one (http://127.0.0.1, localhost or [::1]) with any port
func originAllowed(origin string) bool {
	if origin == "" {
		return true
	}
	host, ok := strings.CutPrefix(origin, "http://")
	if !ok {
		return false
	}
	if i := strings.LastIndex(host, ":"); i >= 0 && !strings.HasSuffix(host, "]") {
		if _, err := strconv.Atoi(host[i+1:]); err != nil {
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
	log.Printf("pinboard: %v", err)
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
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no such attachment"})
		return
	}
	path, err := s.store.AttachmentFile(r.PathValue("board"), r.PathValue("pin"), n)
	if err != nil {
		fail(w, err)
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "no such attachment"})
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

// hub fans board changes out to the clients of GET /api/events
type hub struct {
	mu      sync.Mutex
	clients map[*client]struct{}
	closed  chan struct{}
	once    sync.Once
}

type client struct {
	ch     chan string
	kick   chan struct{}
	behind atomic.Bool
}

func newHub() *hub { return &hub{clients: map[*client]struct{}{}, closed: make(chan struct{})} }

func (h *hub) close() { h.once.Do(func() { close(h.closed) }) }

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
		case <-h.closed:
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

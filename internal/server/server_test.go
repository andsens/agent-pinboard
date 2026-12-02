package server

import (
	"bufio"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/andsens/agent-pinboard/internal/pinboard"
)

func start(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := pinboard.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(New(store, ""))
	t.Cleanup(ts.Close)
	return ts, dir
}

func do(t *testing.T, method, url, origin, body string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(method, url, strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(data)
}

type rpcResult struct {
	Result struct {
		ProtocolVersion   string          `json:"protocolVersion"`
		Instructions      string          `json:"instructions"`
		Tools             []obj           `json:"tools"`
		IsError           bool            `json:"isError"`
		StructuredContent json.RawMessage `json:"structuredContent"`
		Content           []struct {
			Text string `json:"text"`
		} `json:"content"`
	} `json:"result"`
	Error *struct {
		Code int `json:"code"`
	} `json:"error"`
}

func rpc(t *testing.T, ts *httptest.Server, agent, method string, params any) rpcResult {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	url := ts.URL + "/mcp"
	if agent != "" {
		url += "?agent=" + agent
	}
	code, out := do(t, "POST", url, "", string(body))
	if code != 200 {
		t.Fatalf("%s: %d %s", method, code, out)
	}
	var r rpcResult
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func tool(t *testing.T, ts *httptest.Server, agent, name string, args any) (map[string]any, bool) {
	t.Helper()
	r := rpc(t, ts, agent, "tools/call", map[string]any{"name": name, "arguments": args})
	if r.Error != nil {
		t.Fatalf("%s: JSON-RPC error %d", name, r.Error.Code)
	}
	var out map[string]any
	json.Unmarshal(r.Result.StructuredContent, &out)
	if len(r.Result.Content) != 1 || !json.Valid([]byte(r.Result.Content[0].Text)) {
		t.Fatalf("%s: answer should come as a JSON text block too", name)
	}
	return out, r.Result.IsError
}

func TestOriginCheck(t *testing.T) {
	ts, _ := start(t)
	init := `{"jsonrpc":"2.0","id":1,"method":"ping"}`
	for _, c := range []struct {
		method, path, origin string
		want                 int
	}{
		{"POST", "/mcp", "http://evil.example", 403},
		{"POST", "/mcp", "http://127.0.0.1.evil.example", 403},
		{"POST", "/mcp", "https://localhost", 403},
		{"POST", "/mcp", "null", 403},
		{"POST", "/mcp", "http://localhost:5173", 200},
		{"POST", "/mcp", "http://127.0.0.1", 200},
		{"POST", "/mcp", "http://[::1]:8080", 200},
		{"POST", "/mcp", "", 200},
		{"DELETE", "/api/boards/b-nope", "http://evil.example", 403},
		{"POST", "/api/boards/b-nope/flush", "http://evil.example", 403},
		{"DELETE", "/api/boards/b-nope", "http://localhost:1", 404},
		{"GET", "/api/boards", "http://evil.example", 200},
	} {
		code, _ := do(t, c.method, ts.URL+c.path, c.origin, init)
		if code != c.want {
			t.Errorf("%s %s Origin %q: %d, want %d", c.method, c.path, c.origin, code, c.want)
		}
	}
}

// A core reachable at another address (a sandbox address the host browser uses) allows that origin too, and
// nothing more
func TestOriginCheckAllowsPublicAndExtraOrigins(t *testing.T) {
	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(store, "")
	srv.SetPublic("http://169.254.1.2:48790/")
	srv.AllowOrigin("http://10.0.0.5:48790")
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	ping := `{"jsonrpc":"2.0","id":1,"method":"ping"}`
	for origin, want := range map[string]int{
		"http://169.254.1.2:48790":  200,
		"http://10.0.0.5:48790":     200,
		"http://localhost:5173":     200,
		"http://169.254.1.2:1":      403,
		"http://169.254.1.2":        403,
		"https://169.254.1.2:48790": 403,
		"http://evil.example":       403,
	} {
		if code, _ := do(t, "POST", ts.URL+"/mcp", origin, ping); code != want {
			t.Errorf("Origin %q: %d, want %d", origin, code, want)
		}
	}
}

// The board link in the instructions goes to the public URL when there is one, else to the loopback address the
// agent reached the core on
func TestInstructionsBoardLink(t *testing.T) {
	for _, c := range []struct{ host, public, want string }{
		{"127.0.0.1:48790", "", "link to http://127.0.0.1:48790/?board=<board>"},
		{"127.0.0.1:48790", "http://169.254.1.2:48790", "link to http://169.254.1.2:48790/?board=<board>"},
		{"10.0.0.5:48790", "", "link to http://<host:port of this server>/?board=<board>"},
	} {
		if got := Instructions(c.host, c.public); !strings.Contains(got, c.want) {
			t.Errorf("Instructions(%q, %q) lacks %q", c.host, c.public, c.want)
		}
	}
}

func TestMCPInstructionsUsePublicURL(t *testing.T) {
	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(store, "")
	srv.SetPublic("http://169.254.1.2:48790/")
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	_, out := do(t, "POST", ts.URL+"/mcp", "", `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	if !strings.Contains(out, "http://169.254.1.2:48790/?board=") {
		t.Errorf("initialize should link the board at the public URL: %s", out)
	}
}

func TestHealth(t *testing.T) {
	ts, _ := start(t)
	if code, out := do(t, "GET", ts.URL+"/api/health", "", ""); code != 204 || out != "" {
		t.Errorf("GET /api/health: %d %q", code, out)
	}
}

func TestProtocol(t *testing.T) {
	ts, _ := start(t)
	for asked, want := range map[string]string{"2025-06-18": "2025-06-18", "2024-11-05": "2024-11-05", "1999-01-01": Versions[0]} {
		r := rpc(t, ts, "a", "initialize", map[string]any{"protocolVersion": asked})
		if r.Result.ProtocolVersion != want {
			t.Errorf("asked %s, got %s", asked, r.Result.ProtocolVersion)
		}
	}
	if code, _ := do(t, "GET", ts.URL+"/mcp", "", ""); code != 405 {
		t.Errorf("GET /mcp: %d", code)
	}
	if code, _ := do(t, "POST", ts.URL+"/mcp", "", `{"jsonrpc":"2.0","method":"notifications/initialized"}`); code != 202 {
		t.Errorf("notification: %d", code)
	}
	if code, out := do(t, "POST", ts.URL+"/mcp", "", `[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"x"}]`); code != 200 || !strings.HasPrefix(out, "[") {
		t.Errorf("batch: %d %s", code, out)
	}
	if r := rpc(t, ts, "a", "nope", nil); r.Error == nil || r.Error.Code != -32601 {
		t.Error("unknown method should be a JSON-RPC error")
	}
	if r := rpc(t, ts, "a", "tools/call", map[string]any{"name": "nope"}); r.Error == nil {
		t.Error("unknown tool should be a JSON-RPC error")
	}
	if _, isErr := tool(t, ts, "", "board_read", nil); !isErr {
		t.Error("a call without ?agent= is a tool error")
	}
	r := rpc(t, ts, "a", "initialize", nil)
	if host := strings.TrimPrefix(ts.URL, "http://"); !strings.Contains(r.Result.Instructions, "http://"+host+"/?board=") {
		t.Errorf("instructions should link the board at %s", host)
	}
}

func TestGuidanceLengths(t *testing.T) {
	if n := utf8.RuneCountInString(Instructions("127.0.0.1:65535", "")); n >= InstructionsMax {
		t.Errorf("instructions: %d characters, the limit is %d", n, InstructionsMax)
	}
	for _, name := range toolNames() {
		d := Description(name)
		if d == "" {
			t.Errorf("%s has no description", name)
		}
		if n := utf8.RuneCountInString(d); n >= DescriptionMax {
			t.Errorf("%s: %d characters, the limit is %d", name, n, DescriptionMax)
		}
	}
	if !strings.Contains(Instructions("", ""), "the next ask goes on the board too") {
		t.Error("instructions should keep asks on the board after an answer")
	}
	if !strings.Contains(Instructions("", ""), "go pinboard") {
		t.Error("instructions should say what to do on \"go pinboard\"")
	}
	// The opening states the rule, so an agent with no other context puts its asks on the board.
	opening := Instructions("", "")[:800]
	for _, want := range []string{"Every ask of the user goes on this pinboard, never only in chat", "decisions, approvals, offers to do more", "tasks only they can do", "relayed from workers, critical incidents", "don't repeat the question or its options", "ends with pins instead", "status pin", "Chat keeps explanations and results", "pin_task with the command in its command field", "holds over any older note or memory"} {
		if !strings.Contains(opening, want) {
			t.Errorf("the opening of the instructions should say %q", want)
		}
	}
	if !strings.Contains(Description("pin_html"), "base style") {
		t.Error("pin_html should mention the base style of the frame")
	}
	if !strings.Contains(Description("pin_html"), "pinboard.submit") {
		t.Error("pin_html should hold the callback API")
	}
}

// The Claude Code bridge carries the server instructions as a skill, for sessions where a guard plugin keeps it out
// of the system prompt; a change to the instructions goes into the skill too.
func TestSkillCarriesInstructions(t *testing.T) {
	skill, err := os.ReadFile("../../claude-desktop/skills/pinboard/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(skill), instructions) {
		t.Error("claude-desktop/skills/pinboard/SKILL.md should hold the server instructions verbatim")
	}
}

// The pin_html description tells agents the CSP the view puts in the frame, the value cap of the core and the shape
// of the answer they get back.
func TestPinHTMLGuidanceMatchesView(t *testing.T) {
	src, err := os.ReadFile("../../web/src/frame.ts")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?s)export const CSP =\s*"([^"]+)"`).FindSubmatch(src)
	if m == nil {
		t.Fatal("no CSP in web/src/frame.ts")
	}
	d := Description("pin_html")
	if !strings.Contains(d, string(m[1])) {
		t.Errorf("pin_html should give the CSP of the frame, %s", m[1])
	}
	if pinboard.ValueBytesMax != 16<<10 || !strings.Contains(string(src), "VALUE_BYTES_MAX = 16 << 10") || !strings.Contains(d, "16 kB") {
		t.Error("the value cap differs between core, view and pin_html")
	}
	for _, want := range []string{"pinboard.save", "pinboard.on(\"theme\"", "onclick", "Value:", "board_take"} {
		if !strings.Contains(d, want) {
			t.Errorf("pin_html lacks %q", want)
		}
	}
}

func TestSchemasCarryCaps(t *testing.T) {
	ts, _ := start(t)
	tools := rpc(t, ts, "a", "tools/list", nil).Result.Tools
	if len(tools) != len(toolNames()) {
		t.Fatalf("%d tools", len(tools))
	}
	byName := map[string]obj{}
	for _, tl := range tools {
		byName[tl["name"].(string)] = tl
	}
	props := func(name string) map[string]any {
		return byName[name]["inputSchema"].(map[string]any)["properties"].(map[string]any)
	}
	summary := props("pin_decision")["summary"].(map[string]any)
	if summary["maxLength"].(float64) != 160 {
		t.Error("summary cap missing from the schema")
	}
	if props("pin_decision")["options"].(map[string]any)["maxItems"].(float64) != 6 {
		t.Error("options cap missing")
	}
	for _, tool := range []string{"pin_decision", "pin_question"} {
		if props(tool)["maxChoices"].(map[string]any)["maximum"].(float64) != 6 || props(tool)["multiple"] == nil {
			t.Errorf("%s: multiple or the maxChoices cap missing", tool)
		}
	}
	if _, ok := props("pin_critical")["options"]; ok {
		t.Error("pin_critical should not take options")
	}
	if props("pin_task")["command"].(map[string]any)["maxLength"].(float64) != 2000 {
		t.Error("command cap missing")
	}
	// Tool examples are JSON, so agents escaped line breaks and quotes in the raw text of a field.
	if d := props("pin_decision")["detail"].(map[string]any)["description"].(string); !strings.Contains(d, "not JSON-escaped") {
		t.Error("detail should say it is raw text, not JSON-escaped")
	}
}

func TestMCPEndToEnd(t *testing.T) {
	ts, _ := start(t)
	out, isErr := tool(t, ts, "ag", "pin_decision", map[string]any{
		"summary": "Files or SQLite?", "name": "Orchestrator",
		"options": []map[string]string{{"id": "files", "label": "Files"}, {"id": "sqlite", "label": "SQLite"}},
	})
	if isErr {
		t.Fatalf("pin_decision: %v", out)
	}
	board, pin := out["board"].(string), out["pin"].(string)

	out, isErr = tool(t, ts, "ag", "pin_status", map[string]any{"summary": strings.Repeat("x", 161)})
	if !isErr || !strings.Contains(out["error"].(string), "summary: at most 160") {
		t.Errorf("cap breach should be a tool error naming field and cap: %v", out)
	}
	if out, isErr = tool(t, ts, "ag", "pin_critical", map[string]any{"summary": "x", "options": []any{}}); !isErr {
		t.Errorf("a field the kind doesn't take is a tool error: %v", out)
	}

	code, body := do(t, "PUT", ts.URL+"/api/boards/"+board+"/pins/"+pin+"/answer", "http://localhost", `{"action":"answer","choice":"files","text":"Keep it simple"}`)
	if code != 204 {
		t.Fatalf("answer: %d %s", code, body)
	}
	code, body = do(t, "PUT", ts.URL+"/api/boards/"+board+"/pins/"+pin+"/answer", "", `{"action":"approve"}`)
	if code != 400 {
		t.Errorf("an action the kind doesn't take: %d %s", code, body)
	}

	out, _ = tool(t, ts, "ag", "board_read", nil)
	if out["queued"].(float64) != 1 {
		t.Fatalf("board_read: %v", out)
	}
	out, _ = tool(t, ts, "ag", "board_take", map[string]any{"pins": []string{pin}})
	answers := out["answers"].([]any)
	if len(answers) != 1 || answers[0].(map[string]any)["label"] != "Files" {
		t.Fatalf("board_take: %v", out)
	}
	if code, _ := do(t, "GET", ts.URL+"/api/boards/"+board, "", ""); code != 200 {
		t.Fatal("board should be served")
	}

	// Go through the API
	out, _ = tool(t, ts, "ag", "pin_task", map[string]any{"summary": "Rebuild", "command": "make", "paste": true})
	pin = out["pin"].(string)
	do(t, "PUT", ts.URL+"/api/boards/"+board+"/pins/"+pin+"/answer", "", `{"action":"done","output":"ok"}`)
	code, body = do(t, "POST", ts.URL+"/api/boards/"+board+"/flush", "", "")
	var flush struct {
		Text    string            `json:"text"`
		Answers []json.RawMessage `json:"answers"`
	}
	json.Unmarshal([]byte(body), &flush)
	if code != 200 || len(flush.Answers) != 1 || !strings.HasPrefix(flush.Text, "Pinboard answers (1), board "+board+":") {
		t.Fatalf("flush: %d %s", code, body)
	}
	unflush, _ := json.Marshal(map[string]any{"answers": flush.Answers})
	if code, body = do(t, "POST", ts.URL+"/api/boards/"+board+"/unflush", "", string(unflush)); body != "{\"restored\":1}\n" {
		t.Fatalf("unflush: %d %s", code, body)
	}
	do(t, "POST", ts.URL+"/api/boards/"+board+"/flush", "", "")

	// a large answer: saved to a file by the flush, put back in full by unflush, saved by board_take unless inline
	out, _ = tool(t, ts, "ag", "pin_task", map[string]any{"summary": "Run the tests", "command": "go test", "paste": true})
	pin = out["pin"].(string)
	big, _ := json.Marshal(map[string]any{"action": "done", "output": strings.Repeat("x", 2001)})
	do(t, "PUT", ts.URL+"/api/boards/"+board+"/pins/"+pin+"/answer", "", string(big))
	var large struct {
		Text    string `json:"text"`
		Answers []struct {
			File string `json:"file"`
		} `json:"answers"`
	}
	_, body = do(t, "POST", ts.URL+"/api/boards/"+board+"/flush", "", "")
	json.Unmarshal([]byte(body), &large)
	if len(large.Answers) != 1 || large.Answers[0].File == "" || !strings.Contains(large.Text, "2.0 kB of output in "+large.Answers[0].File) {
		t.Fatalf("flush of a large answer: %s", body)
	}
	var raw map[string]json.RawMessage
	json.Unmarshal([]byte(body), &raw)
	unflush, _ = json.Marshal(map[string]any{"answers": raw["answers"]})
	if _, body = do(t, "POST", ts.URL+"/api/boards/"+board+"/unflush", "", string(unflush)); body != "{\"restored\":1}\n" {
		t.Fatalf("unflush of a large answer: %s", body)
	}
	if _, err := os.Stat(large.Answers[0].File); !os.IsNotExist(err) {
		t.Fatalf("the file stays after unflush: %v", err)
	}
	out, _ = tool(t, ts, "ag", "board_take", map[string]any{"inline": true})
	if a := out["answers"].([]any)[0].(map[string]any); len(a["output"].(string)) != 2001 || a["file"] != nil {
		t.Fatalf("board_take inline: %v", out)
	}

	// a dismissed status pin leaves at once; pin_update pins it again and says so
	out, _ = tool(t, ts, "ag", "pin_status", map[string]any{"summary": "1/3 done"})
	pin = out["pin"].(string)
	if code, body = do(t, "PUT", ts.URL+"/api/boards/"+board+"/pins/"+pin+"/answer", "", `{"action":"dismiss"}`); code != 204 {
		t.Fatalf("dismiss: %d %s", code, body)
	}
	if out, _ = tool(t, ts, "ag", "board_read", nil); out["queued"].(float64) != 0 {
		t.Fatalf("a status dismiss queues nothing: %v", out)
	}
	if out, isErr = tool(t, ts, "ag", "pin_update", map[string]any{"pin": pin, "summary": "2/3 done"}); isErr || out["repinned"] == nil {
		t.Fatalf("pin_update of a dismissed status pin: %v", out)
	}
	tool(t, ts, "ag", "pin_remove", map[string]any{"pins": []string{pin}, "reason": "test"})

	// claim and transfer
	if out, isErr = tool(t, ts, "other", "board_claim", map[string]any{"board": board}); isErr || out["from"] != "ag" {
		t.Fatalf("board_claim: %v", out)
	}
	if out, isErr = tool(t, ts, "other", "board_transfer", map[string]any{"agent": "ag"}); isErr || out["owner"] != "ag" {
		t.Fatalf("board_transfer: %v", out)
	}
	code, body = do(t, "PUT", ts.URL+"/api/boards/"+board+"/owner", "", `{"agent":null}`)
	if code != 200 || strings.Contains(body, `"owner"`) {
		t.Fatalf("unowned: %d %s", code, body)
	}
	code, body = do(t, "PUT", ts.URL+"/api/boards/"+board+"/name", "", `{"name":"The session"}`)
	if code != 200 || !strings.Contains(body, `"name":"The session"`) {
		t.Fatalf("named: %d %s", code, body)
	}
	if code, _ = do(t, "PUT", ts.URL+"/api/boards/"+board+"/name", "http://evil.example", `{"name":"x"}`); code != 403 {
		t.Fatalf("name from a foreign origin: %d", code)
	}
}

func TestEvents(t *testing.T) {
	ts, _ := start(t)
	res, err := http.Get(ts.URL + "/api/events")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("content type %q", res.Header.Get("Content-Type"))
	}
	lines := make(chan string, 16)
	go func() {
		sc := bufio.NewScanner(res.Body)
		for sc.Scan() {
			lines <- sc.Text()
		}
	}()
	<-lines // ": connected"
	out, _ := tool(t, ts, "ag", "pin_status", map[string]any{"summary": "x"})
	want := map[string]bool{"event: board": false, `data: {"id":"` + out["board"].(string) + `"}`: false, "event: boards": false}
	deadline := time.After(2 * time.Second)
	for {
		missing := false
		for _, seen := range want {
			missing = missing || !seen
		}
		if !missing {
			return
		}
		select {
		case l := <-lines:
			if _, ok := want[l]; ok {
				want[l] = true
			}
		case <-deadline:
			t.Fatalf("events missing: %v", want)
		}
	}
}

// The view is rebuilt under the same file names, so every file asks the browser to revalidate.
func TestViewNoCache(t *testing.T) {
	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	web := t.TempDir()
	if err := os.WriteFile(web+"/app.js", []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(New(store, web))
	t.Cleanup(ts.Close)
	res, err := http.Get(ts.URL + "/app.js")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if got := res.Header.Get("Cache-Control"); got != "no-cache" {
		t.Fatalf("Cache-Control = %q, want no-cache", got)
	}
}

// index.html points at the files of the build with their modification time, so an older cached copy is skipped.
func TestIndexVersionsAssets(t *testing.T) {
	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	web := t.TempDir()
	os.WriteFile(web+"/index.html", []byte(`<link rel="stylesheet" href="style.css"><script type="module" src="app.js"></script>`), 0o644)
	os.WriteFile(web+"/app.js", []byte("x"), 0o644)
	os.WriteFile(web+"/style.css", []byte("x"), 0o644)
	ts := httptest.NewServer(New(store, web))
	t.Cleanup(ts.Close)
	_, body := do(t, "GET", ts.URL+"/", "", "")
	if !strings.Contains(body, `src="app.js?v=`) || !strings.Contains(body, `href="style.css?v=`) {
		t.Fatalf("index.html without versioned assets: %s", body)
	}
	// the page of one free-form pin, which the native board of the Paseo plugin frames
	os.WriteFile(web+"/pin.html", []byte(`<link rel="stylesheet" href="style.css"><script type="module" src="pin.js"></script>`), 0o644)
	os.WriteFile(web+"/pin.js", []byte("x"), 0o644)
	_, body = do(t, "GET", ts.URL+"/pin.html?board=b-1&pin=p1", "", "")
	if !strings.Contains(body, `src="pin.js?v=`) || !strings.Contains(body, `href="style.css?v=`) {
		t.Fatalf("pin.html without versioned assets: %s", body)
	}
}

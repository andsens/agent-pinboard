package server

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/andsens/pinboard/internal/pinboard"
)

func start(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := pinboard.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(New(store, "core.example", dir, "core-id", func() {}))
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
		{"GET", "/api/boards", "http://evil.example", 403},
		{"GET", "/api/boards", "http://localhost:5173", 200},
	} {
		code, _ := do(t, c.method, ts.URL+c.path, c.origin, init)
		if code != c.want {
			t.Errorf("%s %s Origin %q: %d, want %d", c.method, c.path, c.origin, code, c.want)
		}
	}
}

// A page that rebinds its name to the address of the core sends that name as Host
func TestHostCheck(t *testing.T) {
	ts, _ := start(t)
	for host, want := range map[string]int{
		"attacker.example:48790": 403,
		"127.0.0.1.evil.example": 403,
		"localhost.evil.example": 403,
		"127.0.0.1:48790":        200,
		"127.0.0.1":              200,
		"localhost:1":            200,
		"LOCALHOST":              200,
		"[::1]:48790":            200,
		"[::1]":                  200,
		"192.0.2.7:48790":        200,
		"core.example:48790":     200,
		"Core.Example":           200,
		"sub.core.example:48790": 403,
	} {
		for _, path := range []string{"/api/boards", "/api/health", "/api/events", "/mcp"} {
			req, _ := http.NewRequest("GET", ts.URL+path, nil)
			req.Host = host
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
			if (res.StatusCode == 403) != (want == 403) {
				t.Errorf("GET %s Host %q: %d, want %d", path, host, res.StatusCode, want)
			}
		}
	}
}

func TestErrorsAreJSON(t *testing.T) {
	ts, _ := start(t)
	board, _ := tool(t, ts, "a", "pin_status", map[string]any{"summary": "s"})
	id := board["board"].(string)
	for _, c := range []struct {
		method, path, origin string
		want                 int
	}{
		{"GET", "/api/boards", "http://evil.example", 403},
		{"GET", "/", "", 404},
		{"GET", "/nope", "", 404},
		{"GET", "/api/boards/" + id + "/attachments/p1/x", "", 404},
		{"POST", "/api/boards", "", 405},
		{"GET", "/api/boards/" + id + "/flush", "", 405},
		{"GET", "/mcp", "", 405},
	} {
		req, _ := http.NewRequest(c.method, ts.URL+c.path, nil)
		if c.origin != "" {
			req.Header.Set("Origin", c.origin)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var body struct{ Error string }
		err = json.NewDecoder(res.Body).Decode(&body)
		res.Body.Close()
		if res.StatusCode != c.want || res.Header.Get("Content-Type") != "application/json" || err != nil || body.Error == "" {
			t.Errorf("%s %s: %d %s, error %q (%v), want %d with a JSON error", c.method, c.path, res.StatusCode, res.Header.Get("Content-Type"), body.Error, err, c.want)
		}
		if c.want == 405 && res.Header.Get("Allow") == "" {
			t.Errorf("%s %s: 405 without Allow", c.method, c.path)
		}
	}
}

// The server instructions name no address: agents point at a pin by its ID, and the board shows in Paseo or the
// Claude Code pane
func TestInstructionsNameNoAddress(t *testing.T) {
	ts, _ := start(t)
	r := rpc(t, ts, "a", "initialize", nil)
	if r.Result.Instructions != Instructions() {
		t.Error("initialize should hand out the server instructions")
	}
	for _, gone := range []string{"http://", "?board=", "pin_html", "browser"} {
		if strings.Contains(Instructions(), gone) {
			t.Errorf("the instructions should not mention %q", gone)
		}
	}
	for _, want := range []string{"by its ID", "Links and attachments point at your output, artifacts and files"} {
		if !strings.Contains(Instructions(), want) {
			t.Errorf("the instructions should say %q", want)
		}
	}
}

func TestHealth(t *testing.T) {
	ts, dir := start(t)
	state, _ := json.Marshal(dir)
	want := `{"name":"pinboard","version":"` + BuildVersion() + `","state":` + string(state) + `,"id":"core-id"}` + "\n"
	if code, out := do(t, "GET", ts.URL+"/api/health", "", ""); code != 200 || out != want {
		t.Errorf("GET /api/health: %d %q, want 200 %q", code, out, want)
	}
}

func TestExit(t *testing.T) {
	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	exits := 0
	srv := New(store, "", "/state", "core-id", func() { exits++ })
	post := func(remote, origin, body string) (int, string) {
		req := httptest.NewRequest("POST", "http://127.0.0.1/api/exit", strings.NewReader(body))
		req.RemoteAddr = remote
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	health := `{"name":"pinboard","version":"` + BuildVersion() + `","state":"/state","id":"core-id"}` + "\n"
	for _, c := range []struct {
		name, remote, origin, body string
		code                       int
		out                        string
		exits                      int
	}{
		{"another version", "127.0.0.1:1", "", `{"version":"` + BuildVersion() + `-older"}`, 409, health, 0},
		{"a body without a version or an ID", "127.0.0.1:1", "", `{}`, 409, health, 0},
		{"another ID", "127.0.0.1:1", "", `{"id":"other-id"}`, 409, health, 0},
		{"the version of the core with another ID", "127.0.0.1:1", "", `{"version":"` + BuildVersion() + `","id":"other-id"}`, 409, health, 0},
		{"the ID of the core with another version", "127.0.0.1:1", "", `{"version":"` + BuildVersion() + `-older","id":"core-id"}`, 409, health, 0},
		{"a body that is no JSON", "127.0.0.1:1", "", `now`, 400, "", 0},
		{"a page elsewhere", "127.0.0.1:1", "http://evil.example", "", 403, "", 0},
		{"another machine", "192.0.2.7:1", "", "", 403, "", 0},
		{"another machine by IPv6", "[2001:db8::7]:1", "", "", 403, "", 0},
		{"the version of the core", "127.0.0.1:1", "", `{"version":"` + BuildVersion() + `"}`, 202, health, 1},
		{"the ID of the core", "127.0.0.1:1", "", `{"id":"core-id"}`, 202, health, 1},
		{"the version and the ID of the core", "127.0.0.1:1", "", `{"version":"` + BuildVersion() + `","id":"core-id"}`, 202, health, 1},
		{"no body", "[::1]:1", "", "", 202, health, 1},
		{"no body over mapped IPv4", "[::ffff:127.0.0.1]:1", "", "", 202, health, 1},
	} {
		exits = 0
		code, out := post(c.remote, c.origin, c.body)
		if code != c.code || c.out != "" && out != c.out || exits != c.exits {
			t.Errorf("%s: %d %q, %d exits, want %d %q, %d exits", c.name, code, out, exits, c.code, c.out, c.exits)
		}
	}
}

func TestCloseEventsEndsTheStreams(t *testing.T) {
	store, err := pinboard.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(store, "", "", "", func() {})
	ts := httptest.NewServer(srv)
	defer ts.Close()
	for _, when := range []string{"open", "opened afterwards"} {
		res, err := http.Get(ts.URL + "/api/events")
		if err != nil {
			t.Fatal(err)
		}
		ended := make(chan error, 1)
		go func() {
			_, err := io.Copy(io.Discard, res.Body)
			res.Body.Close()
			ended <- err
		}()
		srv.CloseEvents()
		select {
		case err := <-ended:
			if err != nil {
				t.Errorf("a stream %s: %v, want a clean end", when, err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("a stream %s stayed open", when)
		}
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
	for _, response := range []string{`{"jsonrpc":"2.0","id":5,"result":{}}`, `{"jsonrpc":"2.0","id":5,"error":{"code":-1,"message":"m"}}`, `{"jsonrpc":"2.0","id":null,"result":{}}`} {
		if code, out := do(t, "POST", ts.URL+"/mcp", "", response); code != 202 || out != "" {
			t.Errorf("response %s: %d %s, want 202", response, code, out)
		}
	}
	if code, out := do(t, "POST", ts.URL+"/mcp", "", `{"jsonrpc":"2.0","id":7}`); code != 200 || !strings.Contains(out, "-32600") {
		t.Errorf("a message with only an ID: %d %s, want -32600", code, out)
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
	if code, _ := do(t, "GET", ts.URL+"/", "", ""); code != 404 {
		t.Errorf("GET /: %d, want 404 (no view)", code)
	}
}

func TestServerInfoVersion(t *testing.T) {
	ts, _ := start(t)
	initialized := func() string {
		_, out := do(t, "POST", ts.URL+"/mcp", "", `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
		var r struct {
			Result struct{ ServerInfo struct{ Version string } }
		}
		if err := json.Unmarshal([]byte(out), &r); err != nil {
			t.Fatal(err)
		}
		return r.Result.ServerInfo.Version
	}
	stamped := version
	t.Cleanup(func() { version = stamped })
	// a test binary carries no version of a checkout
	version = ""
	if v := initialized(); v != "0.0.0" {
		t.Errorf("version %q of an unstamped build, want 0.0.0", v)
	}
	version = "1.2.3"
	if v := initialized(); v != "1.2.3" {
		t.Errorf("version %q, want the stamped 1.2.3", v)
	}
}

// An agent ID over the cap is refused, where a cut one would share the board of every ID with the same start
func TestAgentIDCap(t *testing.T) {
	ts, _ := start(t)
	long := strings.Repeat("é", pinboard.AgentMax)
	if out, isErr := tool(t, ts, long, "pin_status", map[string]any{"summary": "s"}); isErr {
		t.Fatalf("an agent ID of %d characters: %v", pinboard.AgentMax, out)
	}
	for _, name := range []string{"board_read", "pin_status"} {
		out, isErr := tool(t, ts, long+"x", name, map[string]any{})
		if msg, _ := out["error"].(string); !isErr || !strings.Contains(msg, "201 characters") {
			t.Errorf("%s with an agent ID of 201 characters: %v, want a tool error naming the length", name, out)
		}
	}
}

// An agent ID is one line, as SetOwner and Transfer hold it
func TestAgentIDIsOneLine(t *testing.T) {
	ts, _ := start(t)
	for name, args := range map[string]any{"board_claim": map[string]any{}, "pin_status": map[string]any{"summary": "s"}} {
		out, isErr := tool(t, ts, "a%0Ab", name, args)
		if msg, _ := out["error"].(string); !isErr || !strings.Contains(msg, "one line") {
			t.Errorf("%s with a line break in the agent ID: %v, want a tool error", name, out)
		}
	}
	if code, body := do(t, "GET", ts.URL+"/api/boards", "", ""); code != 200 || strings.TrimSpace(body) != `{"boards":[]}` {
		t.Errorf("the refused calls left boards: %d %s", code, body)
	}
}

// pin_update says how to take a limit on the choices off, and takes null for it
func TestUpdateSchemaTakesMaxChoicesOff(t *testing.T) {
	ts, _ := start(t)
	for _, tl := range Tools() {
		if tl["name"] != "pin_update" {
			continue
		}
		mc := tl["inputSchema"].(obj)["properties"].(obj)["maxChoices"].(obj)
		if !strings.Contains(fmt.Sprint(mc["type"]), "null") || !strings.Contains(mc["description"].(string), "null") {
			t.Errorf("the maxChoices of pin_update should take null and say what it does: %v", mc)
		}
	}
	if !strings.Contains(Description("pin_update"), "maxChoices: null") {
		t.Error("pin_update should say how to take the limit off")
	}
	three := []map[string]string{{"id": "a", "label": "A"}, {"id": "b", "label": "B"}, {"id": "c", "label": "C"}}
	pinned, _ := tool(t, ts, "a", "pin_decision", map[string]any{"summary": "Which?", "multiple": true, "maxChoices": 3, "options": three})
	if out, isErr := tool(t, ts, "a", "pin_update", map[string]any{"pin": pinned["pin"], "maxChoices": nil, "options": three[:2]}); isErr {
		t.Fatalf("pin_update with maxChoices: null: %v", out)
	}
}

func TestGuidanceLengths(t *testing.T) {
	if n := utf8.RuneCountInString(Instructions()); n >= InstructionsMax {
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
	if !strings.Contains(Instructions(), "the next ask goes on the board too") {
		t.Error("instructions should keep asks on the board after an answer")
	}
	// what the instructions promise of the tools holds: an example in each tool they speak of
	if strings.Contains(Instructions(), "Each pin_* tool") {
		t.Error("pin_update and pin_remove carry no example: the instructions should not promise one for each pin_* tool")
	}
	for _, kind := range pinboard.Kinds {
		if !strings.Contains(Description("pin_"+kind), "\nExample") {
			t.Errorf("pin_%s has no example, which the instructions promise", kind)
		}
	}
	if !strings.Contains(Instructions(), "go pinboard") {
		t.Error("instructions should say what to do on \"go pinboard\"")
	}
	// The opening states the rule, so an agent with no other context puts its asks on the board.
	opening := Instructions()[:800]
	for _, want := range []string{"Every ask of the user goes on this pinboard, never only in chat", "decisions, approvals, offers to do more", "tasks only they can do", "relayed from workers, critical incidents", "don't repeat the question or its options", "ends with pins instead", "status pin", "Chat keeps explanations and results", "pin_task with the command in its command field", "stays in view and has a copy button"} {
		if !strings.Contains(opening, want) {
			t.Errorf("the opening of the instructions should say %q", want)
		}
	}
	// The server claims no rank over the notes and memory of the user, and chat may show code.
	for _, banned := range []string{"older note", "memory", "code block"} {
		if strings.Contains(Instructions(), banned) {
			t.Errorf("the instructions should not say %q", banned)
		}
	}
}

// The example of each tool is a call the tool takes, with links in the form the schema asks for, and no guidance
// text carries a home path or the tracker and setup of one user.
func TestExamplesFitTheSchema(t *testing.T) {
	ts, _ := start(t)
	commit := regexp.MustCompile(`^[\w.-]+/[\w.-]+@[0-9a-f]{7,40}$`)
	for _, name := range toolNames() {
		d := Description(name)
		for _, gone := range []string{"~/", "nixos", "sandbox.nix", "beads", "br ID"} {
			if strings.Contains(d, gone) {
				t.Errorf("%s: the description should not mention %q", name, gone)
			}
		}
		i := strings.LastIndex(d, "\n{")
		if i < 0 {
			continue
		}
		var args struct {
			Links []pinboard.Link `json:"links"`
		}
		if err := json.Unmarshal([]byte(d[i+1:]), &args); err != nil {
			t.Errorf("%s: the example is not JSON: %v", name, err)
			continue
		}
		for _, l := range args.Links {
			if l.Kind == "commit" && !commit.MatchString(l.Target) {
				t.Errorf("%s: commit link %q, the schema asks for owner/repo@sha", name, l.Target)
			}
		}
		if out, isErr := tool(t, ts, "examples", name, json.RawMessage(d[i+1:])); isErr {
			t.Errorf("%s: the tool refuses its own example: %v", name, out)
		}
	}
	for _, text := range []string{Instructions(), Description("board_take")} {
		if strings.Contains(text, "one line with") {
			t.Error("a large answer in the answers message is a line followed by its Option lines and the revision note")
		}
	}
	if !strings.Contains(Description("board_take"), "A dismiss is") {
		t.Error("board_take should say what a dismiss means")
	}
}

// The Claude Code bridge carries the server instructions as a skill too, for sessions where a guard plugin keeps
// them out of the system prompt; a change to the instructions goes into the skill too.
func TestSkillCarriesInstructions(t *testing.T) {
	skill, err := os.ReadFile("../../claude-code/skills/pinboard/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(skill), instructions) {
		t.Error("claude-code/skills/pinboard/SKILL.md should hold the server instructions verbatim")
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

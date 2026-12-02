package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"runtime/debug"
	"strings"
	"unicode/utf8"

	"github.com/andsens/pinboard/internal/pinboard"
)

// Versions of the MCP protocol this server speaks, newest first
var Versions = []string{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}

// version of the build, set with -ldflags -X (the flake does)
var version string

// BuildVersion is version, else the version go build took from the tag or commit of the checkout, else 0.0.0
func BuildVersion() string {
	if version != "" {
		return version
	}
	if bi, ok := debug.ReadBuildInfo(); ok && bi.Main.Version != "" && bi.Main.Version != "(devel)" {
		return strings.TrimPrefix(bi.Main.Version, "v")
	}
	return "0.0.0"
}

type rpcMessage struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

func rpcError(id json.RawMessage, code int, msg string) map[string]any {
	if id == nil {
		id = json.RawMessage("null")
	}
	return map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": msg}}
}

func rpcOK(id json.RawMessage, result any) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "id": id, "result": result}
}

// mcpPost: streamable HTTP, stateless. One JSON-RPC message or a batch; requests get one JSON body back,
// notifications and responses 202.
func (s *Server) mcpPost(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		writeJSON(w, 413, rpcError(nil, -32700, "body too large"))
		return
	}
	agent := strings.TrimSpace(r.URL.Query().Get("agent"))
	body = bytes.TrimSpace(body)
	if len(body) > 0 && body[0] == '[' {
		var msgs []json.RawMessage
		if err := json.Unmarshal(body, &msgs); err != nil {
			writeJSON(w, 200, rpcError(nil, -32700, "parse error: "+err.Error()))
			return
		}
		var out []any
		for _, m := range msgs {
			if a := s.handle(m, agent); a != nil {
				out = append(out, a)
			}
		}
		if len(out) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		writeJSON(w, 200, out)
		return
	}
	if a := s.handle(body, agent); a != nil {
		writeJSON(w, 200, a)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// handle answers one message; nil for notifications and responses
func (s *Server) handle(raw json.RawMessage, agent string) any {
	var m rpcMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return rpcError(nil, -32700, "parse error: "+err.Error())
	}
	isRequest := m.ID != nil && string(m.ID) != "null"
	if m.Method == "" {
		if isRequest && m.Result == nil && m.Error == nil {
			return rpcError(m.ID, -32600, "invalid request")
		}
		return nil // a response to something never asked
	}
	if !isRequest {
		return nil // a notification
	}
	switch m.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		json.Unmarshal(m.Params, &p)
		v := Versions[0]
		for _, known := range Versions {
			if p.ProtocolVersion == known {
				v = known
			}
		}
		return rpcOK(m.ID, map[string]any{
			"protocolVersion": v,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "pinboard", "title": "Pinboard", "version": BuildVersion()},
			"instructions":    instructions,
		})
	case "ping":
		return rpcOK(m.ID, map[string]any{})
	case "tools/list":
		return rpcOK(m.ID, map[string]any{"tools": Tools()})
	case "tools/call":
		var p struct {
			Name      string                     `json:"name"`
			Arguments map[string]json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(m.Params, &p); err != nil {
			return rpcError(m.ID, -32602, "invalid params: "+err.Error())
		}
		if !knownTool(p.Name) {
			return rpcError(m.ID, -32602, fmt.Sprintf("unknown tool %q", p.Name))
		}
		result, err := s.call(p.Name, p.Arguments, agent)
		var pe *pinboard.Error
		switch {
		case err == nil:
			return rpcOK(m.ID, toolResult(result, false))
		case errors.As(err, &pe):
			return rpcOK(m.ID, toolResult(map[string]string{"error": pe.Msg}, true))
		default:
			log.Printf("pinboard: mcp %s: %v", p.Name, err)
			return rpcError(m.ID, -32603, err.Error())
		}
	default:
		return rpcError(m.ID, -32601, "method not found: "+m.Method)
	}
}

func toolResult(v any, isError bool) map[string]any {
	text, _ := json.Marshal(v)
	return map[string]any{
		"content":           []map[string]any{{"type": "text", "text": string(text)}},
		"structuredContent": v,
		"isError":           isError,
	}
}

func knownTool(name string) bool {
	for _, t := range toolNames() {
		if t == name {
			return true
		}
	}
	return false
}

func toolNames() []string {
	var names []string
	for _, k := range pinboard.Kinds {
		names = append(names, "pin_"+k)
	}
	return append(names, "pin_update", "pin_remove", "board_read", "board_take", "board_claim", "board_transfer")
}

func toolErr(format string, a ...any) error {
	return &pinboard.Error{Status: 400, Msg: fmt.Sprintf(format, a...)}
}

// takeArgs decodes the named arguments into targets, refusing arguments the tool doesn't take
func takeArgs(args map[string]json.RawMessage, targets map[string]any) error {
	for k := range args {
		if _, ok := targets[k]; !ok {
			return toolErr("%s: this tool doesn't take it", k)
		}
	}
	for k, t := range targets {
		if raw, ok := args[k]; ok {
			if err := json.Unmarshal(raw, t); err != nil {
				return toolErr("%s: %v", k, err)
			}
		}
	}
	return nil
}

func (s *Server) call(name string, args map[string]json.RawMessage, agent string) (any, error) {
	if agent == "" {
		return nil, toolErr("no agent: the MCP URL needs ?agent=<agent ID>, which the host bridge puts there")
	}
	if n := utf8.RuneCountInString(agent); n > pinboard.AgentMax {
		return nil, toolErr("agent: the agent ID in ?agent= has %d characters, over the %d an agent ID may have", n, pinboard.AgentMax)
	}
	if strings.ContainsAny(agent, "\r\n") {
		return nil, toolErr("agent: the agent ID in ?agent= is one line, no line breaks")
	}
	if args == nil {
		args = map[string]json.RawMessage{}
	}
	if kind, ok := strings.CutPrefix(name, "pin_"); ok && pinboard.Actions[kind] != nil {
		var from string
		if raw, ok := args["name"]; ok {
			if err := json.Unmarshal(raw, &from); err != nil {
				return nil, toolErr("name: %v", err)
			}
			delete(args, "name")
		}
		var c pinboard.Content
		if err := pinboard.ParseContent(kind, args, &c); err != nil {
			return nil, err
		}
		board, pin, err := s.store.AddPin(agent, kind, c, from)
		if err != nil {
			return nil, err
		}
		return map[string]string{"board": board, "pin": pin}, nil
	}
	switch name {
	case "pin_update":
		var pin string
		if raw, ok := args["pin"]; ok {
			if err := json.Unmarshal(raw, &pin); err != nil {
				return nil, toolErr("pin: %v", err)
			}
		}
		if pin == "" {
			return nil, toolErr("pin: required")
		}
		delete(args, "pin")
		rev, stale, repinned, err := s.store.UpdatePin(agent, pin, args)
		if err != nil {
			return nil, err
		}
		out := map[string]any{"pin": pin, "revision": rev}
		if stale {
			out["stale"] = true
		}
		if repinned {
			out["repinned"] = "the user had dismissed this status pin; it is on the board again with this update"
		}
		return out, nil
	case "pin_remove":
		var pins []string
		var reason string
		if err := takeArgs(args, map[string]any{"pins": &pins, "reason": &reason}); err != nil {
			return nil, err
		}
		removed, answers, missing, err := s.store.RemovePins(agent, pins, reason)
		if err != nil {
			return nil, err
		}
		out := map[string]any{"removed": removed}
		if removed == nil {
			out["removed"] = []string{}
		}
		if len(answers) > 0 {
			out["answers"] = answers
		}
		if len(missing) > 0 {
			out["missing"] = missing
		}
		return out, nil
	case "board_read":
		if err := takeArgs(args, map[string]any{}); err != nil {
			return nil, err
		}
		return s.store.Read(agent)
	case "board_take":
		var pins []string
		var count int
		var inline bool
		if err := takeArgs(args, map[string]any{"pins": &pins, "count": &count, "inline": &inline}); err != nil {
			return nil, err
		}
		return s.store.Take(agent, pins, count, inline)
	case "board_claim":
		var board string
		if err := takeArgs(args, map[string]any{"board": &board}); err != nil {
			return nil, err
		}
		return s.store.Claim(agent, strings.TrimSpace(board))
	case "board_transfer":
		var to string
		if err := takeArgs(args, map[string]any{"agent": &to}); err != nil {
			return nil, err
		}
		board, err := s.store.Transfer(agent, strings.TrimSpace(to))
		if err != nil {
			return nil, err
		}
		return map[string]string{"board": board, "owner": strings.TrimSpace(to)}, nil
	}
	return nil, toolErr("unknown tool %q", name)
}

type obj = map[string]any

func str(desc string, max int) obj {
	o := obj{"type": "string", "description": desc}
	if max > 0 {
		o["maxLength"] = max
	}
	return o
}

func object(props obj, required ...string) obj {
	o := obj{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		o["required"] = required
	}
	return o
}

func array(items obj, desc string, max int) obj {
	o := obj{"type": "array", "items": items, "description": desc}
	if max > 0 {
		o["maxItems"] = max
	}
	return o
}

// contentProps are the schemas of every content field; a pin tool takes those of its kind
func contentProps() obj {
	return obj{
		"summary": str("What the pin is about: plain text, one line, fits on a card.", pinboard.SummaryMax),
		"detail":  str("Markdown, shown folded under the summary: context, tradeoffs, what you tried. Raw text, not JSON-escaped: write real line breaks and plain quotes, since a \\n or \\\" shows as typed.", pinboard.DetailMax),
		"links": array(object(obj{
			"kind":   obj{"type": "string", "enum": pinboard.LinkKinds},
			"target": str("issue: an issue ID of your tracker, or the http(s) URL of the issue; commit: owner/repo@sha; file: path or path:line; message: a message ID of this session; transcript: a file path or session ID; url: an http(s) URL.", pinboard.LinkTargetMax),
			"label":  str("", pinboard.LinkLabelMax),
		}, "kind", "target"), "Point at your output, artifacts and files. A press opens a url on every host; a commit on GitHub and the agent of a message or transcript open where the host can; the rest is shown or copied.", pinboard.LinksMax),
		"options": array(object(obj{
			"id":          str("Short stable ID, returned as the choice.", pinboard.OptionIDMax),
			"label":       str("", pinboard.OptionLabelMax),
			"description": str("", pinboard.OptionDescriptionMax),
		}, "id", "label"), "Shortcut answers; a typed answer is always taken too.", pinboard.OptionsMax),
		"multiple":   obj{"type": "boolean", "description": "Let the user pick several options; the answer then has choices in place of choice. Needs at least 2 options."},
		"maxChoices": obj{"type": "integer", "minimum": 2, "maximum": pinboard.OptionsMax, "description": "With multiple: at most this many options, from 2 up to the number of options; left out for no limit."},
		"badge":      obj{"type": "string", "enum": pinboard.Badges, "description": "blocker: your work waits on the answer. default: you go on with the default stated in detail unless the user answers. later: needed before a point you name. Leave out when none fits."},
		"attachments": array(object(obj{
			"name":    str("", pinboard.AttachmentNameMax),
			"type":    obj{"type": "string", "enum": []string{"diff", "text", "image"}},
			"content": str("For diff and text. Raw text, not JSON-escaped: write real line breaks and plain quotes, since a \\n or \\\" shows as typed.", pinboard.AttachmentContentMax),
			"path":    str("For image: absolute path of a PNG, JPEG, WebP or GIF of at most 5 MB, read when pinned.", 0),
		}, "name", "type"), "What the change changes.", pinboard.AttachmentsMax),
		"command": str("A command for the user to run, shown with a copy button.", pinboard.CommandMax),
		"paste":   obj{"type": "boolean", "description": "Show a box for pasting the output back."},
		"warning": str("Shown beside the paste box, for example: check the output for private data.", pinboard.WarningMax),
		"source": object(obj{
			"agent":      str("Agent ID of the worker that asked.", pinboard.AgentMax),
			"name":       str("", pinboard.NameMax),
			"transcript": str("Transcript of the worker: a file path or session ID.", pinboard.LinkTargetMax),
		}, "agent"),
	}
}

// Tools lists every tool with its input schema, caps included
func Tools() []obj {
	props := contentProps()
	var tools []obj
	for _, kind := range pinboard.Kinds {
		p := obj{"name": str("Who pins, shown on the pin.", pinboard.NameMax)}
		for _, f := range pinboard.ContentFields(kind) {
			p[f] = props[f]
		}
		req := []string{"summary"}
		if kind == pinboard.KindQuestion {
			req = append(req, "source")
		}
		tools = append(tools, obj{
			"name": "pin_" + kind, "description": descriptions["pin_"+kind],
			"inputSchema": object(p, req...),
			"annotations": obj{"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false},
		})
	}
	update := obj{"pin": str("The pin ID.", 0)}
	for k, v := range props {
		update[k] = v
	}
	update["maxChoices"] = obj{"type": []string{"integer", "null"}, "minimum": 2, "maximum": pinboard.OptionsMax, "description": "As for the pin tools; null takes the limit off, and so does multiple: false. Left out, the limit stays: an update that leaves fewer options than the limit gives a lower one or null."}
	update["badge"] = obj{"type": "string", "enum": append([]string{""}, pinboard.Badges...), "description": "As for the pin tools; an empty string takes the badge off."}
	more := []obj{
		{"name": "pin_update", "inputSchema": object(update, "pin"),
			"annotations": obj{"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false}},
		{"name": "pin_remove", "inputSchema": object(obj{
			"pins":   obj{"type": "array", "items": obj{"type": "string"}, "minItems": 1, "description": "Pin IDs."},
			"reason": str("Why, for the log of the core; shown to nobody.", pinboard.ReasonMax),
		}, "pins"), "annotations": obj{"readOnlyHint": false, "destructiveHint": true, "openWorldHint": false}},
		{"name": "board_read", "inputSchema": object(obj{}),
			"annotations": obj{"readOnlyHint": true, "openWorldHint": false}},
		{"name": "board_take", "inputSchema": object(obj{
			"pins":   obj{"type": "array", "items": obj{"type": "string"}, "description": "Pin IDs whose answers to take; leave out for every answer."},
			"count":  obj{"type": "integer", "minimum": 0, "description": "Take at most this many, in board order; 0 or left out for no limit."},
			"inline": obj{"type": "boolean", "description": "Hand large answers over in full instead of saving them to a file, for an agent that can't read files of the host the core runs on."},
		}), "annotations": obj{"readOnlyHint": false, "destructiveHint": true, "openWorldHint": false}},
		{"name": "board_claim", "inputSchema": object(obj{
			"board": str("The board ID to take over; leave out to create your own.", 0),
		}), "annotations": obj{"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false}},
		{"name": "board_transfer", "inputSchema": object(obj{
			"agent": str("Agent ID to hand the board to.", pinboard.AgentMax),
		}, "agent"), "annotations": obj{"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false}},
	}
	for _, t := range more {
		t["description"] = descriptions[t["name"].(string)]
		tools = append(tools, t)
	}
	return tools
}

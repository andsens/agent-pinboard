package pinboard

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const me = "agent-1"

func open(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	return s, dir
}

// must gives v, failing the test run on err (Go passes a multi-value call only as the whole argument list)
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func ok(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func refused(t *testing.T, err error, want string) {
	t.Helper()
	var pe *Error
	if !errors.As(err, &pe) {
		t.Fatalf("want a refusal containing %q, got %v", want, err)
	}
	if !strings.Contains(pe.Msg, want) {
		t.Fatalf("want a refusal containing %q, got %q", want, pe.Msg)
	}
}

func pin(t *testing.T, s *Store, agent, kind string, c Content) (string, string) {
	t.Helper()
	b, p, err := s.AddPin(agent, kind, c, "")
	if err != nil {
		t.Fatal(err)
	}
	return b, p
}

func decision(summary string) Content {
	return Content{Summary: summary, Options: []Option{{ID: "a", Label: "A"}, {ID: "b", Label: "B"}}}
}

func fields(t *testing.T, v map[string]any) map[string]json.RawMessage {
	out := map[string]json.RawMessage{}
	for k, x := range v {
		data, err := json.Marshal(x)
		ok(t, err)
		out[k] = data
	}
	return out
}

func pinIDs(b *Board) []string {
	var ids []string
	for _, p := range b.Pins {
		ids = append(ids, p.ID)
	}
	return ids
}

func TestQueueAndFlush(t *testing.T) {
	s, _ := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("Which one?"))
	_, p2 := pin(t, s, me, KindDecision, decision("Unanswered"))
	_, p3 := pin(t, s, me, KindStatus, Content{Summary: "3/5 green"})
	ok(t, s.PutDraft(board, p1, Reply{Text: "maybe a"}))
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a", Text: "A, keep it simple"}))
	ok(t, s.PutAnswer(board, p3, Reply{Action: "dismiss"}))

	b := must(s.Get(board))
	if b.Pins[0].Draft != nil || b.Pins[0].Answer == nil || b.Pins[0].Answer.At == nil {
		t.Fatalf("answer should clear the draft and be queued: %+v", b.Pins[0])
	}
	if l := s.List(); l[0].Queued != 1 || l[0].Pins != 2 {
		t.Fatalf("a dismissed status pin leaves at once, with nothing queued: %+v", l)
	}

	text, answers, err := s.Flush(board)
	ok(t, err)
	if len(answers) != 1 || answers[0].Pin != p1 || answers[0].Label != "A" {
		t.Fatalf("answers: %+v", answers)
	}
	want := "Pinboard answers (1), board " + board + ":\n\n" +
		"p1 decision \"Which one?\": answer\nOption: A\n> A, keep it simple\n"
	if text != want {
		t.Fatalf("flush text:\n%s\nwant:\n%s", text, want)
	}
	b = must(s.Get(board))
	if got := pinIDs(b); len(got) != 1 || got[0] != p2 {
		t.Fatalf("answered pins should leave, unanswered stay: %v", got)
	}
	if b.FlushedAt == nil {
		t.Fatal("flush time not recorded")
	}
	text, answers, err = s.Flush(board)
	ok(t, err)
	if text != "" || len(answers) != 0 {
		t.Fatalf("second flush should be empty: %q %v", text, answers)
	}
}

func TestReadAndTake(t *testing.T) {
	s, _ := open(t)
	if r := must(s.Read(me)); r.Board != nil || r.Pins != nil {
		t.Fatalf("no board: %+v", r)
	}
	board, p1 := pin(t, s, me, KindTask, Content{Summary: "Rebuild", Command: "make", Paste: true})
	_, p2 := pin(t, s, me, KindDecision, decision("Later"))
	_, p3 := pin(t, s, me, KindDecision, decision("Third"))
	_, p4 := pin(t, s, me, KindDecision, decision("Fourth"))
	ok(t, s.PutAnswer(board, p1, Reply{Action: "done", Output: "built\nok"}))
	ok(t, s.PutDraft(board, p2, Reply{Choice: "b"}))
	ok(t, s.PutAnswer(board, p3, Reply{Action: "answer", Choice: "a"}))
	ok(t, s.PutAnswer(board, p4, Reply{Action: "rephrase", Text: "shorter"}))

	// reading consumes nothing
	for range 2 {
		r := must(s.Read(me))
		if *r.Board != board || r.Queued != 3 || len(r.Pins) != 4 || !r.Pins[0].Queued || !r.Pins[1].Draft || r.Pins[1].Queued {
			t.Fatalf("read: %+v", r)
		}
	}

	// take one by pin ID, then one by count
	tk := must(s.Take(me, []string{p3, p2}, 0, false))
	if len(tk.Answers) != 1 || tk.Answers[0].Pin != p3 || tk.Left != 2 || len(tk.Missing) != 1 || tk.Missing[0] != p2 {
		t.Fatalf("take by pin: %+v", tk)
	}
	tk = must(s.Take(me, nil, 1, false))
	if len(tk.Answers) != 1 || tk.Answers[0].Pin != p1 || tk.Answers[0].Output != "built\nok" || tk.Left != 1 {
		t.Fatalf("take by count: %+v", tk)
	}
	tk = must(s.Take(me, nil, 0, false))
	if len(tk.Answers) != 1 || tk.Answers[0].Action != "rephrase" || tk.Left != 0 {
		t.Fatalf("take the rest: %+v", tk)
	}
	if got := strings.Join(pinIDs(must(s.Get(board))), " "); got != p2+" "+p4 {
		t.Fatalf("taken pins leave, a rephrase stays: %s", got)
	}
	if tk = must(s.Take(me, nil, 0, false)); len(tk.Answers) != 0 {
		t.Fatal("an answer is taken once")
	}
	// Go after an agent take: nothing the agent took can come back
	if _, answers, _ := s.Flush(board); len(answers) != 0 {
		t.Fatal("queue should be empty")
	}
	if n := must(s.Unflush(board, []AnswerOut{{Pin: p3, Action: "answer", Choice: "a", Revision: 1}})); n != 0 {
		t.Fatal("no requeuing of what an agent took")
	}
}

func TestFlushTextMarksStaleAndSource(t *testing.T) {
	text := FlushText("b-1", []AnswerOut{{
		Pin: "p6", Kind: KindQuestion, Summary: "Keep?", Action: "answer", Revision: 1, PinRevision: 2,
		Text: "Keep,\nbut grey", Source: &Source{Agent: "w1", Name: "Worker"},
	}, {
		Pin: "p7", Kind: KindTask, Summary: "Run it", Action: "done", Revision: 1, PinRevision: 1,
		Output: "ok\n2 passed",
	}})
	for _, want := range []string{
		`p6 question "Keep?" (relayed from w1, Worker): answer`,
		"> Keep,\n> but grey\n(answered against revision 1, now 2)\n",
		"Output:\n> ok\n> 2 passed\n",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("flush text lacks %q:\n%s", want, text)
		}
	}
}

func TestRephraseWithDraft(t *testing.T) {
	s, _ := open(t)
	board, p := pin(t, s, me, KindDecision, decision("Unclear question"))
	ok(t, s.PutAnswer(board, p, Reply{Action: "rephrase", Text: "What would v1 lose?"}))
	_, answers, err := s.Flush(board)
	ok(t, err)
	if len(answers) != 1 || answers[0].Action != "rephrase" || answers[0].Text != "What would v1 lose?" {
		t.Fatalf("answers: %+v", answers)
	}
	b := must(s.Get(board))
	if len(b.Pins) != 1 || b.Pins[0].Rephrase == nil || b.Pins[0].Rephrase.Note != "What would v1 lose?" {
		t.Fatalf("rephrase should stay with the note: %+v", b.Pins[0])
	}
	// The user starts typing against the old wording
	ok(t, s.PutDraft(board, p, Reply{Text: "Half typed", Choice: "a"}))

	rev, stale, _, err := s.UpdatePin(me, p, fields(t, map[string]any{"summary": "Clear question"}))
	ok(t, err)
	if rev != 2 || !stale {
		t.Fatalf("rev %d stale %v", rev, stale)
	}
	b = must(s.Get(board))
	q := b.Pins[0]
	if q.ID != p || q.Summary != "Clear question" || !q.Changed || q.Rephrase != nil {
		t.Fatalf("updated pin: %+v", q)
	}
	if q.Previous == nil || q.Previous.Revision != 1 || q.Previous.Summary != "Unclear question" || len(q.Previous.Options) != 2 {
		t.Fatalf("previous: %+v", q.Previous)
	}
	if q.Draft == nil || q.Draft.Revision != 1 || q.Draft.Text != "Half typed" {
		t.Fatalf("draft should be kept against revision 1: %+v", q.Draft)
	}
	if len(q.Options) != 2 {
		t.Fatal("options not given should stay")
	}
	ok(t, s.Seen(board, p))
	if must(s.Get(board)).Pins[0].Changed {
		t.Fatal("seen should clear changed")
	}
}

func TestQueuedAnswerSurvivesUpdate(t *testing.T) {
	s, _ := open(t)
	board, p := pin(t, s, me, KindApproval, Content{Summary: "Bind it", Attachments: []Attachment{{Name: "d", Type: "diff", Content: "+x"}}})
	ok(t, s.PutAnswer(board, p, Reply{Action: "approve"}))
	_, stale, _, err := s.UpdatePin(me, p, fields(t, map[string]any{"detail": "more"}))
	ok(t, err)
	if !stale {
		t.Fatal("queued answer under an update is stale")
	}
	text, _, err := s.Flush(board)
	ok(t, err)
	if !strings.Contains(text, "(answered against revision 1, now 2)") {
		t.Fatalf("flush text:\n%s", text)
	}
}

func TestStatusUpdateIsNotHighlighted(t *testing.T) {
	s, _ := open(t)
	board, p := pin(t, s, me, KindStatus, Content{Summary: "1/5"})
	for i := 0; i < 3; i++ {
		_, _, _, err := s.UpdatePin(me, p, fields(t, map[string]any{"summary": "more"}))
		ok(t, err)
	}
	q := must(s.Get(board)).Pins[0]
	if q.Revision != 4 || q.Changed {
		t.Fatalf("status: %+v", q)
	}
	_, _, _, err := s.UpdatePin(me, p, fields(t, map[string]any{"options": []Option{{ID: "a", Label: "A"}}}))
	refused(t, err, "options: a status pin doesn't take")
}

func TestCriticalRules(t *testing.T) {
	s, _ := open(t)
	board, crit := pin(t, s, me, KindCritical, Content{Summary: "Token in the log"})
	_, other := pin(t, s, me, KindStatus, Content{Summary: "x"})

	_, _, _, err := s.RemovePins(me, []string{other, crit}, "")
	refused(t, err, "critical")
	if len(must(s.Get(board)).Pins) != 2 {
		t.Fatal("a refused remove must change nothing")
	}
	_, _, _, err = s.UpdatePin(me, crit, fields(t, map[string]any{"summary": "never mind"}))
	refused(t, err, "critical")
	refused(t, s.PutAnswer(board, crit, Reply{Action: "dismiss"}), "acknowledge")

	ok(t, s.PutAnswer(board, crit, Reply{Action: "acknowledge", Text: "rotated"}))
	_, _, err = s.Flush(board)
	ok(t, err)
	if got := pinIDs(must(s.Get(board))); len(got) != 1 || got[0] != other {
		t.Fatalf("acknowledged critical pin should leave: %v", got)
	}
}

// A board stored while the kind was called leak loads with critical pins, under the same rules
func TestLeakLoadsAsCritical(t *testing.T) {
	s, dir := open(t)
	board, crit := pin(t, s, me, KindCritical, Content{Summary: "Token in the log"})
	file := filepath.Join(dir, "boards", board+".json")
	data, err := os.ReadFile(file)
	ok(t, err)
	old := strings.Replace(string(data), `"kind": "critical"`, `"kind": "leak"`, 1)
	if old == string(data) {
		old = strings.Replace(string(data), `"kind":"critical"`, `"kind":"leak"`, 1)
	}
	if old == string(data) {
		t.Fatalf("no critical kind in the stored board: %s", data)
	}
	ok(t, os.WriteFile(file, []byte(old), 0o600))

	s2, err := Open(dir)
	ok(t, err)
	b := must(s2.Get(board))
	if len(b.Pins) != 1 || b.Pins[0].Kind != KindCritical {
		t.Fatalf("leak should load as critical: %+v", b.Pins)
	}
	_, _, _, err = s2.RemovePins(me, []string{crit}, "")
	refused(t, err, "critical")
	ok(t, s2.PutAnswer(board, crit, Reply{Action: "acknowledge"}))
	data, err = os.ReadFile(file)
	ok(t, err)
	if strings.Contains(string(data), "leak") {
		t.Fatalf("the next write should store critical: %s", data)
	}
}

// A board stored with pins of a kind the core doesn't know (an older or newer core wrote it) loads with them: the
// board reads and saves, a stored answer is flushed, the user can't answer one, and the agent can't change one but
// can remove it
func TestPinsOfAnUnknownKindLoad(t *testing.T) {
	s, dir := open(t)
	board, odd := pin(t, s, me, KindStatus, Content{Summary: "Pick some"})
	_, answered := pin(t, s, me, KindStatus, Content{Summary: "Picked"})
	_, kept := pin(t, s, me, KindDecision, decision("Keep?"))
	file := filepath.Join(dir, "boards", board+".json")
	var raw map[string]any
	data, err := os.ReadFile(file)
	ok(t, err)
	ok(t, json.Unmarshal(data, &raw))
	for _, p := range raw["pins"].([]any)[:2] {
		p := p.(map[string]any)
		p["kind"], p["html"] = "html", "<p>pick</p>"
	}
	raw["pins"].([]any)[0].(map[string]any)["draft"] = map[string]any{"revision": 1, "text": "half"}
	raw["pins"].([]any)[1].(map[string]any)["answer"] = map[string]any{"action": "answer", "revision": 1, "text": "a and b"}
	data, err = json.Marshal(raw)
	ok(t, err)
	ok(t, os.WriteFile(file, data, 0o600))

	s2, err := Open(dir)
	ok(t, err)
	b := must(s2.Get(board))
	if len(b.Pins) != 3 || b.Pins[0].ID != odd || b.Pins[0].Kind != "html" || b.Pins[2].ID != kept {
		t.Fatalf("the board should load with the html pins: %+v", b.Pins)
	}
	if l := s2.List(); len(l) != 1 || l[0].Pins != 3 || l[0].Queued != 1 {
		t.Fatalf("list: %+v", l)
	}
	if r := must(s2.Read(me)); len(r.Pins) != 3 || r.Pins[0].Kind != "html" || !r.Pins[0].Draft || !r.Pins[1].Queued {
		t.Fatalf("read: %+v", r.Pins)
	}
	refused(t, s2.PutAnswer(board, odd, Reply{Action: "dismiss"}), "a html pin takes")
	_, _, _, err = s2.UpdatePin(me, odd, fields(t, map[string]any{"summary": "Other"}))
	refused(t, err, `unknown kind "html"`)
	text, _, err := s2.Flush(board)
	ok(t, err)
	if want := answered + ` html "Picked": answer` + "\n> a and b\n"; !strings.Contains(text, want) {
		t.Fatalf("flush text lacks %q: %s", want, text)
	}
	_, next := pin(t, s2, me, KindStatus, Content{Summary: "Next"})
	if data, err = os.ReadFile(file); err != nil || !strings.Contains(string(data), `"kind": "html"`) || !strings.Contains(string(data), next) {
		t.Fatalf("the board should save with the html pin: %s, %v", data, err)
	}
	removed, _, _, err := s2.RemovePins(me, []string{odd}, "")
	ok(t, err)
	if len(removed) != 1 || len(must(s2.Get(board)).Pins) != 2 {
		t.Fatalf("the agent should remove the html pin: %v", removed)
	}
}

func TestRemoveHandsOverAnswer(t *testing.T) {
	s, _ := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("One"))
	_, p2 := pin(t, s, me, KindDecision, decision("Two"))
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "b"}))
	ok(t, s.PutDraft(board, p2, Reply{Text: "x"}))
	removed, answers, missing, err := s.RemovePins(me, []string{p1, p2, "p99"}, "moot")
	ok(t, err)
	if len(removed) != 2 || len(answers) != 1 || answers[0].Choice != "b" || answers[0].Label != "B" || len(missing) != 1 {
		t.Fatalf("removed %v answers %+v missing %v", removed, answers, missing)
	}
	_, p3 := pin(t, s, me, KindStatus, Content{Summary: "x"})
	if p3 != "p3" {
		t.Fatalf("pin IDs are never reused: got %s", p3)
	}
}

func TestClaimAndTransfer(t *testing.T) {
	s, _ := open(t)
	old, p1 := pin(t, s, "old", KindDecision, decision("Q"))
	ok(t, s.PutAnswer(old, p1, Reply{Action: "answer", Text: "yes"}))

	// a new session with an empty board of its own claims the board of the old one
	empty := must(s.Claim("new", "")).Board
	r := must(s.Claim("new", old))
	if r.Board != old || r.From != "old" || r.Pins != 1 {
		t.Fatalf("claim: %+v", r)
	}
	if _, err := s.Get(empty); err == nil {
		t.Fatal("the empty board of the claimant should be deleted")
	}
	b := must(s.Get(old))
	if b.Owner != "new" || b.Pins[0].Answer == nil {
		t.Fatalf("board should move whole: %+v", b)
	}
	if s.OwnedBy("old") != "" {
		t.Fatal("old owner owns no board after a claim")
	}
	fresh, _ := pin(t, s, "old", KindStatus, Content{Summary: "back"})
	if fresh == old {
		t.Fatal("next pin of the old owner creates a new board")
	}

	// old now owns a board with pins: it can't claim or receive another
	_, err := s.Claim("old", old)
	refused(t, err, fresh)
	_, err = s.Transfer("new", "old")
	refused(t, err, fresh)
	var pe *Error
	if errors.As(err, &pe); pe.Status != 409 {
		t.Fatalf("status %d", pe.Status)
	}

	to := must(s.Transfer("new", "third"))
	if to != old || must(s.Get(old)).Owner != "third" || s.OwnedBy("new") != "" {
		t.Fatal("transfer")
	}
	_, err = s.Transfer("new", "x")
	refused(t, err, "own no board")

	b = must(s.SetOwner(old, ""))
	if b.Owner != "" || s.OwnedBy("third") != "" {
		t.Fatal("unowned")
	}
	r = must(s.Claim("third", ""))
	if r.Board == old || r.Name != "" {
		t.Fatalf("claim without board creates one: %+v", r)
	}
	n := must(s.SetName(r.Board, "The session"))
	if n.Name != "The session" || must(s.SetName(r.Board, "")).Name != "" {
		t.Fatalf("set name: %+v", n)
	}
	_, err = s.SetName(r.Board, "two\nlines")
	refused(t, err, "one line")
}

func TestPersistenceAcrossRestart(t *testing.T) {
	s, dir := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("Q"))
	_, p2 := pin(t, s, me, KindTask, Content{Summary: "Do it"})
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a"}))
	ok(t, s.PutDraft(board, p2, Reply{Text: "half"}))
	_, _, _, err := s.RemovePins(me, []string{p2}, "")
	ok(t, err)
	must(s.SetName(board, "named"))

	files, _ := filepath.Glob(filepath.Join(dir, "boards", "*"))
	if len(files) != 1 || filepath.Base(files[0]) != board+".json" {
		t.Fatalf("one file per board, no temporaries: %v", files)
	}

	s2, err := Open(dir)
	ok(t, err)
	b := must(s2.Get(board))
	if b.Owner != me || b.Name != "named" || len(b.Pins) != 1 || b.Pins[0].Answer == nil || b.Pins[0].Answer.Choice != "a" {
		t.Fatalf("after restart: %+v", b)
	}
	if s2.OwnedBy(me) != board {
		t.Fatal("ownership lost")
	}
	_, p3 := pin(t, s2, me, KindStatus, Content{Summary: "x"})
	if p3 != "p3" {
		t.Fatalf("pin counter lost: %s", p3)
	}
	text, _, err := s2.Flush(board)
	ok(t, err)
	if !strings.Contains(text, "Option: A") {
		t.Fatalf("queue lost: %q", text)
	}

	ok(t, s2.Delete(board))
	if _, err := os.Stat(filepath.Join(dir, "boards", board+".json")); !os.IsNotExist(err) {
		t.Fatal("delete should remove the file")
	}
}

func TestUnflush(t *testing.T) {
	s, _ := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("One"))
	_, p2 := pin(t, s, me, KindDecision, decision("Two"))
	_, p3 := pin(t, s, me, KindDecision, decision("Three"))
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a"}))
	ok(t, s.PutAnswer(board, p2, Reply{Action: "rephrase", Text: "clearer"}))
	_, answers, err := s.Flush(board)
	ok(t, err)
	n := must(s.Unflush(board, answers))
	if n != 2 {
		t.Fatalf("restored %d", n)
	}
	b := must(s.Get(board))
	if got := strings.Join(pinIDs(b), " "); got != p1+" "+p2+" "+p3 {
		t.Fatalf("pins should come back in place: %s", got)
	}
	if b.Pins[0].Answer == nil || b.Pins[1].Answer == nil || b.Pins[1].Rephrase != nil {
		t.Fatalf("answers should be queued again: %+v %+v", b.Pins[0], b.Pins[1])
	}
	if n := must(s.Unflush(board, answers)); n != 0 {
		t.Fatal("a pin with an answer keeps it")
	}
}

func TestCaps(t *testing.T) {
	s, _ := open(t)
	long := strings.Repeat("x", 161)
	_, _, err := s.AddPin(me, KindStatus, Content{Summary: long}, "")
	refused(t, err, "summary: at most 160 characters (got 161)")
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: strings.Repeat("ø", 160)}, "")
	ok(t, err) // characters, not bytes
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: "two\nlines"}, "")
	refused(t, err, "one line")
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: "x", Detail: strings.Repeat("x", 4001)}, "")
	refused(t, err, "detail: at most 4000")
	opts := make([]Option, 7)
	for i := range opts {
		opts[i] = Option{ID: string(rune('a' + i)), Label: "l"}
	}
	_, _, err = s.AddPin(me, KindDecision, Content{Summary: "x", Options: opts}, "")
	refused(t, err, "options: at most 6")
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: "x", Links: []Link{{Kind: "url", Target: "javascript:alert(1)"}}}, "")
	refused(t, err, "http or https")
	_, _, err = s.AddPin(me, KindQuestion, Content{Summary: "x"}, "")
	refused(t, err, "source: required")
	_, _, err = s.AddPin(me, "html", Content{Summary: "x"}, "")
	refused(t, err, "kind")
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: "x"}, strings.Repeat("n", 61))
	refused(t, err, "name: at most 60")
	err = ParseContent(KindCritical, fields(t, map[string]any{"command": "ls"}), &Content{})
	refused(t, err, "command: a critical pin doesn't take")

	board, p := pin(t, s, me, KindDecision, decision("Q"))
	refused(t, s.PutAnswer(board, p, Reply{Action: "answer", Text: strings.Repeat("x", 4001)}), "text: at most 4000")
	refused(t, s.PutAnswer(board, p, Reply{Action: "answer", Choice: "zzz"}), "isn't an option")
	refused(t, s.PutAnswer(board, p, Reply{Action: "answer"}), "an option, text or both")
	refused(t, s.PutAnswer(board, p, Reply{Action: "done"}), "takes answer, rephrase, dismiss")
}

func TestImageAttachment(t *testing.T) {
	s, dir := open(t)
	img := filepath.Join(t.TempDir(), "shot.png")
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 100)...)
	ok(t, os.WriteFile(img, png, 0o600))
	board, p := pin(t, s, me, KindApproval, Content{Summary: "Look", Attachments: []Attachment{{Name: "shot", Type: "image", Path: img}}})
	a := must(s.Get(board)).Pins[0].Attachments[0]
	if a.Path != "" || a.Size != int64(len(png)) {
		t.Fatalf("attachment: %+v", a)
	}
	path := must(s.AttachmentFile(board, p, 0))
	if got, _ := os.ReadFile(path); len(got) != len(png) || !strings.HasPrefix(path, filepath.Join(dir, "boards", board)) {
		t.Fatalf("stored image at %s", path)
	}
	txt := filepath.Join(t.TempDir(), "x.png")
	ok(t, os.WriteFile(txt, []byte("not an image"), 0o600))
	_, _, err := s.AddPin(me, KindApproval, Content{Summary: "x", Attachments: []Attachment{{Name: "x", Type: "image", Path: txt}}}, "")
	refused(t, err, "PNG, JPEG, WebP or GIF")

	ok(t, s.PutAnswer(board, p, Reply{Action: "approve"}))
	_, _, err = s.Flush(board)
	ok(t, err)
	if _, err := os.Stat(path); err != nil {
		t.Fatal("image should stay while the flush can be undone")
	}
}

func TestMultipleChoices(t *testing.T) {
	s, _ := open(t)
	three := []Option{{ID: "a", Label: "A"}, {ID: "b", Label: "B"}, {ID: "c", Label: "C"}}
	_, _, err := s.AddPin(me, KindDecision, Content{Summary: "x", MaxChoices: 2, Options: three}, "")
	refused(t, err, "maxChoices: only with multiple")
	_, _, err = s.AddPin(me, KindDecision, Content{Summary: "x", Multiple: true, MaxChoices: 4, Options: three}, "")
	refused(t, err, "maxChoices: from 2")
	_, _, err = s.AddPin(me, KindDecision, Content{Summary: "x", Multiple: true, Options: three[:1]}, "")
	refused(t, err, "multiple: needs at least 2 options")
	_, _, err = s.AddPin(me, KindTask, Content{Summary: "x", Multiple: true}, "")
	refused(t, err, "multiple: a task pin doesn't take this field")

	board, multi := pin(t, s, me, KindDecision, Content{Summary: "Which checks?", Multiple: true, MaxChoices: 2, Options: three})
	_, single := pin(t, s, me, KindDecision, decision("One"))
	refused(t, s.PutAnswer(board, single, Reply{Action: "answer", Choices: []string{"a"}}), "takes one option")
	refused(t, s.PutAnswer(board, multi, Reply{Action: "answer", Choice: "a"}), "takes several options")
	refused(t, s.PutAnswer(board, multi, Reply{Action: "answer", Choices: []string{"a", "b", "c"}}), "at most 2")
	refused(t, s.PutAnswer(board, multi, Reply{Action: "answer", Choices: []string{"a", "a"}}), "appears twice")
	refused(t, s.PutAnswer(board, multi, Reply{Action: "answer", Choices: []string{"z"}}), "isn't an option")
	refused(t, s.PutAnswer(board, multi, Reply{Action: "dismiss", Choices: []string{"a"}}), "only with the action answer")

	// an update that takes an option away drops it from the draft
	ok(t, s.PutDraft(board, multi, Reply{Choices: []string{"a", "c"}}))
	must4(s.UpdatePin(me, multi, fields(t, map[string]any{"options": three[:2]})))
	if d := must(s.Get(board)).Pins[0].Draft; len(d.Choices) != 1 || d.Choices[0] != "a" {
		t.Fatalf("draft choices after update: %+v", d)
	}

	ok(t, s.PutAnswer(board, multi, Reply{Action: "answer", Choices: []string{"a", "b"}, Text: "and lint"}))
	text, answers, err := s.Flush(board)
	ok(t, err)
	if len(answers) != 1 || len(answers[0].Labels) != 2 || answers[0].Labels[1] != "B" || answers[0].Choices[0] != "a" {
		t.Fatalf("answers: %+v", answers)
	}
	if !strings.Contains(text, "\"Which checks?\": answer\nOption: A\nOption: B\n> and lint\n") {
		t.Fatalf("flush text:\n%s", text)
	}
}

func must4[A, B, C any](a A, b B, c C, err error) {
	if err != nil {
		panic(err)
	}
}

func TestBadges(t *testing.T) {
	s, _ := open(t)
	c := decision("Q")
	c.Badge = "blocker"
	board, p := pin(t, s, me, KindDecision, c)
	_, _, err := s.AddPin(me, KindDecision, Content{Summary: "x", Badge: "urgent"}, "")
	refused(t, err, "badge: one of blocker, default, later")
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: "x", Badge: "later"}, "")
	refused(t, err, "badge: a status pin doesn't take this field")
	_, _, err = s.AddPin(me, KindQuestion, Content{Summary: "x", Badge: "default", Source: &Source{Agent: "w"}}, "")
	ok(t, err)

	// a badge keeps the pin in its place; pin_update changes it, an empty one takes it off
	_, p2 := pin(t, s, me, KindDecision, decision("R"))
	_, _, _, err = s.UpdatePin(me, p, fields(t, map[string]any{"badge": "later"}))
	ok(t, err)
	b := must(s.Get(board))
	if got := pinIDs(b); got[0] != p || got[2] != p2 || b.Pins[0].Badge != "later" || b.Pins[0].Previous.Badge != "blocker" {
		t.Fatalf("after update: %v, %+v", got, b.Pins[0])
	}
	_, _, _, err = s.UpdatePin(me, p, fields(t, map[string]any{"badge": ""}))
	ok(t, err)
	if b := must(s.Get(board)); b.Pins[0].Badge != "" {
		t.Fatalf("badge not cleared: %+v", b.Pins[0])
	}
}

func TestListAnsweredAt(t *testing.T) {
	s, _ := open(t)
	clock := time.Date(2026, 12, 1, 20, 0, 0, 0, time.UTC)
	s.Now = func() time.Time { return clock }
	board, p1 := pin(t, s, me, KindDecision, decision("One"))
	_, p2 := pin(t, s, me, KindDecision, decision("Two"))
	if l := s.List(); l[0].AnsweredAt != nil {
		t.Fatalf("nothing queued yet: %+v", l[0])
	}
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a"}))
	clock = clock.Add(2 * time.Second)
	ok(t, s.PutAnswer(board, p2, Reply{Action: "answer", Choice: "b"}))
	if l := s.List(); l[0].AnsweredAt == nil || !l[0].AnsweredAt.Equal(clock) {
		t.Fatalf("answeredAt should be the newest answer: %+v", l[0])
	}
	// replacing an answer moves it on
	clock = clock.Add(time.Second)
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "b"}))
	if l := s.List(); !l[0].AnsweredAt.Equal(clock) {
		t.Fatalf("a replaced answer counts: %+v", l[0])
	}
	ok(t, s.DeleteAnswer(board, p1))
	ok(t, s.DeleteAnswer(board, p2))
	if l := s.List(); l[0].AnsweredAt != nil {
		t.Fatalf("taken back: %+v", l[0])
	}
}

func TestListUnseen(t *testing.T) {
	s, _ := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("One"))
	_, p2 := pin(t, s, me, KindDecision, decision("Two"))
	_, st := pin(t, s, me, KindStatus, Content{Summary: "1/5"})
	unseen := func() int { return s.List()[0].Unseen }
	if n := unseen(); n != 2 {
		t.Fatalf("two new pins, the status pin left out: %d", n)
	}
	if b := must(s.Get(board)); !b.Pins[0].Unseen || b.Pins[0].Changed || b.Pins[2].Unseen {
		t.Fatalf("a new pin is unseen without the highlight; a status pin never: %+v", b.Pins)
	}
	ok(t, s.Seen(board, p1))
	ok(t, s.PutAnswer(board, p2, Reply{Action: "answer", Choice: "a"}))
	if n := unseen(); n != 0 {
		t.Fatalf("seen and answered: %d", n)
	}
	// an update of a status pin counts for nothing, one of an ask counts again
	must4(s.UpdatePin(me, st, fields(t, map[string]any{"summary": "2/5"})))
	if n := unseen(); n != 0 {
		t.Fatalf("status update: %d", n)
	}
	must4(s.UpdatePin(me, p1, fields(t, map[string]any{"summary": "One, clearer"})))
	if n := unseen(); n != 1 {
		t.Fatalf("changed pin: %d", n)
	}
	// a taken-back answer is the pin as it was: seen
	ok(t, s.DeleteAnswer(board, p2))
	if n := unseen(); n != 1 {
		t.Fatalf("taken back: %d", n)
	}
}

func TestLargeThreshold(t *testing.T) {
	if Large(AnswerOut{Text: strings.Repeat("é", LargeAnswer)}) {
		t.Fatal("2,000 characters are not large (characters, not bytes)")
	}
	if !Large(AnswerOut{Text: strings.Repeat("x", 1000), Output: strings.Repeat("y", 1001)}) {
		t.Fatal("text and output count together")
	}
}

func TestLargeAnswerSavedAtFlush(t *testing.T) {
	s, dir := open(t)
	board, p1 := pin(t, s, me, KindTask, Content{Summary: "Run the tests", Command: "go test", Paste: true})
	_, p2 := pin(t, s, me, KindDecision, decision("Small"))
	big := strings.Repeat("line of output\n", 200)
	ok(t, s.PutAnswer(board, p1, Reply{Action: "done", Output: big}))
	ok(t, s.PutAnswer(board, p2, Reply{Action: "answer", Choice: "a"}))

	text, answers, err := s.Flush(board)
	ok(t, err)
	path := filepath.Join(dir, "answers", board, "p1-r1.txt")
	data, err := os.ReadFile(path)
	ok(t, err)
	if string(data) != "Output:\n"+big {
		t.Fatalf("file:\n%s", data)
	}
	if len(answers) != 2 || answers[0].File != path || answers[0].Output != "" || answers[0].Size != len(data) {
		t.Fatalf("answers %+v", answers)
	}
	want := "Pinboard answers (2), board " + board + ":\n\n" +
		`p1 task "Run the tests": done, 3.0 kB of output in ` + path + "\n\n" +
		"p2 decision \"Small\": answer\nOption: A\n"
	if text != want {
		t.Fatalf("flush text:\n%s\nwant:\n%s", text, want)
	}
	if l := s.List(); l[0].Queued != 0 || l[0].Pins != 0 {
		t.Fatalf("a delivered large answer leaves the board: %+v", l)
	}
	r := must(s.Read(me))
	if len(r.Files) != 1 || r.Files[0] != (AnswerFile{Pin: p1, Revision: 1, Path: path, Size: int64(len(data))}) {
		t.Fatalf("read files: %+v", r.Files)
	}

	// a failed send puts the answer back in full and deletes the file
	if n := must(s.Unflush(board, answers)); n != 2 {
		t.Fatalf("unflush: %d", n)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("the file stays after unflush: %v", err)
	}
	tk := must(s.Take(me, []string{p1}, 0, true))
	if len(tk.Answers) != 1 || tk.Answers[0].Output != big || tk.Answers[0].File != "" {
		t.Fatalf("put back in full: %+v", tk.Answers)
	}
	if r = must(s.Read(me)); r.Files != nil {
		t.Fatalf("inline writes no file: %+v", r.Files)
	}

	// board_take saves a large answer it takes to a file and hands over path, size and head
	_, p3 := pin(t, s, me, KindDecision, decision("Long answer"))
	ok(t, s.PutAnswer(board, p3, Reply{Action: "answer", Text: strings.Repeat("line of text\n", 200)}))
	a := must(s.Take(me, []string{p3}, 0, false)).Answers[0]
	path = filepath.Join(dir, "answers", board, p3+"-r1.txt")
	data, err = os.ReadFile(path)
	ok(t, err)
	if a.File != path || a.Text != "" || a.Size != len(data) || a.Head != "Text:\n"+strings.Repeat("line of text\n", 7)[:len("line of text\n")*7-1] {
		t.Fatalf("take: %+v", a)
	}
	ok(t, os.Remove(path))
	if r = must(s.Read(me)); r.Files != nil {
		t.Fatalf("board_read lists only files on disk: %+v", r.Files)
	}
}

func TestAnswerFileSectionsAndDelete(t *testing.T) {
	s, dir := open(t)
	board, p := pin(t, s, me, KindTask, Content{Summary: "Run it", Paste: true})
	ok(t, s.PutAnswer(board, p, Reply{Action: "done", Text: "see output", Output: strings.Repeat("a", 2000)}))
	a := must(s.Take(me, nil, 0, false)).Answers[0]
	data, err := os.ReadFile(a.File)
	ok(t, err)
	want := "Text:\nsee output\n\nOutput:\n" + strings.Repeat("a", 2000) + "\n"
	if string(data) != want || a.Text != "" || a.Output != "" {
		t.Fatalf("file:\n%s", data)
	}
	// a large answer pin_remove hands over comes in full
	_, p2 := pin(t, s, me, KindDecision, decision("Gone"))
	ok(t, s.PutAnswer(board, p2, Reply{Action: "answer", Text: strings.Repeat("x", 2500)}))
	_, answers, _, err := s.RemovePins(me, []string{p2}, "")
	ok(t, err)
	if len(answers) != 1 || len(answers[0].Text) != 2500 {
		t.Fatalf("removed: %+v", answers)
	}
	ok(t, s.Delete(board))
	if _, err := os.Stat(filepath.Join(dir, "answers", board)); !os.IsNotExist(err) {
		t.Fatalf("files of a deleted board stay: %v", err)
	}
}

func TestStatusDismiss(t *testing.T) {
	s, _ := open(t)
	board, st := pin(t, s, me, KindStatus, Content{Summary: "3/5 green", Detail: "unit"})
	_, q := pin(t, s, me, KindDecision, decision("Q"))
	ok(t, s.PutAnswer(board, st, Reply{Action: "dismiss", Text: "seen it"}))
	b := must(s.Get(board))
	if got := pinIDs(b); len(got) != 1 || got[0] != q {
		t.Fatalf("a dismissed status pin leaves the board at once: %v", got)
	}
	if l := s.List(); l[0].Queued != 0 {
		t.Fatalf("a status dismiss queues nothing: %+v", l)
	}
	if text, _, _ := s.Flush(board); text != "" {
		t.Fatalf("nothing to flush: %q", text)
	}
	refused(t, s.DeleteAnswer(board, st), "no pin")

	// pin_update pins it again as a fresh status, with the content it had plus the update
	rev, stale, repinned, err := s.UpdatePin(me, st, fields(t, map[string]any{"summary": "4/5 green"}))
	ok(t, err)
	if rev != 2 || stale || !repinned {
		t.Fatalf("rev %d stale %v repinned %v", rev, stale, repinned)
	}
	b = must(s.Get(board))
	if got := pinIDs(b); len(got) != 2 || got[0] != st {
		t.Fatalf("repinned in its place by ID: %v", got)
	}
	p := b.Pins[0]
	if p.ID != st || p.Summary != "4/5 green" || p.Detail != "unit" || p.Previous != nil || p.Answer != nil || p.Changed || p.Unseen {
		t.Fatalf("repinned: %+v", p)
	}
	if len(b.Dismissed) != 0 {
		t.Fatalf("repinned pin should leave the dismissed list: %v", b.Dismissed)
	}
	_, _, repinned, err = s.UpdatePin(me, st, fields(t, map[string]any{"summary": "5/5 green"}))
	ok(t, err)
	if repinned {
		t.Fatal("an update of a pin on the board is no repin")
	}

	// pin_remove of a dismissed status pin forgets it
	ok(t, s.PutAnswer(board, st, Reply{Action: "dismiss"}))
	removed, _, missing, err := s.RemovePins(me, []string{st}, "done")
	ok(t, err)
	if len(removed) != 1 || len(missing) != 0 {
		t.Fatalf("removed %v missing %v", removed, missing)
	}
	_, _, _, err = s.UpdatePin(me, st, fields(t, map[string]any{"summary": "x"}))
	refused(t, err, "no pin")

	// the board keeps the latest DismissedMax
	for i := 0; i < DismissedMax+3; i++ {
		_, p := pin(t, s, me, KindStatus, Content{Summary: "s"})
		ok(t, s.PutAnswer(board, p, Reply{Action: "dismiss"}))
	}
	if n := len(must(s.Get(board)).Dismissed); n != DismissedMax {
		t.Fatalf("dismissed kept: %d", n)
	}
}

// boardJSON is a board as the store holds it, with the pins kept for unflush, which Get leaves out
func boardJSON(t *testing.T, s *Store, board string) string {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.boards[board]
	if b == nil {
		return "no board " + board
	}
	return string(must(json.Marshal(b)))
}

// TestFailedSaveChangesNothing breaks the save under each mutator in turn: a plain file takes the place of the boards
// directory, or a directory that of the board file, so images are staged before the save fails. The call fails, memory
// still equals what is on disk, and once the break is mended the answers are still queued.
func TestFailedSaveChangesNothing(t *testing.T) {
	s, dir := open(t)
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 100)...)
	gif := append([]byte("GIF89a"), make([]byte, 50)...)
	img, img2 := filepath.Join(t.TempDir(), "a.png"), filepath.Join(t.TempDir(), "b.gif")
	ok(t, os.WriteFile(img, png, 0o600))
	ok(t, os.WriteFile(img2, gif, 0o600))
	shot := func(path string) []Attachment { return []Attachment{{Name: "shot", Type: "image", Path: path}} }

	board, p1 := pin(t, s, me, KindDecision, decision("Answered"))
	_, p2 := pin(t, s, me, KindTask, Content{Summary: "Rephrase me"})
	_, p3 := pin(t, s, me, KindApproval, Content{Summary: "Look", Attachments: shot(img)})
	_, p4 := pin(t, s, me, KindStatus, Content{Summary: "Status"})
	_, p5 := pin(t, s, me, KindDecision, decision("Draft"))
	_, p6 := pin(t, s, me, KindTask, Content{Summary: "Long", Paste: true})
	_, p7 := pin(t, s, me, KindDecision, decision("Stays flushed"))
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a"}))
	ok(t, s.PutAnswer(board, p2, Reply{Action: "rephrase", Text: "clearer"}))
	ok(t, s.PutAnswer(board, p6, Reply{Action: "done", Output: strings.Repeat("out\n", 600)}))
	ok(t, s.PutDraft(board, p5, Reply{Choice: "b"}))
	other, _ := pin(t, s, "agent-2", KindStatus, Content{Summary: "Other"})
	empty := must(s.Claim("agent-4", "")).Board
	// an earlier flush whose send failed, so the board keeps p1, p2 and p6 as flushed for the unflush below
	_, flushed, err := s.Flush(board)
	ok(t, err)
	if n := must(s.Unflush(board, flushed)); n != 3 {
		t.Fatalf("unflush restored %d", n)
	}
	// p7 stays among the flushed pins all along, so a failed save has flushed pins to keep
	ok(t, s.PutAnswer(board, p7, Reply{Action: "answer", Choice: "b"}))
	_, flushed, err = s.Flush(board)
	ok(t, err)
	flushed = flushed[:3]

	boards, aside := filepath.Join(dir, "boards"), filepath.Join(dir, "boards.aside")
	file := filepath.Join(boards, board+".json")
	events := 0
	s.OnChange = func(string, bool) { events++ }
	// breakDir fails every write under the boards directory; breakFile only the save of the board, after the staging
	breakDir, breakFile := [2]string{boards, aside}, [2]string{file, aside}
	failsWith := func(broken [2]string, name string, call func() error) {
		t.Helper()
		before, beforeOther, beforeEmpty, n := boardJSON(t, s, board), boardJSON(t, s, other), boardJSON(t, s, empty), len(s.List())
		if !strings.Contains(before, `"flushed":[{`) {
			t.Fatalf("%s: the board should hold flushed pins:\n%s", name, before)
		}
		ok(t, os.Rename(broken[0], broken[1]))
		if broken == breakDir {
			ok(t, os.WriteFile(boards, nil, 0o600))
		} else {
			ok(t, os.Mkdir(file, 0o700))
		}
		events = 0
		err := call()
		ok(t, os.Remove(broken[0]))
		ok(t, os.Rename(broken[1], broken[0]))
		var refusal *Error
		if err == nil || errors.As(err, &refusal) {
			t.Fatalf("%s: want a failed save, got %v", name, err)
		}
		if events != 0 {
			t.Errorf("%s: a failed save reported %d changes", name, events)
		}
		if got := boardJSON(t, s, board); got != before {
			t.Errorf("%s: the board changed in memory:\n%s\nbefore:\n%s", name, got, before)
		}
		if got := boardJSON(t, s, other); got != beforeOther {
			t.Errorf("%s: the other board changed in memory:\n%s\nbefore:\n%s", name, got, beforeOther)
		}
		if got := boardJSON(t, s, empty); got != beforeEmpty {
			t.Errorf("%s: the empty board changed in memory:\n%s\nbefore:\n%s", name, got, beforeEmpty)
		}
		if got := len(s.List()); got != n {
			t.Errorf("%s: %d boards, before %d", name, got, n)
		}
		disk := must(Open(dir))
		if got := boardJSON(t, disk, board); got != before {
			t.Errorf("%s: memory and disk differ:\n%s\ndisk:\n%s", name, before, got)
		}
		if got := boardJSON(t, disk, empty); got != beforeEmpty {
			t.Errorf("%s: the empty board differs on disk:\n%s\ndisk:\n%s", name, beforeEmpty, got)
		}
		if got := must(os.ReadFile(must(s.AttachmentFile(board, p3, 0)))); !bytes.Equal(got, png) {
			t.Errorf("%s: the stored image changed", name)
		}
		if files, _ := os.ReadDir(filepath.Join(boards, board)); len(files) != 1 {
			t.Errorf("%s: the failed write left image files behind: %v", name, files)
		}
	}
	fails := func(name string, call func() error) { t.Helper(); failsWith(breakDir, name, call) }
	e := func(_ any, err error) error { return err }

	fails("unflush", func() error { return e(s.Unflush(board, flushed)) })
	if n := must(s.Unflush(board, flushed)); n != 3 {
		t.Fatalf("after a failed unflush the next one restores %d", n)
	}
	fails("pin", func() error { _, _, err := s.AddPin(me, KindStatus, Content{Summary: "New"}, ""); return err })
	failsWith(breakFile, "pin with an image", func() error {
		_, _, err := s.AddPin(me, KindApproval, Content{Summary: "New", Attachments: shot(img2)}, "")
		return err
	})
	fails("first pin", func() error { _, _, err := s.AddPin("agent-3", KindStatus, Content{Summary: "New"}, ""); return err })
	fails("update", func() error {
		_, _, _, err := s.UpdatePin(me, p2, fields(t, map[string]any{"summary": "Clearer"}))
		return err
	})
	failsWith(breakFile, "update with an image", func() error {
		_, _, _, err := s.UpdatePin(me, p3, fields(t, map[string]any{"attachments": shot(img2)}))
		return err
	})
	fails("remove", func() error { _, _, _, err := s.RemovePins(me, []string{p1, p3}, "stale"); return err })
	fails("draft", func() error { return s.PutDraft(board, p5, Reply{Text: "typed"}) })
	fails("delete draft", func() error { return s.DeleteDraft(board, p5) })
	fails("answer", func() error { return s.PutAnswer(board, p5, Reply{Action: "answer", Choice: "a"}) })
	fails("dismiss", func() error { return s.PutAnswer(board, p4, Reply{Action: "dismiss"}) })
	fails("take back", func() error { return s.DeleteAnswer(board, p1) })
	fails("seen", func() error { return s.Seen(board, p3) })
	fails("name", func() error { return e(s.SetName(board, "Named")) })
	fails("owner", func() error { return e(s.SetOwner(board, "agent-3")) })
	fails("claim", func() error { return e(s.Claim("agent-3", "")) })
	fails("claim a board", func() error { return e(s.Claim("agent-3", board)) })
	fails("transfer", func() error { return e(s.Transfer(me, "agent-3")) })
	// the new owner has an empty board, which goes only once the board it gets is saved
	failsWith(breakFile, "claim by the owner of an empty board", func() error { return e(s.Claim("agent-4", board)) })
	failsWith(breakFile, "transfer to the owner of an empty board", func() error { return e(s.Transfer(me, "agent-4")) })
	failsWith(breakFile, "owner with an empty board", func() error { return e(s.SetOwner(board, "agent-4")) })
	fails("flush", func() error { _, _, err := s.Flush(board); return err })
	fails("take", func() error { return e(s.Take(me, nil, 0, false)) })

	if files, _ := os.ReadDir(filepath.Join(dir, "answers", board)); len(files) != 0 {
		t.Fatalf("a failed take or flush saved %d answer files", len(files))
	}
	tk := must(s.Take(me, nil, 0, true))
	if len(tk.Answers) != 3 || tk.Answers[0].Pin != p1 || tk.Answers[0].Choice != "a" || tk.Answers[1].Text != "clearer" || len(tk.Answers[2].Output) != 2400 {
		t.Fatalf("the answers should still be queued after the failed take and flush: %+v", tk.Answers)
	}
}

func TestFlushTextOfLargeAnswerKeepsOptionAndRevision(t *testing.T) {
	s, dir := open(t)
	board, p := pin(t, s, me, KindDecision, Content{Summary: "Which?", Multiple: true, Options: []Option{{ID: "a", Label: "Alpha"}, {ID: "b", Label: "Beta"}, {ID: "c", Label: "Gamma"}}})
	ok(t, s.PutAnswer(board, p, Reply{Action: "answer", Choices: []string{"a", "c"}, Text: strings.Repeat("x", 2100)}))
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"summary": "Which one?"})))
	text, _, err := s.Flush(board)
	ok(t, err)
	want := "Pinboard answers (1), board " + board + ":\n\n" +
		`p1 decision "Which one?": answer, 2.1 kB of text in ` + filepath.Join(dir, "answers", board, "p1-r1.txt") + "\n" +
		"Option: Alpha\nOption: Gamma\n(answered against revision 1, now 2)\n"
	if text != want {
		t.Fatalf("flush text:\n%s\nwant:\n%s", text, want)
	}
}

func TestImagePathMustBeARegularFileWithinTheCap(t *testing.T) {
	s, _ := open(t)
	shot := func(path string) Content {
		return Content{Summary: "Look", Attachments: []Attachment{{Name: "shot", Type: "image", Path: path}}}
	}
	_, _, err := s.AddPin(me, KindApproval, shot(t.TempDir()), "")
	refused(t, err, "attachments[0].path: a regular file")
	if _, err := os.Stat("/dev/zero"); err == nil {
		_, _, err := s.AddPin(me, KindApproval, shot("/dev/zero"), "")
		refused(t, err, "attachments[0].path: a regular file")
	}
	big := filepath.Join(t.TempDir(), "big.png")
	ok(t, os.WriteFile(big, append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, ImageBytesMax)...), 0o600))
	_, _, err = s.AddPin(me, KindApproval, shot(big), "")
	refused(t, err, "attachments[0].path: at most 5242880 bytes")
	if len(s.List()) != 0 {
		t.Fatal("a refused pin leaves no board")
	}
}

// What an agent took, removed or updated after a flush stays out of the queue when the unflush of that flush comes
func TestUnflushLeavesWhatTheAgentHandled(t *testing.T) {
	s, _ := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("Taken"))
	_, p2 := pin(t, s, me, KindTask, Content{Summary: "Rephrase, then taken"})
	_, p3 := pin(t, s, me, KindTask, Content{Summary: "Rephrase, then removed"})
	_, p4 := pin(t, s, me, KindTask, Content{Summary: "Rephrase, then updated"})
	_, p5 := pin(t, s, me, KindDecision, decision("Untouched"))
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a"}))
	for _, p := range []string{p2, p3, p4} {
		ok(t, s.PutAnswer(board, p, Reply{Action: "rephrase", Text: "clearer"}))
	}
	ok(t, s.PutAnswer(board, p5, Reply{Action: "answer", Choice: "b"}))
	_, answers, err := s.Flush(board)
	ok(t, err)
	if n := must(s.Unflush(board, answers)); n != 5 {
		t.Fatalf("restored %d", n)
	}
	if tk := must(s.Take(me, []string{p1, p2}, 0, false)); len(tk.Answers) != 2 {
		t.Fatalf("took %+v", tk.Answers)
	}
	_, answers2, err := s.Flush(board)
	ok(t, err)
	must4(s.RemovePins(me, []string{p3}, "moot"))
	must4(s.UpdatePin(me, p4, fields(t, map[string]any{"summary": "Clearer now"})))

	// the unflush of the second flush, then a replay of the first
	if n := must(s.Unflush(board, answers2)); n != 1 {
		t.Fatalf("only the untouched answer comes back, restored %d", n)
	}
	if n := must(s.Unflush(board, answers)); n != 0 {
		t.Fatalf("a replayed unflush restored %d", n)
	}
	b := must(s.Get(board))
	if got := strings.Join(pinIDs(b), " "); got != p2+" "+p4+" "+p5 {
		t.Fatalf("pins: %s", got)
	}
	if b.Pins[0].Answer != nil || b.Pins[0].Rephrase == nil || b.Pins[1].Answer != nil || b.Pins[2].Answer == nil {
		t.Fatalf("queue after unflush: %+v %+v %+v", b.Pins[0], b.Pins[1], b.Pins[2])
	}
}

func TestUpdateDropsImagesOfEarlierRevisions(t *testing.T) {
	s, dir := open(t)
	img := filepath.Join(t.TempDir(), "shot.png")
	ok(t, os.WriteFile(img, append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 100)...), 0o600))
	shot := Attachment{Name: "shot", Type: "image", Path: img}
	board, p := pin(t, s, me, KindApproval, Content{Summary: "Look", Attachments: []Attachment{shot, shot, shot}})
	names := func() string {
		var out []string
		files, _ := os.ReadDir(filepath.Join(dir, "boards", board))
		for _, f := range files {
			out = append(out, f.Name())
		}
		return strings.Join(out, " ")
	}
	if got := names(); got != "p1.0 p1.1 p1.2" {
		t.Fatalf("stored: %s", got)
	}
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"attachments": []Attachment{{Name: "note", Type: "text", Content: "x"}, shot}})))
	if got := names(); got != "p1.1" {
		t.Fatalf("after an update with one image at index 1: %s", got)
	}
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"summary": "Look again"})))
	if got := names(); got != "p1.1" {
		t.Fatalf("an update of another field keeps the image: %s", got)
	}
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"attachments": []Attachment{}})))
	if got := names(); got != "" {
		t.Fatalf("after an update without images: %s", got)
	}
}

func TestOpenSkipsUnreadableBoard(t *testing.T) {
	s, dir := open(t)
	board, _ := pin(t, s, me, KindStatus, Content{Summary: "Kept"})
	// a directory under the name of a board file can't be read as one
	ok(t, os.Mkdir(filepath.Join(dir, "boards", "b-unread.json"), 0o700))
	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)
	s, err := Open(dir)
	ok(t, err)
	if l := s.List(); len(l) != 1 || l[0].ID != board {
		t.Fatalf("boards: %+v", l)
	}
	if !strings.Contains(logged.String(), "skipping") || !strings.Contains(logged.String(), "b-unread.json") {
		t.Fatalf("log: %s", logged.String())
	}
}

func TestOneLineFields(t *testing.T) {
	s, _ := open(t)
	two := "one\ntwo"
	source := &Source{Agent: "w1"}
	for field, c := range map[string]Content{
		"options[0].id":     {Summary: "x", Source: source, Options: []Option{{ID: two, Label: "A"}}},
		"options[0].label":  {Summary: "x", Source: source, Options: []Option{{ID: "a", Label: "A\r\nB"}}},
		"source.agent":      {Summary: "x", Source: &Source{Agent: two}},
		"source.name":       {Summary: "x", Source: &Source{Agent: "w1", Name: two}},
		"source.transcript": {Summary: "x", Source: &Source{Agent: "w1", Transcript: two}},
		"links[0].target":   {Summary: "x", Source: source, Links: []Link{{Kind: "file", Target: two}}},
		"links[0].label":    {Summary: "x", Source: source, Links: []Link{{Kind: "file", Target: "a", Label: two}}},
	} {
		_, _, err := s.AddPin(me, KindQuestion, c, "")
		refused(t, err, field+": one line")
	}
	_, _, err := s.AddPin(me, KindApproval, Content{Summary: "x", Attachments: []Attachment{{Name: two, Type: "text", Content: "c"}}}, "")
	refused(t, err, "attachments[0].name: one line")
	_, _, err = s.AddPin(me, KindStatus, Content{Summary: "x"}, two)
	refused(t, err, "name: one line")
	board, p := pin(t, s, me, KindStatus, Content{Summary: "x"})
	_, _, _, err = s.RemovePins(me, []string{p}, two)
	refused(t, err, "reason: one line")
	_, err = s.Transfer(me, two)
	refused(t, err, "agent: one line")
	_, err = s.SetOwner(board, two)
	refused(t, err, "agent: one line")
	_, err = s.SetName(board, two)
	refused(t, err, "name: one line")
}

func TestMaxChoicesZeroIsRefused(t *testing.T) {
	err := ParseContent(KindDecision, fields(t, map[string]any{"maxChoices": 0}), &Content{})
	refused(t, err, "maxChoices: from 2")
	ok(t, ParseContent(KindDecision, fields(t, map[string]any{"maxChoices": nil}), &Content{}))
}

// The pins of a flush are in the board file, so an unflush after a restart of the core restores them all
func TestUnflushAfterRestart(t *testing.T) {
	s, dir := open(t)
	board, p1 := pin(t, s, me, KindDecision, decision("Answered"))
	_, p2 := pin(t, s, me, KindTask, Content{Summary: "Rephrase"})
	_, p3 := pin(t, s, me, KindTask, Content{Summary: "Long", Paste: true})
	_, p4 := pin(t, s, me, KindDecision, decision("Taken after the restart"))
	_, p5 := pin(t, s, me, KindDecision, decision("Open"))
	big := strings.Repeat("out\n", 600)
	ok(t, s.PutAnswer(board, p1, Reply{Action: "answer", Choice: "a"}))
	ok(t, s.PutAnswer(board, p2, Reply{Action: "rephrase", Text: "clearer"}))
	ok(t, s.PutAnswer(board, p3, Reply{Action: "done", Output: big}))
	ok(t, s.PutAnswer(board, p4, Reply{Action: "rephrase", Text: "again"}))
	_, answers, err := s.Flush(board)
	ok(t, err)
	if b := must(s.Get(board)); b.Flushed != nil {
		t.Fatalf("the API shows the flushed pins: %+v", b.Flushed)
	}

	s = must(Open(dir))
	if tk := must(s.Take(me, []string{p4}, 0, false)); len(tk.Answers) != 0 {
		t.Fatalf("nothing is queued after the flush: %+v", tk.Answers)
	}
	must4(s.UpdatePin(me, p4, fields(t, map[string]any{"summary": "Clearer"})))
	s = must(Open(dir))
	if n := must(s.Unflush(board, answers)); n != 3 {
		t.Fatalf("restored %d", n)
	}
	b := must(s.Get(board))
	if got := strings.Join(pinIDs(b), " "); got != strings.Join([]string{p1, p2, p3, p4, p5}, " ") {
		t.Fatalf("pins: %s", got)
	}
	if b.Pins[0].Answer.Choice != "a" || b.Pins[1].Answer.Action != "rephrase" || b.Pins[1].Rephrase != nil || b.Pins[2].Answer.Output != big || b.Pins[3].Answer != nil {
		t.Fatalf("queue: %+v %+v %+v %+v", b.Pins[0], b.Pins[1], b.Pins[2], b.Pins[3])
	}
	if files, _ := os.ReadDir(filepath.Join(dir, "answers", board)); len(files) != 0 {
		t.Fatalf("the unflush left %d answer files", len(files))
	}
	if data := must(os.ReadFile(filepath.Join(dir, "boards", board+".json"))); strings.Contains(string(data), `"flushed"`) {
		t.Fatalf("the board file still holds flushed pins:\n%s", data)
	}
	// the next flush replaces what the one before kept, and a take clears it
	_, _, err = s.Flush(board)
	ok(t, err)
	ok(t, s.PutAnswer(board, p2, Reply{Action: "rephrase", Text: "once more"}))
	must(s.Take(me, nil, 0, true))
	s = must(Open(dir))
	if n := must(s.Unflush(board, answers)); n != 2 {
		t.Fatalf("p2 was taken by the agent since: restored %d", n)
	}
}

func TestClaimKeepsAnswerFilesOfTheEmptiedBoard(t *testing.T) {
	s, dir := open(t)
	old, _ := pin(t, s, "old", KindStatus, Content{Summary: "Theirs"})
	board, p := pin(t, s, me, KindTask, Content{Summary: "Long", Paste: true})
	ok(t, s.PutAnswer(board, p, Reply{Action: "done", Output: strings.Repeat("out\n", 600)}))
	file := must(s.Take(me, nil, 0, false)).Answers[0].File
	must(s.Claim(me, old))
	if _, err := s.Get(board); err == nil {
		t.Fatal("the emptied board should be deleted")
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("the answer file handed over should stay: %v", err)
	}
	ok(t, s.Delete(old))
	board, p = pin(t, s, me, KindTask, Content{Summary: "Long", Paste: true})
	ok(t, s.PutAnswer(board, p, Reply{Action: "done", Output: strings.Repeat("out\n", 600)}))
	must(s.Take(me, nil, 0, false))
	ok(t, s.Delete(board))
	if _, err := os.Stat(filepath.Join(dir, "answers", board)); !os.IsNotExist(err) {
		t.Fatalf("deleting a board deletes its answer files: %v", err)
	}
}

// An update takes a limit on the choices off with maxChoices: null or by turning multiple off
func TestUpdateTakesMaxChoicesOff(t *testing.T) {
	s, _ := open(t)
	three := []Option{{ID: "a", Label: "A"}, {ID: "b", Label: "B"}, {ID: "c", Label: "C"}}
	limited := func() (string, string) {
		t.Helper()
		return pin(t, s, me, KindDecision, Content{Summary: "Which?", Multiple: true, MaxChoices: 3, Options: three})
	}
	content := func(board, id string) Content {
		t.Helper()
		_, p := findPin(must(s.Get(board)), id)
		return p.Content
	}

	board, p := limited()
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"maxChoices": nil})))
	if c := content(board, p); c.MaxChoices != 0 || !c.Multiple {
		t.Fatalf("maxChoices: null should take the limit off: %+v", c)
	}

	_, p = limited()
	_, _, _, err := s.UpdatePin(me, p, fields(t, map[string]any{"maxChoices": 0}))
	refused(t, err, "null in an update")
	_, _, _, err = s.UpdatePin(me, p, fields(t, map[string]any{"multiple": false, "maxChoices": 2}))
	refused(t, err, "maxChoices: only with multiple")
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"multiple": false})))
	if c := content(board, p); c.MaxChoices != 0 || c.Multiple {
		t.Fatalf("multiple: false should take the limit off: %+v", c)
	}

	// fewer options than the limit: the refusal names the ways out, and each works
	_, p = limited()
	_, _, _, err = s.UpdatePin(me, p, fields(t, map[string]any{"options": three[:2]}))
	refused(t, err, "null for no limit")
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"options": three[:2], "maxChoices": nil})))
	if c := content(board, p); c.MaxChoices != 0 || len(c.Options) != 2 {
		t.Fatalf("options with maxChoices: null: %+v", c)
	}
	_, p = limited()
	must4(s.UpdatePin(me, p, fields(t, map[string]any{"options": three[:2], "maxChoices": 2})))
	if c := content(board, p); c.MaxChoices != 2 {
		t.Fatalf("options with a lower maxChoices: %+v", c)
	}
}

// Open finishes a claim the core was stopped in: of the boards of one owner, the one with pins that changed last keeps
// the owner, an empty one is deleted with its answer files kept, and another with pins loses the owner in its file
func TestOpenFinishesAClaim(t *testing.T) {
	s, dir := open(t)
	a, _ := pin(t, s, "old", KindStatus, Content{Summary: "Theirs"})
	empty, p := pin(t, s, me, KindTask, Content{Summary: "Long", Paste: true})
	ok(t, s.PutAnswer(empty, p, Reply{Action: "done", Output: strings.Repeat("out\n", 600)}))
	answer := must(s.Take(me, nil, 0, false)).Answers[0].File
	b, _ := pin(t, s, "third", KindStatus, Content{Summary: "A second board with pins"})
	// the order of the IDs would pick the other one
	winner, loser := max(a, b), min(a, b)
	own := func(board, updatedAt string) {
		t.Helper()
		file := filepath.Join(dir, "boards", board+".json")
		var b map[string]any
		ok(t, json.Unmarshal(must(os.ReadFile(file)), &b))
		b["owner"], b["updatedAt"] = me, updatedAt
		ok(t, os.WriteFile(file, must(json.Marshal(b)), 0o600))
	}

	for range 20 { // the order of a map decides nothing
		own(winner, "2026-01-01T00:00:02Z")
		own(loser, "2026-01-01T00:00:01Z")
		s = must(Open(dir))
		if got := s.OwnedBy(me); got != winner {
			t.Fatalf("%s owns %q, want %q, the board with pins that changed last", me, got, winner)
		}
	}
	if _, err := s.Get(empty); err == nil {
		t.Fatal("the empty board should be deleted")
	}
	if _, err := os.Stat(filepath.Join(dir, "boards", empty+".json")); !os.IsNotExist(err) {
		t.Fatalf("the file of the empty board should be gone: %v", err)
	}
	if _, err := os.Stat(answer); err != nil {
		t.Fatalf("the answer file handed over should stay: %v", err)
	}
	if got := must(s.Get(loser)).Owner; got != "" || len(s.List()) != 2 {
		t.Fatalf("the other board with pins has owner %q among %d boards, want none among 2", got, len(s.List()))
	}
	// the owner is off in the file too: it stays off once the winner is gone
	ok(t, s.Delete(winner))
	if got := must(Open(dir)).OwnedBy(me); got != "" {
		t.Fatalf("%s owns %q after the next start, want no board", me, got)
	}
}

// A claim that can't delete the file of the empty board still leaves the claimer with one board, and Open deletes
// the file that stayed
func TestClaimWithAnUndeletableEmptyBoard(t *testing.T) {
	s, dir := open(t)
	claimed, _ := pin(t, s, "old", KindStatus, Content{Summary: "Theirs"})
	empty := must(s.Claim(me, "")).Board
	file := filepath.Join(dir, "boards", empty+".json")
	data := must(os.ReadFile(file))
	ok(t, os.Remove(file))
	ok(t, os.MkdirAll(filepath.Join(file, "in the way"), 0o700))
	if r := must(s.Claim(me, claimed)); r.Board != claimed {
		t.Fatalf("claim: %+v", r)
	}
	if got := s.OwnedBy(me); got != claimed || len(s.List()) != 1 {
		t.Fatalf("%s owns %q among %d boards", me, got, len(s.List()))
	}
	// the file as a delete that failed leaves it
	ok(t, os.RemoveAll(file))
	ok(t, os.WriteFile(file, data, 0o600))
	s = must(Open(dir))
	if got := s.OwnedBy(me); got != claimed || len(s.List()) != 1 {
		t.Fatalf("after the next start %s owns %q among %d boards", me, got, len(s.List()))
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("the file of the empty board should be gone: %v", err)
	}
}

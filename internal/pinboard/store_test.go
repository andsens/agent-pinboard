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

// A board stored with a free-form HTML pin, a kind since removed, loads without it and says so in the log; its
// number stays used
func TestHTMLPinsDroppedOnLoad(t *testing.T) {
	s, dir := open(t)
	board, gone := pin(t, s, me, KindStatus, Content{Summary: "Pick some"})
	_, kept := pin(t, s, me, KindDecision, decision("Keep?"))
	file := filepath.Join(dir, "boards", board+".json")
	var raw map[string]any
	data, err := os.ReadFile(file)
	ok(t, err)
	ok(t, json.Unmarshal(data, &raw))
	p := raw["pins"].([]any)[0].(map[string]any)
	p["kind"], p["html"] = KindHTMLOld, "<p>pick</p>"
	p["draft"] = map[string]any{"revision": 1, "value": []string{"a"}}
	data, err = json.Marshal(raw)
	ok(t, err)
	ok(t, os.WriteFile(file, data, 0o600))

	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)
	s2, err := Open(dir)
	ok(t, err)
	b := must(s2.Get(board))
	if len(b.Pins) != 1 || b.Pins[0].ID != kept {
		t.Fatalf("the html pin should be gone: %+v", b.Pins)
	}
	if want := "dropping pin " + gone + " of board " + board; !strings.Contains(logged.String(), want) {
		t.Fatalf("log lacks %q: %s", want, logged.String())
	}
	if _, next := pin(t, s2, me, KindStatus, Content{Summary: "Next"}); next == gone {
		t.Fatalf("the number of the dropped pin was used again: %s", next)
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
	_, _, err = s.AddPin(me, KindHTMLOld, Content{Summary: "x"}, "")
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

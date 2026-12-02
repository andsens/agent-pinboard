package pinboard

import (
	"cmp"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Store keeps every board in memory and in a file of its own under <state>/boards (contracts section 3). One mutex
// guards everything: boards are small and writes are rare.
type Store struct {
	mu  sync.Mutex
	dir string
	// answers holds the files of large answers a flush or board_take saved, one directory per board
	answers string
	boards  map[string]*Board
	// saved holds every board as last written or loaded: what a failed save puts back
	saved map[string][]byte

	// OnChange is called after every change to a board, with list set when a board was created, deleted, renamed or
	// changed owner. It runs under the store lock and must not block.
	OnChange func(board string, list bool)
	// Now gives the current time; tests replace it
	Now func() time.Time
}

// Open reads every board under <state>/boards, creating the directory when missing
func Open(state string) (*Store, error) {
	dir := filepath.Join(state, "boards")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	s := &Store{
		dir:     dir,
		answers: filepath.Join(state, "answers"),
		boards:  map[string]*Board{},
		saved:   map[string][]byte{},
		Now:     func() time.Time { return time.Now().UTC().Truncate(time.Second) },
	}
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			log.Printf("pinboard: skipping %s: %v", f, err)
			continue
		}
		var b Board
		if err := json.Unmarshal(data, &b); err != nil {
			log.Printf("pinboard: skipping %s: %v", f, err)
			continue
		}
		if b.ID+".json" != filepath.Base(f) {
			log.Printf("pinboard: skipping %s: it holds board %q", f, b.ID)
			continue
		}
		pins := b.Pins[:0]
		for _, p := range b.Pins {
			if p.Kind == KindLeakOld {
				p.Kind = KindCritical
			}
			// the number of a dropped pin stays used, so no later pin gets its ID
			b.LastPin = max(b.LastPin, pinNumber(p.ID))
			if p.Kind == KindHTMLOld {
				log.Printf("pinboard: dropping pin %s of board %s: free-form HTML pins are no longer supported", p.ID, b.ID)
				continue
			}
			pins = append(pins, p)
		}
		b.Pins = pins
		for _, p := range b.Dismissed {
			b.LastPin = max(b.LastPin, pinNumber(p.ID))
		}
		if b.Pins == nil {
			b.Pins = []*Pin{}
		}
		s.boards[b.ID] = &b
		if s.saved[b.ID], err = json.Marshal(&b); err != nil {
			return nil, err
		}
	}
	s.oneBoardPerOwner()
	return s, nil
}

// oneBoardPerOwner mends what a core stopped in the middle of a claim left: the board it saved for the new owner and
// the empty board of that owner, not yet deleted. Of the boards of one owner, one keeps the owner: a board with pins
// before an empty one, then the one that changed last (updatedAt, in whole seconds), then the lower ID. So of two
// empty boards changed in the same second the claimed one can be the one that goes. An empty board that loses is
// deleted with its answer files kept, as the claim would have; one with pins (no claim leaves that) is saved without
// the owner.
func (s *Store) oneBoardPerOwner() {
	owned := map[string][]*Board{}
	for _, b := range s.boards {
		if b.Owner != "" {
			owned[b.Owner] = append(owned[b.Owner], b)
		}
	}
	for owner, boards := range owned {
		slices.SortFunc(boards, func(a, b *Board) int {
			return cmp.Or(cmp.Compare(min(len(b.Pins), 1), min(len(a.Pins), 1)), b.UpdatedAt.Compare(a.UpdatedAt), cmp.Compare(a.ID, b.ID))
		})
		for _, b := range boards[1:] {
			if len(b.Pins) == 0 && s.deleteLocked(b, true) == nil {
				log.Printf("pinboard: deleted board %s: %s claimed board %s and this empty one was left", b.ID, owner, boards[0].ID)
				continue
			}
			log.Printf("pinboard: board %s has no owner now: %s owns board %s too", b.ID, owner, boards[0].ID)
			b.Owner = ""
			data, err := json.MarshalIndent(b, "", "  ")
			if err == nil {
				s.saved[b.ID] = data // a later save that fails must not put the owner back
				err = writeAtomic(s.boardFile(b.ID), append(data, '\n'))
			}
			if err != nil {
				log.Printf("pinboard: saving board %s without its owner: %v", b.ID, err)
			}
		}
	}
}

func pinNumber(id string) int {
	n, _ := strconv.Atoi(strings.TrimPrefix(id, "p"))
	return n
}

func clone[T any](v *T) *T {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	out := new(T)
	if err := json.Unmarshal(data, out); err != nil {
		panic(err)
	}
	return out
}

// writeAtomic writes a file beside its final place, syncs it, renames it over the old one and syncs the directory
// (syncDir, a no-op on Windows)
func writeAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp) // a no-op after the rename
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDir(dir)
}

func (s *Store) boardFile(id string) string { return filepath.Join(s.dir, id+".json") }
func (s *Store) imageDir(id string) string  { return filepath.Join(s.dir, id) }

// changed saves a board and reports the change. When the save fails the board is back as it was before the call
// (revert), so a mutator changes nothing else (image and answer files) until changed has returned nil.
func (s *Store) changed(b *Board, list bool) error {
	b.UpdatedAt = s.Now()
	data, err := json.MarshalIndent(b, "", "  ")
	if err == nil {
		err = writeAtomic(s.boardFile(b.ID), append(data, '\n'))
	}
	if err != nil {
		id := b.ID
		s.revert(b)
		return fmt.Errorf("saving board %s: %w", id, err)
	}
	s.saved[b.ID] = data
	s.notify(b.ID, list)
	return nil
}

// revert puts a board back as it was last saved, and forgets one that never was
func (s *Store) revert(b *Board) {
	data, ok := s.saved[b.ID]
	if !ok {
		delete(s.boards, b.ID)
		os.RemoveAll(s.imageDir(b.ID))
		return
	}
	var old Board
	if err := json.Unmarshal(data, &old); err != nil {
		panic(err)
	}
	*b = old
	s.gcImages(b)
}

func (s *Store) notify(id string, list bool) {
	if s.OnChange != nil {
		s.OnChange(id, list)
	}
}

func (s *Store) ownerBoard(agent string) *Board {
	if agent == "" {
		return nil
	}
	for _, b := range s.boards {
		if b.Owner == agent {
			return b
		}
	}
	return nil
}

func (s *Store) board(id string) (*Board, error) {
	b := s.boards[id]
	if b == nil {
		return nil, notFound("no board %s", id)
	}
	return b, nil
}

func findPin(b *Board, id string) (int, *Pin) {
	for i, p := range b.Pins {
		if p.ID == id {
			return i, p
		}
	}
	return -1, nil
}

func (s *Store) pin(board, pin string) (*Board, *Pin, error) {
	b, err := s.board(board)
	if err != nil {
		return nil, nil, err
	}
	_, p := findPin(b, pin)
	if p == nil {
		return nil, nil, notFound("no pin %s on board %s", pin, board)
	}
	return b, p, nil
}

const idChars = "0123456789abcdefghijklmnopqrstuvwxyz"

func (s *Store) newBoard(owner string) *Board {
	for {
		raw := make([]byte, 6)
		rand.Read(raw)
		id := []byte("b-")
		for _, c := range raw {
			id = append(id, idChars[int(c)%len(idChars)])
		}
		if s.boards[string(id)] == nil {
			now := s.Now()
			b := &Board{ID: string(id), Owner: owner, CreatedAt: now, UpdatedAt: now, Pins: []*Pin{}}
			s.boards[b.ID] = b
			return b
		}
	}
}

// deleteLocked removes a board with its file and images, and with its answer files unless keepAnswers is set
func (s *Store) deleteLocked(b *Board, keepAnswers bool) error {
	if err := os.Remove(s.boardFile(b.ID)); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("deleting board %s: %w", b.ID, err)
	}
	delete(s.boards, b.ID)
	delete(s.saved, b.ID)
	dirs := []string{s.imageDir(b.ID)}
	if !keepAnswers {
		dirs = append(dirs, filepath.Join(s.answers, b.ID))
	}
	for _, dir := range dirs {
		if err := os.RemoveAll(dir); err != nil {
			log.Printf("pinboard: deleting board %s: %v", b.ID, err)
		}
	}
	s.notify(b.ID, true)
	return nil
}

// List gives every board, newest update first
func (s *Store) List() []Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []Summary{}
	for _, b := range s.boards {
		sum := Summary{ID: b.ID, Owner: b.Owner, Name: b.Name, Pins: len(b.Pins), UpdatedAt: b.UpdatedAt}
		for _, p := range b.Pins {
			if p.Answer == nil && (p.Changed || p.Unseen) {
				sum.Unseen++
			}
			if p.Answer != nil {
				sum.Queued++
				if at := p.Answer.At; at != nil && (sum.AnsweredAt == nil || at.After(*sum.AnsweredAt)) {
					sum.AnsweredAt = at
				}
			}
		}
		out = append(out, sum)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// Get gives a copy of a board
func (s *Store) Get(id string) (*Board, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.board(id)
	if err != nil {
		return nil, err
	}
	return shown(b), nil
}

// shown is a copy of a board as the API gives it: without the pins kept for unflush
func shown(b *Board) *Board {
	out := clone(b)
	out.Flushed = nil
	return out
}

// unflushable drops pins from those the latest flush took, so an unflush leaves them alone
func unflushable(b *Board, ids ...string) {
	b.Flushed = slices.DeleteFunc(b.Flushed, func(p *Pin) bool { return slices.Contains(ids, p.ID) })
}

// OwnedBy gives the ID of the board an agent owns, or ""
func (s *Store) OwnedBy(agent string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if b := s.ownerBoard(agent); b != nil {
		return b.ID
	}
	return ""
}

// Delete removes a board with its file and attachments
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.board(id)
	if err != nil {
		return err
	}
	return s.deleteLocked(b, false)
}

// readImages reads the image files of fresh attachments (those with a path), checking type and size. It runs
// without the store lock: a path may be slow to read.
func readImages(atts []Attachment) ([][]byte, error) {
	out := make([][]byte, len(atts))
	for i, a := range atts {
		if a.Type != "image" || a.Path == "" {
			continue
		}
		f := fmt.Sprintf("attachments[%d].path", i)
		if !filepath.IsAbs(a.Path) {
			return nil, invalid("%s: an absolute path", f)
		}
		// a device or a pipe has no size to check and may never end
		st, err := os.Stat(a.Path)
		if err != nil {
			return nil, invalid("%s: %v", f, err)
		}
		if !st.Mode().IsRegular() {
			return nil, invalid("%s: a regular file", f)
		}
		file, err := os.Open(a.Path)
		if err != nil {
			return nil, invalid("%s: %v", f, err)
		}
		data, err := io.ReadAll(io.LimitReader(file, ImageBytesMax+1))
		file.Close()
		if err != nil {
			return nil, invalid("%s: %v", f, err)
		}
		if len(data) > ImageBytesMax {
			return nil, invalid("%s: at most %d bytes", f, ImageBytesMax)
		}
		switch http.DetectContentType(data) {
		case "image/png", "image/jpeg", "image/webp", "image/gif":
		default:
			return nil, invalid("%s: a PNG, JPEG, WebP or GIF file", f)
		}
		out[i] = data
	}
	return out, nil
}

// stageImages writes fresh images as <pin>.<n>.new beside their place and gives the places. placeImages moves them
// there once the board is saved, so a failed save leaves the images of the pin as they were.
func (s *Store) stageImages(b *Board, pin string, atts []Attachment, imgs [][]byte) ([]string, error) {
	var staged []string
	for i, data := range imgs {
		if data == nil {
			continue
		}
		if err := os.MkdirAll(s.imageDir(b.ID), 0o700); err != nil {
			return nil, err
		}
		file := filepath.Join(s.imageDir(b.ID), fmt.Sprintf("%s.%d", pin, i))
		if err := writeAtomic(file+".new", data); err != nil {
			return nil, err
		}
		staged = append(staged, file)
		atts[i].Path = ""
		atts[i].Size = int64(len(data))
	}
	return staged, nil
}

func placeImages(staged []string) error {
	for _, file := range staged {
		if err := os.Rename(file+".new", file); err != nil {
			return err
		}
	}
	return nil
}

// gcImages removes every file beside a board that is no image of a pin on the board or among the flushed ones: those of pins
// that left, of earlier revisions, and what a failed write left behind
func (s *Store) gcImages(b *Board) {
	keep := map[string]bool{}
	note := func(p *Pin) {
		for i, a := range p.Attachments {
			if a.Type == "image" {
				keep[fmt.Sprintf("%s.%d", p.ID, i)] = true
			}
		}
	}
	for _, p := range b.Pins {
		note(p)
	}
	for _, p := range b.Flushed {
		note(p)
	}
	files, _ := os.ReadDir(s.imageDir(b.ID))
	for _, f := range files {
		if !keep[f.Name()] {
			os.Remove(filepath.Join(s.imageDir(b.ID), f.Name()))
		}
	}
}

// AttachmentFile gives the path of the stored image of attachment n of a pin
func (s *Store) AttachmentFile(board, pin string, n int) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, p, err := s.pin(board, pin)
	if err != nil {
		return "", err
	}
	if n < 0 || n >= len(p.Attachments) || p.Attachments[n].Type != "image" {
		return "", notFound("pin %s has no image attachment %d", pin, n)
	}
	return filepath.Join(s.imageDir(board), fmt.Sprintf("%s.%d", pin, n)), nil
}

// AddPin pins a content on the board of an agent, creating the board when the agent owns none
func (s *Store) AddPin(agent, kind string, c Content, name string) (board, pin string, err error) {
	if err := ValidateContent(kind, &c); err != nil {
		return "", "", err
	}
	if err := cmp.Or(capText("name", name, NameMax), oneLine("name", name)); err != nil {
		return "", "", err
	}
	imgs, err := readImages(c.Attachments)
	if err != nil {
		return "", "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.ownerBoard(agent)
	created := b == nil
	if created {
		b = s.newBoard(agent)
	}
	b.LastPin++
	id := fmt.Sprintf("p%d", b.LastPin)
	staged, err := s.stageImages(b, id, c.Attachments, imgs)
	if err != nil {
		s.revert(b)
		return "", "", err
	}
	now := s.Now()
	b.Pins = append(b.Pins, &Pin{
		ID: id, Kind: kind, Content: c, From: From{Agent: agent, Name: name},
		CreatedAt: now, UpdatedAt: now, Revision: 1, Unseen: kind != KindStatus,
	})
	if err := s.changed(b, created); err != nil {
		return "", "", err
	}
	return b.ID, id, placeImages(staged)
}

func (s *Store) agentBoard(agent string) (*Board, error) {
	b := s.ownerBoard(agent)
	if b == nil {
		return nil, notFound("you own no board; pin something or claim one with board_claim")
	}
	return b, nil
}

// UpdatePin replaces the given content fields of a pin (pin_update). stale reports a draft or queued answer
// written against an older revision. A status pin the user dismissed is pinned again with the new content, as a fresh
// status in its place by ID, and repinned reports it.
func (s *Store) UpdatePin(agent, pin string, fields map[string]json.RawMessage) (rev int, stale, repinned bool, err error) {
	// fresh images come only with the attachments field; they are read ahead of the lock, and a failure is reported
	// where the content is checked
	var imgs [][]byte
	var imgErr error
	if raw, ok := fields["attachments"]; ok {
		var atts []Attachment
		if strictUnmarshal(raw, &atts) == nil && len(atts) <= AttachmentsMax {
			imgs, imgErr = readImages(atts)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.agentBoard(agent)
	if err != nil {
		return 0, false, false, err
	}
	_, p := findPin(b, pin)
	if p == nil {
		if p = dismissed(b, pin); p == nil {
			return 0, false, false, notFound("no pin %s on board %s", pin, b.ID)
		}
		repinned = true
	}
	if p.Kind == KindCritical {
		return 0, false, false, invalid("%s is a critical pin: only the user removes or changes a critical pin, by acknowledging it", pin)
	}
	if len(fields) == 0 {
		return 0, false, false, invalid("give at least one field to change")
	}
	c := clone(&p.Content)
	if err := ParseContent(p.Kind, fields, c); err != nil {
		return 0, false, false, err
	}
	if err := ValidateContent(p.Kind, c); err != nil {
		return 0, false, false, err
	}
	if imgErr != nil {
		return 0, false, false, imgErr
	}
	staged, err := s.stageImages(b, p.ID, c.Attachments, imgs)
	if err != nil {
		s.revert(b)
		return 0, false, false, err
	}
	p.Previous = &Previous{Revision: p.Revision, Content: p.Content}
	p.Content = *c
	p.Revision++
	p.Changed = p.Kind != KindStatus
	p.Rephrase = nil
	p.UpdatedAt = s.Now()
	if repinned {
		undismiss(b, pin)
		p.Previous = nil
		p.CreatedAt = p.UpdatedAt
		// back in its place by ID, so board order stays the order of the IDs
		i := len(b.Pins)
		for i > 0 && pinNumber(b.Pins[i-1].ID) > pinNumber(p.ID) {
			i--
		}
		b.Pins = append(b.Pins[:i], append([]*Pin{p}, b.Pins[i:]...)...)
	}
	if d := p.Draft; d != nil {
		if d.Choice != "" && (p.Multiple || option(p, d.Choice) == nil) {
			d.Choice = ""
		}
		var keep []string
		for _, id := range d.Choices {
			if p.Multiple && option(p, id) != nil && (p.MaxChoices == 0 || len(keep) < p.MaxChoices) {
				keep = append(keep, id)
			}
		}
		d.Choices = keep
	}
	rev = p.Revision
	stale = (p.Draft != nil && p.Draft.Revision < rev) || (p.Answer != nil && p.Answer.Revision < rev)
	// the agent acted on the pin: an unflush no longer puts back what a flush took from it
	unflushable(b, pin)
	if err := s.changed(b, false); err != nil {
		return 0, false, false, err
	}
	err = placeImages(staged)
	s.gcImages(b)
	return rev, stale, repinned, err
}

// dismissed finds a status pin the user dismissed
func dismissed(b *Board, id string) *Pin {
	for _, p := range b.Dismissed {
		if p.ID == id {
			return p
		}
	}
	return nil
}

// undismiss drops a pin from the dismissed status pins of a board
func undismiss(b *Board, id string) bool {
	for i, p := range b.Dismissed {
		if p.ID == id {
			b.Dismissed = append(b.Dismissed[:i], b.Dismissed[i+1:]...)
			if len(b.Dismissed) == 0 {
				b.Dismissed = nil
			}
			return true
		}
	}
	return false
}

// RemovePins retracts pins of the board of an agent (pin_remove), handing over their queued answers. A critical pin
// among them refuses the whole call.
func (s *Store) RemovePins(agent string, ids []string, reason string) (removed []string, answers []AnswerOut, missing []string, err error) {
	if err := cmp.Or(capText("reason", reason, ReasonMax), oneLine("reason", reason)); err != nil {
		return nil, nil, nil, err
	}
	if len(ids) == 0 {
		return nil, nil, nil, invalid("pins: give at least one pin ID")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.agentBoard(agent)
	if err != nil {
		return nil, nil, nil, err
	}
	for _, id := range ids {
		if _, p := findPin(b, id); p != nil && p.Kind == KindCritical {
			return nil, nil, nil, invalid("%s is a critical pin: only the user removes a critical pin, by acknowledging it", id)
		}
	}
	for _, id := range ids {
		i, p := findPin(b, id)
		if p == nil {
			// a status pin the user dismissed is already gone: removing it only forgets it
			if undismiss(b, id) {
				removed = append(removed, id)
			} else {
				missing = append(missing, id)
			}
			continue
		}
		if p.Answer != nil {
			answers = append(answers, answerOut(p))
		}
		b.Pins = append(b.Pins[:i], b.Pins[i+1:]...)
		removed = append(removed, id)
	}
	if len(removed) > 0 {
		// what the agent removed can't come back through unflush
		unflushable(b, removed...)
		if err := s.changed(b, false); err != nil {
			return nil, nil, nil, err
		}
		log.Printf("pinboard: %s removed %s from %s: %s", agent, strings.Join(removed, " "), b.ID, reason)
		s.gcImages(b)
	}
	return removed, answers, missing, nil
}

func answerOut(p *Pin) AnswerOut {
	a := p.Answer
	out := AnswerOut{
		Pin: p.ID, Kind: p.Kind, Summary: p.Summary, Action: a.Action, Revision: a.Revision,
		PinRevision: p.Revision, Choice: a.Choice, Text: a.Text, Output: a.Output, Source: p.Source,
	}
	if a.Choice != "" {
		out.Label = optionLabel(p, a.Choice)
	}
	for _, id := range a.Choices {
		out.Choices = append(out.Choices, id)
		out.Labels = append(out.Labels, optionLabel(p, id))
	}
	return out
}

// optionLabel is the label of an option of a pin, looked up in the wording before when an update took the option
// away after the user picked it; empty when neither has it
func optionLabel(p *Pin, id string) string {
	if o := option(p, id); o != nil {
		return o.Label
	}
	if p.Previous != nil {
		for _, o := range p.Previous.Options {
			if o.ID == id {
				return o.Label
			}
		}
	}
	return ""
}

// takeLocked takes answers out of the queue of a board (contracts section 4) and saves the board: those of pins for
// which pick is true, at most limit of them when limit > 0, in board order. Answered pins leave the board; a rephrase
// stays with rephrase set. flush keeps what was taken in Board.Flushed for unflush (Go only).
func (s *Store) takeLocked(b *Board, pick func(*Pin) bool, limit int, flush bool) ([]AnswerOut, error) {
	var answers []AnswerOut
	var taken []*Pin
	now := s.Now()
	var kept []*Pin
	for _, p := range b.Pins {
		if p.Answer == nil || !pick(p) || (limit > 0 && len(answers) >= limit) {
			kept = append(kept, p)
			continue
		}
		answers = append(answers, answerOut(p))
		taken = append(taken, clone(p))
		if p.Answer.Action == "rephrase" {
			p.Rephrase = &Rephrase{Note: p.Answer.Text, At: now}
			p.Answer = nil
			kept = append(kept, p)
		}
	}
	if len(answers) == 0 {
		return nil, nil
	}
	b.Pins = append([]*Pin{}, kept...)
	b.FlushedAt = &now
	if flush {
		b.Flushed = taken
	} else {
		// an agent took these: nothing it took can come back through unflush
		for _, p := range taken {
			unflushable(b, p.ID)
		}
	}
	if err := s.changed(b, false); err != nil {
		return nil, err
	}
	s.gcImages(b)
	return answers, nil
}

func all(*Pin) bool { return true }

// Flush takes the queue out of a board for Go. Each large answer is saved to a file, and the flush text names it in
// one line with its path and size.
func (s *Store) Flush(board string) (text string, answers []AnswerOut, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.board(board)
	if err != nil {
		return "", nil, err
	}
	answers, err = s.takeLocked(b, all, 0, true)
	if err != nil {
		return "", nil, err
	}
	if len(answers) == 0 {
		return "", []AnswerOut{}, nil
	}
	for i := range answers {
		if Large(answers[i]) {
			s.saveAnswer(b.ID, &answers[i])
		}
	}
	return FlushText(b.ID, answers), answers, nil
}

// Unflush puts answers back after a failed send, from the pins of the latest flush (Board.Flushed), for pins without
// a newer answer. Pins the flush took off the board come back in their place, and the files the flush saved for
// large answers among them are deleted. What is not among the flushed pins stays out: an agent took it, removed the
// pin or updated it since.
func (s *Store) Unflush(board string, answers []AnswerOut) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.board(board)
	if err != nil {
		return 0, err
	}
	var back []AnswerOut
	for _, a := range answers {
		i, st := findPin(&Board{Pins: b.Flushed}, a.Pin)
		if st == nil {
			continue
		}
		switch _, p := findPin(b, a.Pin); {
		case p == nil:
			pos := sort.Search(len(b.Pins), func(i int) bool { return pinNumber(b.Pins[i].ID) > pinNumber(st.ID) })
			b.Pins = append(b.Pins[:pos], append([]*Pin{st}, b.Pins[pos:]...)...)
		case p.Answer != nil:
			continue
		default:
			p.Answer = st.Answer
			if st.Answer.Action == "rephrase" {
				p.Rephrase = st.Rephrase
			}
		}
		b.Flushed = slices.Delete(b.Flushed, i, i+1)
		back = append(back, a)
	}
	if len(back) == 0 {
		return 0, nil
	}
	if err := s.changed(b, false); err != nil {
		return 0, err
	}
	for _, a := range back {
		s.dropAnswerFile(b.ID, a)
	}
	return len(back), nil
}

// ReadResult is the answer of board_read
type ReadResult struct {
	Board  *string    `json:"board"`
	Name   string     `json:"name,omitempty"`
	Pins   []PinBrief `json:"pins,omitempty"`
	Queued int        `json:"queued"`
	// Files lists the answer files of the board still on disk
	Files []AnswerFile `json:"files,omitempty"`
}

// Read gives the board of an agent without taking anything out of the queue (board_read)
func (s *Store) Read(agent string) (ReadResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.ownerBoard(agent)
	if b == nil {
		return ReadResult{}, nil
	}
	out := ReadResult{Board: &b.ID, Name: b.Name}
	for _, p := range b.Pins {
		out.Pins = append(out.Pins, PinBrief{
			ID: p.ID, Kind: p.Kind, Summary: p.Summary, Revision: p.Revision, Badge: p.Badge,
			Queued: p.Answer != nil, Draft: p.Draft != nil, Rephrase: p.Rephrase,
		})
		if p.Answer != nil {
			out.Queued++
		}
	}
	out.Files = s.answerFiles(b.ID)
	return out, nil
}

// TakeResult is the answer of board_take
type TakeResult struct {
	Board   *string     `json:"board"`
	Answers []AnswerOut `json:"answers"`
	Missing []string    `json:"missing,omitempty"`
	Left    int         `json:"left"`
}

// Take hands queued answers of the board of an agent over once (board_take): those of pins (all when empty), at
// most count of them when count > 0, in board order. Pins listed without a queued answer come back in missing. A
// large answer is saved to a file and handed over as its path, size and first lines, unless inline is set.
func (s *Store) Take(agent string, pins []string, count int, inline bool) (TakeResult, error) {
	if count < 0 {
		return TakeResult{}, invalid("count: 0 or more")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.ownerBoard(agent)
	if b == nil {
		return TakeResult{Answers: []AnswerOut{}}, nil
	}
	pick := all
	var missing []string
	if len(pins) > 0 {
		want := map[string]bool{}
		for _, id := range pins {
			if _, p := findPin(b, id); p == nil || p.Answer == nil {
				missing = append(missing, id)
			}
			want[id] = true
		}
		pick = func(p *Pin) bool { return want[p.ID] }
	}
	answers, err := s.takeLocked(b, pick, count, false)
	if err != nil {
		return TakeResult{}, err
	}
	if !inline {
		for i := range answers {
			if Large(answers[i]) {
				s.saveAnswer(b.ID, &answers[i])
			}
		}
	}
	out := TakeResult{Board: &b.ID, Answers: answers, Missing: missing}
	if out.Answers == nil {
		out.Answers = []AnswerOut{}
	}
	for _, p := range b.Pins {
		if p.Answer != nil {
			out.Left++
		}
	}
	return out, nil
}

// PutDraft stores what the user typed and hasn't sent
func (s *Store) PutDraft(board, pin string, r Reply) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, p, err := s.pin(board, pin)
	if err != nil {
		return err
	}
	r.At = nil
	if err := validateReply(p, &r, false); err != nil {
		return err
	}
	if err := fixRevision(p, &r); err != nil {
		return err
	}
	p.Draft = &r
	return s.changed(b, false)
}

func fixRevision(p *Pin, r *Reply) error {
	if r.Revision == 0 {
		r.Revision = p.Revision
	}
	if r.Revision < 1 || r.Revision > p.Revision {
		return invalid("revision: between 1 and %d", p.Revision)
	}
	return nil
}

// DeleteDraft drops a draft
func (s *Store) DeleteDraft(board, pin string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, p, err := s.pin(board, pin)
	if err != nil {
		return err
	}
	if p.Draft == nil {
		return nil
	}
	p.Draft = nil
	return s.changed(b, false)
}

// PutAnswer queues an answer, replacing a queued one, and clears the draft. A status pin asks nothing: its dismiss
// takes it off the board at once, with nothing queued for the agent.
func (s *Store) PutAnswer(board, pin string, r Reply) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, p, err := s.pin(board, pin)
	if err != nil {
		return err
	}
	if err := validateReply(p, &r, true); err != nil {
		return err
	}
	if err := fixRevision(p, &r); err != nil {
		return err
	}
	if p.Kind == KindStatus {
		s.dismissLocked(b, p)
		return s.changed(b, false)
	}
	now := s.Now()
	r.At = &now
	p.Answer = &r
	p.Draft = nil
	p.Changed = false
	p.Unseen = false
	return s.changed(b, false)
}

// dismissLocked takes a status pin off the board and keeps it among the dismissed ones, dropping the oldest beyond
// DismissedMax. The caller saves.
func (s *Store) dismissLocked(b *Board, p *Pin) {
	i, _ := findPin(b, p.ID)
	b.Pins = append(b.Pins[:i], b.Pins[i+1:]...)
	p.Answer, p.Draft, p.Changed, p.Unseen = nil, nil, false, false
	b.Dismissed = append(b.Dismissed, p)
	if n := len(b.Dismissed) - DismissedMax; n > 0 {
		b.Dismissed = append([]*Pin(nil), b.Dismissed[n:]...)
	}
}

// DeleteAnswer takes a queued answer back and makes it the draft again
func (s *Store) DeleteAnswer(board, pin string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, p, err := s.pin(board, pin)
	if err != nil {
		return err
	}
	if p.Answer == nil {
		return nil
	}
	a := p.Answer
	p.Draft = &Reply{Revision: a.Revision, Choice: a.Choice, Choices: a.Choices, Text: a.Text, Output: a.Output}
	p.Answer = nil
	return s.changed(b, false)
}

// Seen clears the highlight of a pin and marks a new pin seen
func (s *Store) Seen(board, pin string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, p, err := s.pin(board, pin)
	if err != nil {
		return err
	}
	if !p.Changed && !p.Unseen {
		return nil
	}
	p.Changed = false
	p.Unseen = false
	return s.changed(b, false)
}

// setOwnerLocked moves a board to an agent by the rules of a claim (contracts section 3); "" leaves it unowned.
// The empty board of the agent goes only once the board is saved with its new owner, so a failed save changes
// nothing. A core stopped between the two leaves both files, which Open mends (oneBoardPerOwner).
func (s *Store) setOwnerLocked(b *Board, agent string) (prev string, err error) {
	if b.Owner == agent {
		return "", nil
	}
	other := s.ownerBoard(agent)
	if other != nil && len(other.Pins) > 0 {
		return "", conflict("agent %s owns board %s with %d pins; it can't take another board", agent, other.ID, len(other.Pins))
	}
	prev = b.Owner
	b.Owner = agent
	if err := s.changed(b, true); err != nil {
		return "", err
	}
	if other == nil {
		return prev, nil
	}
	// the agent was handed the paths of its answer files and may still read them
	if err := s.deleteLocked(other, true); err != nil {
		// the claim is saved: forget the board, and Open deletes the file that stayed
		log.Printf("pinboard: %v", err)
		delete(s.boards, other.ID)
		delete(s.saved, other.ID)
		s.notify(other.ID, true)
	}
	return prev, nil
}

// SetOwner claims or transfers a board for the API; agent "" leaves it without an owner
func (s *Store) SetOwner(board, agent string) (*Board, error) {
	if err := cmp.Or(capText("agent", agent, AgentMax), oneLine("agent", agent)); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.board(board)
	if err != nil {
		return nil, err
	}
	if _, err := s.setOwnerLocked(b, agent); err != nil {
		return nil, err
	}
	return shown(b), nil
}

// ClaimResult is the answer of board_claim
type ClaimResult struct {
	Board string `json:"board"`
	Name  string `json:"name,omitempty"`
	Pins  int    `json:"pins"`
	From  string `json:"from,omitempty"`
}

// SetName names a board for the API: the host names it after the session that owns it; "" takes the name off
func (s *Store) SetName(board, name string) (*Board, error) {
	if err := cmp.Or(capText("name", name, BoardNameMax), oneLine("name", name)); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.board(board)
	if err != nil {
		return nil, err
	}
	if name != b.Name {
		b.Name = name
		if err := s.changed(b, true); err != nil {
			return nil, err
		}
	}
	return shown(b), nil
}

// Claim takes over a board (board_claim). Without a board ID it creates the board of the agent.
func (s *Store) Claim(agent, board string) (ClaimResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b *Board
	var prev string
	list := false
	if board == "" {
		b = s.ownerBoard(agent)
		if b == nil {
			b = s.newBoard(agent)
			list = true
		}
	} else {
		var err error
		if b, err = s.board(board); err != nil {
			return ClaimResult{}, err
		}
		if prev, err = s.setOwnerLocked(b, agent); err != nil {
			return ClaimResult{}, err
		}
	}
	if list {
		if err := s.changed(b, true); err != nil {
			return ClaimResult{}, err
		}
	}
	return ClaimResult{Board: b.ID, Name: b.Name, Pins: len(b.Pins), From: prev}, nil
}

// Transfer hands the board of an agent to another agent (board_transfer)
func (s *Store) Transfer(agent, to string) (string, error) {
	if strings.TrimSpace(to) == "" {
		return "", invalid("agent: required")
	}
	if err := cmp.Or(capText("agent", to, AgentMax), oneLine("agent", to)); err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := s.agentBoard(agent)
	if err != nil {
		return "", err
	}
	if _, err := s.setOwnerLocked(b, to); err != nil {
		return "", err
	}
	return b.ID, nil
}

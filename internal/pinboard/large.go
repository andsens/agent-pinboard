package pinboard

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// LargeAnswer is the size in characters of text, output and value (compact JSON) together above which an answer is
// large (contracts section 4): a flush or board_take saves it to a file, and the answers message names it in one line.
const LargeAnswer = 2000

// HeadLines is how many lines of the file of a large answer board_take hands over in head
const HeadLines = 8

// headMax caps head in characters
const headMax = 600

func compactValue(v json.RawMessage) string {
	if v == nil {
		return ""
	}
	var c bytes.Buffer
	if json.Compact(&c, v) != nil {
		return string(v)
	}
	return c.String()
}

// answerChars counts the characters of text, output and value (compact JSON) of an answer
func answerChars(a AnswerOut) int {
	return utf8.RuneCountInString(a.Text) + utf8.RuneCountInString(a.Output) + utf8.RuneCountInString(compactValue(a.Value))
}

// Large tells whether an answer is over the LargeAnswer threshold
func Large(a AnswerOut) bool { return answerChars(a) > LargeAnswer }

// answerFile is the plain text board_take saves for a large answer: a labelled section for each of text, output and
// value (indented JSON), so grep finds what it needs
func answerFile(a AnswerOut) string {
	var b strings.Builder
	section := func(label, body string) {
		if body == "" {
			return
		}
		if b.Len() > 0 {
			b.WriteString("\n")
		}
		b.WriteString(label + ":\n" + strings.TrimRight(body, "\n") + "\n")
	}
	section("Text", a.Text)
	section("Output", a.Output)
	if a.Value != nil {
		var v bytes.Buffer
		if json.Indent(&v, a.Value, "", "  ") != nil {
			v.Reset()
			v.Write(a.Value)
		}
		section("Value", v.String())
	}
	return b.String()
}

// head is the first HeadLines lines of a file, at most headMax characters
func head(text string) string {
	lines := strings.SplitN(text, "\n", HeadLines+1)
	if len(lines) > HeadLines {
		lines = lines[:HeadLines]
	}
	h := strings.Join(lines, "\n")
	if utf8.RuneCountInString(h) > headMax {
		h = string([]rune(h)[:headMax]) + "…"
	}
	return h
}

// answerPath is the file of the answer of a pin at a revision
func (s *Store) answerPath(board, pin string, revision int) string {
	return filepath.Join(s.answers, board, fmt.Sprintf("%s-r%d.txt", pin, revision))
}

// saveAnswer writes a large answer to <state>/answers/<board>/<pin>-r<revision>.txt and puts the path, the size and
// the first lines in place of text, output and value. When the write fails the answer keeps its fields, so nothing
// is lost.
func (s *Store) saveAnswer(board string, a *AnswerOut) {
	content := answerFile(*a)
	path := s.answerPath(board, a.Pin, a.Revision)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		log.Printf("agent-pinboard: saving the answer of %s: %v", a.Pin, err)
		return
	}
	if err := writeAtomic(path, []byte(content)); err != nil {
		log.Printf("agent-pinboard: saving the answer of %s: %v", a.Pin, err)
		return
	}
	a.File, a.Size, a.Head, a.holds = path, len(content), head(content), holds(*a)
	a.Text, a.Output, a.Value = "", "", nil
}

// dropAnswerFile deletes the file a flush saved for an answer it gave out, after a failed send put the answer back
func (s *Store) dropAnswerFile(board string, a AnswerOut) {
	if a.File == "" || a.File != s.answerPath(board, a.Pin, a.Revision) {
		return
	}
	if err := os.Remove(a.File); err != nil && !os.IsNotExist(err) {
		log.Printf("agent-pinboard: deleting the answer file of %s: %v", a.Pin, err)
	}
}

// holds names the fields an answer has: "text", "output and value"
func holds(a AnswerOut) string {
	var fields []string
	if a.Text != "" {
		fields = append(fields, "text")
	}
	if a.Output != "" {
		fields = append(fields, "output")
	}
	if a.Value != nil {
		fields = append(fields, "value")
	}
	what := strings.Join(fields, ", ")
	if i := strings.LastIndex(what, ", "); i >= 0 {
		what = what[:i] + " and " + what[i+2:]
	}
	return what
}

// sizeText gives a size in bytes as "640 B" or "12.4 kB"
func sizeText(n int) string {
	if n < 1000 {
		return fmt.Sprintf("%d B", n)
	}
	return fmt.Sprintf("%.1f kB", float64(n)/1000)
}

// AnswerFile is a file of a large answer, as board_read lists it
type AnswerFile struct {
	Pin      string `json:"pin"`
	Revision int    `json:"revision"`
	Path     string `json:"path"`
	Size     int64  `json:"size"`
}

// answerFiles lists the answer files of a board still on disk, by pin and revision; the agent may delete them
func (s *Store) answerFiles(board string) []AnswerFile {
	entries, err := os.ReadDir(filepath.Join(s.answers, board))
	if err != nil {
		return nil
	}
	var out []AnswerFile
	for _, e := range entries {
		name, ok := strings.CutSuffix(e.Name(), ".txt")
		i := strings.LastIndex(name, "-r")
		if !ok || i < 0 || !e.Type().IsRegular() {
			continue
		}
		rev, err := strconv.Atoi(name[i+2:])
		info, ierr := e.Info()
		if err != nil || ierr != nil {
			continue
		}
		out = append(out, AnswerFile{Pin: name[:i], Revision: rev, Path: filepath.Join(s.answers, board, e.Name()), Size: info.Size()})
	}
	sort.Slice(out, func(i, j int) bool {
		if a, b := pinNumber(out[i].Pin), pinNumber(out[j].Pin); a != b {
			return a < b
		}
		return out[i].Revision < out[j].Revision
	})
	return out
}

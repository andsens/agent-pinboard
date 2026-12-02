// Package pinboard holds the boards: the pin model of docs/contracts.md (sections 2 to 4), the rules for answers,
// the queue, flush, rephrase, claim and transfer, and the store that keeps every board in a file of its own.
package pinboard

import (
	"encoding/json"
	"time"
)

// Pin kinds (contracts section 2)
const (
	KindDecision = "decision"
	KindCritical = "critical"
	KindStatus   = "status"
	KindApproval = "approval"
	KindTask     = "task"
	KindQuestion = "question"
	KindHTML     = "html"
)

// KindLeakOld is the name the critical kind had before: boards stored with it load as critical
const KindLeakOld = "leak"

// Kinds in the order the tools list them
var Kinds = []string{KindDecision, KindCritical, KindStatus, KindApproval, KindTask, KindQuestion, KindHTML}

// Caps (contracts section 2). Text caps count characters (runes); HTML, values and images count bytes.
const (
	SummaryMax           = 160
	DetailMax            = 4000
	LinksMax             = 10
	LinkLabelMax         = 80
	LinkTargetMax        = 500
	NameMax              = 60
	AgentMax             = 200
	OptionsMax           = 6
	OptionIDMax          = 20
	OptionLabelMax       = 60
	OptionDescriptionMax = 160
	AttachmentsMax       = 5
	AttachmentNameMax    = 80
	AttachmentContentMax = 32000
	ImageBytesMax        = 5 << 20
	CommandMax           = 2000
	WarningMax           = 160
	HTMLBytesMax         = 64 << 10
	AnswerTextMax        = 4000
	OutputMax            = 16000
	ValueBytesMax        = 16 << 10
	ReasonMax            = 160
	BoardNameMax         = 60
	// DismissedMax is how many status pins the user dismissed a board keeps for pin_update (Board.Dismissed)
	DismissedMax = 20
)

// Link kinds (contracts section 2)
var LinkKinds = []string{"issue", "commit", "file", "message", "transcript", "url"}

// Actions the user can take on a pin of each kind
var Actions = map[string][]string{
	KindDecision: {"answer", "rephrase", "dismiss"},
	KindCritical: {"acknowledge"},
	KindStatus:   {"dismiss"},
	KindApproval: {"approve", "reject", "answer", "rephrase"},
	KindTask:     {"done", "answer", "rephrase", "dismiss"},
	KindQuestion: {"answer", "rephrase", "dismiss"},
	KindHTML:     {"answer", "rephrase", "dismiss"},
}

// KindFields are the content fields each kind takes beside summary, detail and links
var KindFields = map[string][]string{
	KindDecision: {"options", "multiple", "maxChoices", "badge"},
	KindCritical: {},
	KindStatus:   {},
	KindApproval: {"attachments"},
	KindTask:     {"command", "paste", "warning"},
	KindQuestion: {"options", "multiple", "maxChoices", "badge", "source"},
	KindHTML:     {"html"},
}

// Badges an agent may set on a decision or a question (contracts section 2): blocker (work waits on it), default
// (the agent goes on with a stated default unless the user answers) and later (needed before a point named in the pin)
var Badges = []string{"blocker", "default", "later"}

type Link struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
	Label  string `json:"label,omitempty"`
}

type Option struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// Attachment of an approval. An image comes in with Path; the store reads the file, keeps it beside the board and
// sets Size in place of Path.
type Attachment struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Content string `json:"content,omitempty"`
	Path    string `json:"path,omitempty"`
	Size    int64  `json:"size,omitempty"`
}

type Source struct {
	Agent      string `json:"agent"`
	Name       string `json:"name,omitempty"`
	Transcript string `json:"transcript,omitempty"`
}

type From struct {
	Agent string `json:"agent"`
	Name  string `json:"name,omitempty"`
}

// Content is what the agent writes and pin_update replaces: summary, detail, links and the kind fields
type Content struct {
	Summary     string       `json:"summary"`
	Detail      string       `json:"detail,omitempty"`
	Links       []Link       `json:"links,omitempty"`
	Options     []Option     `json:"options,omitempty"`
	Multiple    bool         `json:"multiple,omitempty"`
	MaxChoices  int          `json:"maxChoices,omitempty"`
	Badge       string       `json:"badge,omitempty"`
	Attachments []Attachment `json:"attachments,omitempty"`
	Command     string       `json:"command,omitempty"`
	Paste       bool         `json:"paste,omitempty"`
	Warning     string       `json:"warning,omitempty"`
	Source      *Source      `json:"source,omitempty"`
	HTML        string       `json:"html,omitempty"`
}

// Previous is the content of a pin before its latest update
type Previous struct {
	Revision int `json:"revision"`
	Content
}

// Reply is a draft or an answer (contracts section 4). A draft has no Action and no At.
type Reply struct {
	Revision int             `json:"revision"`
	Action   string          `json:"action,omitempty"`
	Choice   string          `json:"choice,omitempty"`
	Choices  []string        `json:"choices,omitempty"`
	Text     string          `json:"text,omitempty"`
	Output   string          `json:"output,omitempty"`
	Value    json.RawMessage `json:"value,omitempty"`
	At       *time.Time      `json:"at,omitempty"`
}

type Rephrase struct {
	Note string    `json:"note"`
	At   time.Time `json:"at"`
}

type Pin struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
	Content
	From      From      `json:"from"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	Revision  int       `json:"revision"`
	Previous  *Previous `json:"previous,omitempty"`
	Changed   bool      `json:"changed,omitempty"`
	// Unseen marks a new pin the view hasn't reported seen yet (never a status pin)
	Unseen   bool      `json:"unseen,omitempty"`
	Draft    *Reply    `json:"draft,omitempty"`
	Answer   *Reply    `json:"answer,omitempty"`
	Rephrase *Rephrase `json:"rephrase,omitempty"`
}

// Board JSON (contracts section 3). LastPin counts pin IDs so none is reused; FlushedAt is the time of the latest
// flush. Dismissed holds the latest status pins the user dismissed, oldest first, so that pin_update can pin one
// again.
type Board struct {
	ID        string     `json:"id"`
	Owner     string     `json:"owner,omitempty"`
	Name      string     `json:"name,omitempty"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
	FlushedAt *time.Time `json:"flushedAt,omitempty"`
	LastPin   int        `json:"lastPin"`
	Pins      []*Pin     `json:"pins"`
	Dismissed []*Pin     `json:"dismissed,omitempty"`
}

// Summary is one board in GET /api/boards
type Summary struct {
	ID     string `json:"id"`
	Owner  string `json:"owner,omitempty"`
	Name   string `json:"name,omitempty"`
	Pins   int    `json:"pins"`
	Queued int    `json:"queued"`
	// Unseen counts the pins without a queued answer that are new or changed and not yet seen
	Unseen    int       `json:"unseen"`
	UpdatedAt time.Time `json:"updatedAt"`
	// AnsweredAt is the time of the newest queued answer; left out while nothing is queued
	AnsweredAt *time.Time `json:"answeredAt,omitempty"`
}

// AnswerOut is one answer of the queue as board_read and the flush hand it out
type AnswerOut struct {
	Pin         string          `json:"pin"`
	Kind        string          `json:"kind"`
	Summary     string          `json:"summary"`
	Action      string          `json:"action"`
	Revision    int             `json:"revision"`
	PinRevision int             `json:"pinRevision"`
	Choice      string          `json:"choice,omitempty"`
	Label       string          `json:"label,omitempty"`
	Choices     []string        `json:"choices,omitempty"`
	Labels      []string        `json:"labels,omitempty"`
	Text        string          `json:"text,omitempty"`
	Output      string          `json:"output,omitempty"`
	Value       json.RawMessage `json:"value,omitempty"`
	Source      *Source         `json:"source,omitempty"`
	// File, Size and Head stand in for text, output and value when a flush or board_take saved a large answer to a
	// file: its path, its size in bytes and its first lines
	File string `json:"file,omitempty"`
	Size int    `json:"size,omitempty"`
	Head string `json:"head,omitempty"`
	// holds names the fields a saved answer had ("text and output"), for the line of the flush text
	holds string
}

// PinBrief is one pin in the answer of board_read
type PinBrief struct {
	ID       string    `json:"id"`
	Kind     string    `json:"kind"`
	Summary  string    `json:"summary"`
	Revision int       `json:"revision"`
	Badge    string    `json:"badge,omitempty"`
	Queued   bool      `json:"queued,omitempty"`
	Draft    bool      `json:"draft,omitempty"`
	Rephrase *Rephrase `json:"rephrase,omitempty"`
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

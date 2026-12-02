package pinboard

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf8"
)

// Error is a refusal: a mistake of the caller that changes nothing. Status is the HTTP status the API answers with;
// MCP answers every Error as a tool error.
type Error struct {
	Status int
	Msg    string
}

func (e *Error) Error() string { return e.Msg }

func invalid(format string, a ...any) error  { return &Error{400, fmt.Sprintf(format, a...)} }
func notFound(format string, a ...any) error { return &Error{404, fmt.Sprintf(format, a...)} }
func conflict(format string, a ...any) error { return &Error{409, fmt.Sprintf(format, a...)} }

func capText(field, s string, max int) error {
	if n := utf8.RuneCountInString(s); n > max {
		return invalid("%s: at most %d characters (got %d)", field, max, n)
	}
	return nil
}

// oneLine refuses line breaks in a name, label or ID: the flush text and the log write each on a line of its own
func oneLine(field, s string) error {
	if strings.ContainsAny(s, "\r\n") {
		return invalid("%s: one line, no line breaks", field)
	}
	return nil
}

func required(field, s string) error {
	if strings.TrimSpace(s) == "" {
		return invalid("%s: required", field)
	}
	return nil
}

// ContentFields lists the fields of Content a kind takes: summary, detail, links and the kind fields
func ContentFields(kind string) []string {
	return append([]string{"summary", "detail", "links"}, KindFields[kind]...)
}

// ParseContent decodes the content fields of a kind from raw JSON fields, refusing fields the kind doesn't take.
// Over the content of a pin (an update), maxChoices: null takes the limit off, and so does turning multiple off.
func ParseContent(kind string, fields map[string]json.RawMessage, into *Content) error {
	allowed := ContentFields(kind)
	for k := range fields {
		if !contains(allowed, k) {
			return invalid("%s: a %s pin doesn't take this field", k, kind)
		}
	}
	for k, raw := range fields {
		var err error
		switch k {
		case "summary":
			err = json.Unmarshal(raw, &into.Summary)
		case "detail":
			err = json.Unmarshal(raw, &into.Detail)
		case "links":
			into.Links = nil
			err = strictUnmarshal(raw, &into.Links)
		case "options":
			into.Options = nil
			err = strictUnmarshal(raw, &into.Options)
		case "attachments":
			into.Attachments = nil
			if err = strictUnmarshal(raw, &into.Attachments); err == nil {
				for i, a := range into.Attachments {
					if a.Size != 0 {
						return invalid("attachments[%d].size: set by the core; give path", i)
					}
				}
			}
		case "multiple":
			err = json.Unmarshal(raw, &into.Multiple)
		case "maxChoices":
			into.MaxChoices = 0 // json.Unmarshal leaves the old limit under a null
			if err = json.Unmarshal(raw, &into.MaxChoices); err == nil && into.MaxChoices == 0 && string(raw) != "null" {
				return invalid("maxChoices: from 2 to the number of options; leave it out (null in an update) for no limit")
			}
		case "badge":
			err = json.Unmarshal(raw, &into.Badge)
		case "command":
			err = json.Unmarshal(raw, &into.Command)
		case "paste":
			err = json.Unmarshal(raw, &into.Paste)
		case "warning":
			err = json.Unmarshal(raw, &into.Warning)
		case "source":
			into.Source = nil
			err = strictUnmarshal(raw, &into.Source)
		}
		if err != nil {
			return invalid("%s: %v", k, err)
		}
	}
	if _, limit := fields["maxChoices"]; !limit && !into.Multiple {
		into.MaxChoices = 0
	}
	return nil
}

func strictUnmarshal(raw json.RawMessage, v any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return d.Decode(v)
}

// ValidateContent checks a content against the caps and the rules of its kind. Image attachments may carry Path
// (fresh from an agent) or Size (already stored).
func ValidateContent(kind string, c *Content) error {
	if _, ok := Actions[kind]; !ok {
		return invalid("kind: unknown kind %q", kind)
	}
	if err := required("summary", c.Summary); err != nil {
		return err
	}
	if err := oneLine("summary", c.Summary); err != nil {
		return err
	}
	if err := capText("summary", c.Summary, SummaryMax); err != nil {
		return err
	}
	if err := capText("detail", c.Detail, DetailMax); err != nil {
		return err
	}
	if len(c.Links) > LinksMax {
		return invalid("links: at most %d (got %d)", LinksMax, len(c.Links))
	}
	for i, l := range c.Links {
		f := fmt.Sprintf("links[%d]", i)
		if !contains(LinkKinds, l.Kind) {
			return invalid("%s.kind: one of %s", f, strings.Join(LinkKinds, ", "))
		}
		if err := required(f+".target", l.Target); err != nil {
			return err
		}
		if err := capText(f+".target", l.Target, LinkTargetMax); err != nil {
			return err
		}
		if err := capText(f+".label", l.Label, LinkLabelMax); err != nil {
			return err
		}
		if err := cmp.Or(oneLine(f+".target", l.Target), oneLine(f+".label", l.Label)); err != nil {
			return err
		}
		if l.Kind == "url" {
			u, err := url.Parse(l.Target)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				return invalid("%s.target: an http or https URL", f)
			}
		}
	}
	has := map[string]bool{
		"options":     len(c.Options) > 0,
		"multiple":    c.Multiple,
		"maxChoices":  c.MaxChoices != 0,
		"badge":       c.Badge != "",
		"attachments": len(c.Attachments) > 0,
		"command":     c.Command != "",
		"paste":       c.Paste,
		"warning":     c.Warning != "",
		"source":      c.Source != nil,
	}
	for f, set := range has {
		if set && !contains(KindFields[kind], f) {
			return invalid("%s: a %s pin doesn't take this field", f, kind)
		}
	}
	if len(c.Options) > OptionsMax {
		return invalid("options: at most %d (got %d)", OptionsMax, len(c.Options))
	}
	seen := map[string]bool{}
	for i, o := range c.Options {
		f := fmt.Sprintf("options[%d]", i)
		if err := required(f+".id", o.ID); err != nil {
			return err
		}
		if seen[o.ID] {
			return invalid("%s.id: %q appears twice", f, o.ID)
		}
		seen[o.ID] = true
		for _, e := range []error{
			capText(f+".id", o.ID, OptionIDMax),
			oneLine(f+".id", o.ID),
			required(f+".label", o.Label),
			capText(f+".label", o.Label, OptionLabelMax),
			oneLine(f+".label", o.Label),
			capText(f+".description", o.Description, OptionDescriptionMax),
		} {
			if e != nil {
				return e
			}
		}
	}
	if c.Multiple && len(c.Options) < 2 {
		return invalid("multiple: needs at least 2 options")
	}
	if c.MaxChoices != 0 {
		if !c.Multiple {
			return invalid("maxChoices: only with multiple")
		}
		if c.MaxChoices < 2 || c.MaxChoices > len(c.Options) {
			return invalid("maxChoices: from 2 to the number of options (%d), got %d; an update that leaves fewer options gives a lower maxChoices too, or null for no limit", len(c.Options), c.MaxChoices)
		}
	}
	if c.Badge != "" && !contains(Badges, c.Badge) {
		return invalid("badge: one of %s, or empty for none", strings.Join(Badges, ", "))
	}
	if len(c.Attachments) > AttachmentsMax {
		return invalid("attachments: at most %d (got %d)", AttachmentsMax, len(c.Attachments))
	}
	for i, a := range c.Attachments {
		f := fmt.Sprintf("attachments[%d]", i)
		if err := required(f+".name", a.Name); err != nil {
			return err
		}
		if err := cmp.Or(capText(f+".name", a.Name, AttachmentNameMax), oneLine(f+".name", a.Name)); err != nil {
			return err
		}
		switch a.Type {
		case "diff", "text":
			if a.Path != "" || a.Size != 0 {
				return invalid("%s: a %s attachment carries content, no path", f, a.Type)
			}
			if err := required(f+".content", a.Content); err != nil {
				return err
			}
			if err := capText(f+".content", a.Content, AttachmentContentMax); err != nil {
				return err
			}
		case "image":
			if a.Content != "" {
				return invalid("%s: an image attachment carries path, no content", f)
			}
			if a.Path == "" && a.Size == 0 {
				return invalid("%s.path: required for an image", f)
			}
		default:
			return invalid("%s.type: one of diff, text, image", f)
		}
	}
	if err := capText("command", c.Command, CommandMax); err != nil {
		return err
	}
	if err := capText("warning", c.Warning, WarningMax); err != nil {
		return err
	}
	if kind == KindQuestion {
		if c.Source == nil {
			return invalid("source: required for a question")
		}
		for _, e := range []error{
			required("source.agent", c.Source.Agent),
			capText("source.agent", c.Source.Agent, AgentMax),
			oneLine("source.agent", c.Source.Agent),
			capText("source.name", c.Source.Name, NameMax),
			oneLine("source.name", c.Source.Name),
			capText("source.transcript", c.Source.Transcript, LinkTargetMax),
			oneLine("source.transcript", c.Source.Transcript),
		} {
			if e != nil {
				return e
			}
		}
	}
	return nil
}

// validateReply checks a draft (answer false) or an answer against the pin it is for
func validateReply(p *Pin, r *Reply, answer bool) error {
	if answer {
		if !contains(Actions[p.Kind], r.Action) {
			return invalid("action: a %s pin takes %s", p.Kind, strings.Join(Actions[p.Kind], ", "))
		}
	} else if r.Action != "" {
		return invalid("action: a draft has none")
	}
	if r.Choice != "" {
		if p.Kind != KindDecision && p.Kind != KindQuestion {
			return invalid("choice: a %s pin has no options", p.Kind)
		}
		if option(p, r.Choice) == nil {
			return invalid("choice: %q isn't an option of %s", r.Choice, p.ID)
		}
	}
	if len(r.Choices) > 0 {
		if !p.Multiple {
			return invalid("choices: %s takes one option, as choice", p.ID)
		}
		seen := map[string]bool{}
		for _, id := range r.Choices {
			if option(p, id) == nil {
				return invalid("choices: %q isn't an option of %s", id, p.ID)
			}
			if seen[id] {
				return invalid("choices: %q appears twice", id)
			}
			seen[id] = true
		}
		if p.MaxChoices > 0 && len(r.Choices) > p.MaxChoices {
			return invalid("choices: at most %d (got %d)", p.MaxChoices, len(r.Choices))
		}
	}
	if r.Choice != "" && p.Multiple {
		return invalid("choice: %s takes several options, as choices", p.ID)
	}
	if err := capText("text", r.Text, AnswerTextMax); err != nil {
		return err
	}
	if r.Output != "" && p.Kind != KindTask {
		return invalid("output: only a task takes pasted output")
	}
	if err := capText("output", r.Output, OutputMax); err != nil {
		return err
	}
	if !answer {
		return nil
	}
	if r.Action != "answer" && (r.Choice != "" || len(r.Choices) > 0) {
		return invalid("choice: only with the action answer")
	}
	if r.Action != "done" && r.Output != "" {
		return invalid("output: only with the action done")
	}
	if r.Action == "answer" {
		switch p.Kind {
		case KindDecision, KindQuestion:
			if r.Choice == "" && len(r.Choices) == 0 && strings.TrimSpace(r.Text) == "" {
				return invalid("an answer takes an option, text or both")
			}
		case KindTask, KindApproval:
			if strings.TrimSpace(r.Text) == "" {
				return invalid("text: required for an answer to a %s", p.Kind)
			}
		}
	}
	return nil
}

func option(p *Pin, id string) *Option {
	for i := range p.Options {
		if p.Options[i].ID == id {
			return &p.Options[i]
		}
	}
	return nil
}

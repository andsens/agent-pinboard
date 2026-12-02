package pinboard

import (
	"fmt"
	"strings"
)

// FlushText is the message the bridge sends the agent with the queued answers (contracts section 4): each answer in
// full, or for a large answer saved to a file one line with its path and size
func FlushText(board string, answers []AnswerOut) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Pinboard answers (%d), board %s:\n", len(answers), board)
	for _, a := range answers {
		b.WriteString("\n")
		lead(&b, a)
		if a.File != "" {
			fmt.Fprintf(&b, ": %s, %s of %s in %s\n", a.Action, sizeText(a.Size), a.holds, a.File)
			continue
		}
		fmt.Fprintf(&b, ": %s\n", a.Action)
		if a.Choice != "" {
			label := a.Label
			if label == "" {
				label = a.Choice
			}
			fmt.Fprintf(&b, "Option: %s\n", label)
		}
		for i, id := range a.Choices {
			label := id
			if i < len(a.Labels) && a.Labels[i] != "" {
				label = a.Labels[i]
			}
			fmt.Fprintf(&b, "Option: %s\n", label)
		}
		quote(&b, a.Text)
		if a.Output != "" {
			b.WriteString("Output:\n")
			quote(&b, a.Output)
		}
		if a.Value != nil {
			b.WriteString("Value:\n")
			quote(&b, compactValue(a.Value))
		}
		if a.Revision < a.PinRevision {
			fmt.Fprintf(&b, "(answered against revision %d, now %d)\n", a.Revision, a.PinRevision)
		}
	}
	return b.String()
}

// lead writes the start of the block of an answer: pin, kind, summary and where a relayed question came from
func lead(b *strings.Builder, a AnswerOut) {
	fmt.Fprintf(b, "%s %s %q", a.Pin, a.Kind, a.Summary)
	if a.Source != nil {
		fmt.Fprintf(b, " (relayed from %s", a.Source.Agent)
		if a.Source.Name != "" {
			fmt.Fprintf(b, ", %s", a.Source.Name)
		}
		b.WriteString(")")
	}
}

func quote(b *strings.Builder, text string) {
	if text == "" {
		return
	}
	for _, line := range strings.Split(strings.TrimRight(text, "\n"), "\n") {
		b.WriteString("> " + line + "\n")
	}
}

package pinboard

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// FlushText is the message the agent gets on Go (contracts section 4)
func FlushText(board string, answers []AnswerOut) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Pinboard answers (%d), board %s:\n", len(answers), board)
	for _, a := range answers {
		b.WriteString("\n")
		fmt.Fprintf(&b, "%s %s %q", a.Pin, a.Kind, a.Summary)
		if a.Source != nil {
			fmt.Fprintf(&b, " (relayed from %s", a.Source.Agent)
			if a.Source.Name != "" {
				fmt.Fprintf(&b, ", %s", a.Source.Name)
			}
			b.WriteString(")")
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
			var c bytes.Buffer
			if json.Compact(&c, a.Value) != nil {
				c.Reset()
				c.Write(a.Value)
			}
			b.WriteString("Value:\n")
			quote(&b, c.String())
		}
		if a.Revision < a.PinRevision {
			fmt.Fprintf(&b, "(answered against revision %d, now %d)\n", a.Revision, a.PinRevision)
		}
	}
	b.WriteString("\nThe rest of the board: board_read.\n")
	return b.String()
}

func quote(b *strings.Builder, text string) {
	if text == "" {
		return
	}
	for _, line := range strings.Split(strings.TrimRight(text, "\n"), "\n") {
		b.WriteString("> " + line + "\n")
	}
}

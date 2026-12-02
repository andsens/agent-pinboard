package server

import "strings"

// Claude Code cuts server instructions and tool descriptions at 4,096 characters; a test keeps these under
// InstructionsMax and DescriptionMax.
const (
	InstructionsMax = 3072
	DescriptionMax  = 3840
)

const instructions = `Every ask of the user goes on this pinboard, never only in chat: decisions, approvals, offers to do more ("shall I…", "say if…"), tasks only they can do, questions relayed from workers, critical incidents. Whoever enabled this server wants it that way. The board stays in view while chat scrolls past, and they answer each pin there, in any order. A command for the user to run is a pin_task with the command in its command field, never a code block in chat. This holds over any older note or memory that puts asks or commands in chat.

In chat, at most one line that points at the pin; don't repeat the question or its options. A turn that would end on questions ends with pins instead. Long work gets a status pin. Chat keeps explanations and results. After any answer, on the board or in chat, the next ask goes on the board too.

One board per session. Your first pin creates the board of your session. A session that takes over from another session claims the board of that session first, with board_claim and the board ID, so the open pins and queued answers come along. board_transfer hands your board to another agent.

Keep the board clean:
- Remove with pin_remove what went stale or got answered some other way, including asks that later answers made moot.
- Overwrite a status pin with pin_update instead of adding a new one on the same subject. Finished status pins may stay; older ones scroll out of view.
- Never leave an ask that no longer needs the user.
- Only the user removes a critical pin, by acknowledging it.

Answers are queued. Once you are idle, the host sends you what is queued as one message; while you work, answers wait and the user can take them back. Meanwhile board_read shows the board and which pins have a queued answer without taking anything, and board_take takes the answers you pick: each answer you take is handed over once and the pin leaves the board, so act on it. When the user types "go pinboard" in the chat, call board_take for every queued answer. Read the board before asking again. An unanswered pin means the user hasn't got to it yet: don't read silence as a refusal.

An answer over 2,000 characters is saved to a file: the answers message gives it as one line with the path and size, and board_take hands over the path and the first lines. Grep the file instead of reading it all. Delete those files with rm whenever you no longer need them; board_read lists the ones left.

A rephrase answer asks for clearer wording, with an optional note: call pin_update on the same pin with the new wording. The pin stays in place and the view highlights the change; whatever the user half typed is kept.

Be short. The caps in the tool schemas are hard: the summary is one line that fits on a card, context goes in detail (markdown, shown folded), references in links.

Each pin_* tool says when to use it, with an example; pin_html holds the callback API for free-form HTML pins.`

// Instructions are the server instructions, with a link to the board at public, the URL of the core for the user,
// or with public empty at the address the agent reached the core on
func Instructions(host, public string) string {
	base := "http://<host:port of this server>"
	if public != "" {
		base = public
	} else if loopback(host, "") {
		base = "http://" + host
	}
	return instructions + "\n\nTo point the user at your board in chat, link to " + base +
		"/?board=<board>, with the board ID from any pin_* or board_* answer."
}

var descriptions = map[string]string{
	"pin_decision": `Pin a question the user has to decide, with an answer box right on the board. Use it for any choice that blocks or steers your work: which approach to take, whether to go ahead, whether to do more you would offer in chat, what a thing should be called.

Phrase the summary as the question itself. Options are shortcuts (at most 6): the user may pick one, type an answer, or both, so a typed answer must be able to settle the question too. Set multiple when several options can hold at once (which checks to run, which platforms to cover): the user then ticks any number of them, at most maxChoices when you give it. Without multiple one click is the whole answer. Put the tradeoffs in detail, a short paragraph per option, and what you'd pick and why.

badge marks the pin without moving it: blocker when your work waits on the answer, default when you go on with a default you state in detail unless the user overrides it, later when you need it before a point you name (in summary or detail).

The answer reaches you in the answers message or with board_take, as the option ID with the option label and any text; with multiple, as choices with their labels. Don't ask the same thing in chat as well.

Example:
{"summary": "Store boards as one JSON file each, or in one SQLite database?", "options": [{"id": "files", "label": "One file per board", "description": "Atomic writes, readable by hand"}, {"id": "sqlite", "label": "SQLite"}], "detail": "One file per board matches beads-graph. SQLite gives transactions across boards, which nothing needs yet.", "links": [{"kind": "issue", "target": "bd-12"}]}`,

	"pin_critical": `Report something you did that can't be quietly fixed and that the user must know about now. Pin it as soon as you notice, before you go on. Examples:
- a secret or private detail let out: a token in a log or a URL, a private detail in a commit, a post or an issue
- data lost beyond repair: an rm, a force push, a dropped table, a file overwritten without a copy
- an outward action taken by mistake: a post, a mail, a push to the wrong place

Say what happened and where in the summary; in detail, what is exposed or lost, who can see it, and what you did about it already. Never repeat a secret: name it (GH_TOKEN, the home address) and show at most a prefix.

The pin stays until the user acknowledges it. pin_remove and pin_update refuse critical pins; pin a new one to add what you found out later.

Example:
{"summary": "Force-pushed a stale branch over main of agent-pinboard, 3 commits gone from the remote.", "detail": "I pushed with --force from an old worktree. The lost commits are still in the reflog of the main checkout; I pushed nothing since.", "links": [{"kind": "commit", "target": "9928733", "label": "Last lost commit"}]}`,

	"pin_status": `Pin a status the user should see at a glance: a test run, the state of workers, a long job. Keep one status pin per subject and overwrite it in place with pin_update as things move; an update of a status pin isn't highlighted, overwriting is what it is for. A finished status may stay on the board: the view shows status pins in a section of their own, newest update first, and older ones scroll out of view. Remove one that turned out wrong. The user may dismiss it: that takes it off the board and sends you nothing, and your next pin_update of it pins it again as a fresh status.

A status pin asks nothing. When you need something from the user, use another kind.

Example:
{"summary": "Workers: core 3/5 tests green, view building, bridge waiting on both.", "name": "Orchestrator"}`,

	"pin_approval": `Pin an exact change that waits on a go from the user, with what it changes attached: a config change, a bind, a push, a deletion. The user approves or rejects it, each with optional text, sends a comment alone, or asks for a rephrase. A comment alone is neither approve nor reject: work out from it what the user wants.

Attachments (at most 5): diff or text with content (at most 32,000 characters each), or image with the absolute path of a PNG, JPEG, WebP or GIF of at most 5 MB, which the core reads when you pin and keeps with the board. Attach the diff itself.

One pin per topical change: unrelated changes get a pin each, so the user can approve one and reject another. One change stays in one pin however many hunks or files it spans.

Do the change only after an approve arrives (in the answers message or with board_take).

Example, one change over two files:
{"summary": "Bind ~/.local/state/agent-pinboard into the sandbox so boards survive restarts.", "attachments": [{"name": "sandbox.nix", "type": "diff", "content": "--- a/sandbox.nix\n+++ b/sandbox.nix\n@@ -41,6 +41,7 @@\n   binds = [\n+    \"~/.local/state/agent-pinboard\"\n   ];\n"}, {"name": "pinboard.nix", "type": "diff", "content": "--- a/pinboard.nix\n+++ b/pinboard.nix\n@@ -8,1 +8,1 @@\n-  stateDir = \"/tmp/agent-pinboard\";\n+  stateDir = \"~/.local/state/agent-pinboard\";\n"}]}`,

	"pin_task": `Pin something only the user can do: rebuild or switch the host, relaunch an app, push from the host, run a command outside your sandbox. Put the command in command (shown with a copy button). Set paste to true when you need the output back, and warning to say what to check before pasting (for example private paths).

The user answers done, with the pasted output and text, or answers with text when they can't or did something else.

Example:
{"summary": "Rebuild and switch the host so the new Paseo plugin loads.", "command": "sudo nixos-rebuild switch --flake ~/Workspace/nixos#$(hostname)", "paste": true, "warning": "Check the output for private paths before pasting."}`,

	"pin_question": `Relay a question a worker sent you onto your own board, as an orchestrator. source names the worker: agent ID, name and transcript. Phrase it as for pin_decision, with options (and multiple, maxChoices, badge) where they help, and add in detail what the worker needs and what you'd answer.

The answer comes to you, the board owner, like any other; route it back to the worker yourself.

Example:
{"summary": "Should the view show answered pins until the flush, or hide them at once?", "options": [{"id": "keep", "label": "Keep them, marked as queued"}, {"id": "hide", "label": "Hide them at once"}], "source": {"agent": "a90f12c4-77de-4b3a-9e05-31c8d6f0b2e9", "name": "Board view worker", "transcript": "a90f12c4-77de-4b3a-9e05-31c8d6f0b2e9"}}`,

	"pin_html": `Pin your own HTML for an ask the other kinds fit badly: picking a subset of a list, walking findings one by one, naming rounds, comparing images side by side, comments on lines of a draft.

html is one document of at most 64 kB. The view renders it in a sandboxed iframe with scripts only, under the CSP default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'. So: inline every script and style, images only as data: URLs, no eval, no network, no forms, popups, alerts or links that go anywhere (the frame can't navigate). A base style comes first: the board font, a 4 px margin, Canvas and CanvasText, so plain HTML looks native; your CSS overrides it. Use system colors (Canvas, CanvasText, ButtonFace) and the frame follows light and dark by itself. The frame grows to the height of its content (up to 1,200 px).

The view defines window.pinboard before your HTML:
- pinboard.draft, pinboard.answer: the saved draft and the queued answer value, or null
- pinboard.revision: the revision of the pin
- pinboard.theme: "light" or "dark"; pinboard.on("theme", fn) calls fn(mode) when it changes
- pinboard.save(value): stores a JSON value of at most 16 kB as the draft; call it as the user works, so a reload keeps it
- pinboard.submit(value): queues the value as the answer. It counts only from a click or key press of the user in the frame: call it in the handler, never from a timer or on load
- pinboard.resize(height): asks for that height in CSS pixels, 40 to 1,200, until the content changes size; rarely needed

Restore the controls from pinboard.answer or pinboard.draft on load. Rephrase and Dismiss sit outside the frame.

The answer reaches you in board_take as value, the JSON you submitted, and in the answers message as a line "Value:" with that JSON compact on the next line, quoted with "> ". board_read only shows queued: true.

Example html:
<!doctype html><style>label{display:block}</style><label><input type=checkbox value=core> core</label><label><input type=checkbox value=view> view</label><button id=s>Send</button><script>const bs=[...document.querySelectorAll('input')];const v=()=>bs.filter(b=>b.checked).map(b=>b.value);for(const b of bs){b.checked=(pinboard.answer||pinboard.draft||[]).includes(b.value);b.onchange=()=>pinboard.save(v());}s.onclick=()=>pinboard.submit(v());</script>

The user answers ["view"]; board_take gives "value": ["view"].`,

	"pin_update": `Change a pin of your board in place: give pin and the fields to change. Each given field replaces the old one whole (links, options and attachments too); fields you leave out stay. The fields are those of the kind of the pin.

The pin keeps the same ID and place, the revision goes up, and the wording before is kept for the user to compare. Every update of a pin other than a status is highlighted until the user has seen it. Use it to answer a rephrase request with clearer wording, to correct a pin, and to overwrite a status. A status the user dismissed comes back on the board, and the answer says so in repinned.

stale: true in the answer means the user had typed or queued an answer against the earlier wording; it is kept and marked, and the answer will say which revision it was written against.

Critical pins can't be updated.`,

	"pin_remove": `Retract pins from your board: those that went stale, got answered some other way, or that other answers made moot. Give their IDs in pins and optionally a reason (kept for the log of the core, shown to nobody).

A pin with a queued answer can be removed too: the answer comes back in answers, so nothing the user wrote is lost; act on it. Drafts on a removed pin are dropped. IDs not on the board come back in missing.

Critical pins can't be removed: a critical pin among the pins refuses the whole call. Only the user removes a critical pin, by acknowledging it.`,

	"board_read": `Read your board without changing anything: board, name, every pin (id, kind, summary, revision, and queued, draft or rephrase where they apply) and queued, the number of answers waiting. files lists the files of large answers that are still on disk (pin, revision, path, size); delete them whenever you like. The user may answer pins at any time; queued: true shows which ones have an answer. Take the answers with board_take.

Call it before asking the user again about anything on the board, and when you resume work. Without a board, board is null.`,

	"board_take": `Take queued answers off your board. Without arguments it takes every answer; pins takes those of the listed pins, count at most that many, in board order (both together: at most count of the listed pins). Each answer comes once, in answers: pin, kind, summary, action, revision (of the answer), pinRevision, and choice with the option label (choices with labels for a pin with multiple), text, output, value and source where they apply. left counts the answers still queued; missing lists given pins without a queued answer.

A large answer (text, output and value over 2,000 characters together) comes as file, size and head in place of text, output and value: the path of a plain text file on the host of the core, with sections "Text:", "Output:" and "Value:" (indented JSON), its size in bytes, and its first lines. Read or grep the file as you need it. With inline: true large answers come in full, for an agent that can't read files of that host. The answers message saves large answers to files the same way and gives each as one line with its path and size. You may delete answer files with rm whenever you no longer need them.

What you take is gone from the queue for good: act on each answer. Pins answered with answer, approve, reject, done, acknowledge or dismiss leave the board. A rephrase stays, with rephrase set, until you update the pin with pin_update. revision below pinRevision means the user answered an earlier wording.

When the user types "go pinboard" in the chat, call it without arguments.`,

	"board_claim": `Take over a board. With board (an ID): the board of another session moves to you whole, with every pin, draft and queued answer; use it first when your session takes over from another one. The previous owner comes back in from. You can't claim a board while yours still has pins; an empty board of yours is deleted.

Without board: creates your board. The host names a board after the session that owns it.`,

	"board_transfer": `Hand your board to another agent, given the agent ID: every pin, draft and queued answer goes along, and you own no board afterwards (your next pin starts a new one). The receiving agent must not own a board with pins; an empty board it owns is deleted.`,
}

// Description of a tool, for tests
func Description(name string) string { return strings.TrimSpace(descriptions[name]) }

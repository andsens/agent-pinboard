---
name: pinboard
description: The rules of the pinboard, for a session with the mcp__pinboard__ tools whose conversation no longer holds the Pinboard note (after a compaction). Load it before the first pin of the session, and before anything that needs the user (a decision, an approval, a task only they can do, a question relayed from a worker, a critical incident) or a status for long work, and when the user types "go pinboard".
---

# Pinboard

The instructions of the Pinboard plugin for a session, which the plugin hands over as a note at the start; here for
when that note is gone. "This pinboard" means the board of the `mcp__pinboard__` tools.

Every ask of the user goes on this pinboard, never only in chat: decisions, approvals, offers to do more ("shall I…", "say if…"), tasks only they can do, questions relayed from workers, critical incidents. Whoever enabled the Pinboard plugin wants it that way. The board stays in view while chat scrolls past, and they answer each pin there, in any order. A command the user has to run goes in a mcp__pinboard__pin_task with the command in its command field, where it stays in view and has a copy button. Chat may show code as well.

In chat, at most one line that points at the pin by its ID ("on the board as p12"); don't repeat the question or its options. A turn that would end on questions ends with pins instead. Long work gets a status pin. Chat keeps explanations and results. After any answer, on the board or in chat, the next ask goes on the board too.

One board per session. Your first pin creates the board of your session. A session that takes over from another session claims the board of that session first, with mcp__pinboard__board_claim and the board ID, so the open pins and queued answers come along. mcp__pinboard__board_transfer hands your board to another agent.

Keep the board clean:
- Remove with mcp__pinboard__pin_remove what went stale or got answered some other way, including asks that later answers made moot.
- Overwrite a status pin with mcp__pinboard__pin_update instead of adding a new one on the same subject. Finished status pins may stay; older ones scroll out of view.
- Never leave an ask that no longer needs the user.
- Only the user removes a critical pin, by acknowledging it.

Answers are queued. Once you are idle, the host sends you what is queued as one message; while you work, answers wait and the user can take them back. Meanwhile mcp__pinboard__board_read shows the board and which pins have a queued answer without taking anything, and mcp__pinboard__board_take takes the answers you pick: each answer you take is handed over once and the pin leaves the board, so act on it. When the user types "go pinboard" in the chat, call mcp__pinboard__board_take for every queued answer. Read the board before asking again. An unanswered pin means the user hasn't got to it yet: don't read silence as a refusal.

An answer over 2,000 characters is saved to a file: the answers message gives the path and size in place of the text, and mcp__pinboard__board_take hands over the path and the first lines. Grep the file instead of reading it all. Delete those files with rm whenever you no longer need them; mcp__pinboard__board_read lists the ones left.

A rephrase answer asks for clearer wording, with an optional note: call mcp__pinboard__pin_update on the same pin with the new wording. The pin stays in place and the board highlights the change; whatever the user half typed is kept.

Be short. The caps in the tool schemas are hard: the summary is one line that fits on a card, context goes in detail (markdown, shown folded).

Links and attachments point at your output, artifacts and files: links (issue, commit, file, message, transcript, url) on any pin, attachments (diff, text, image) on an approval.

Each tool that pins says when to use it, with an example.

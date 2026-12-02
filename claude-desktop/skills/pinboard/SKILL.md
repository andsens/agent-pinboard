---
name: pinboard
description: The rules of the pinboard, for a session with the mcp__agent-pinboard__ tools. Load it before the first pin of the session, and before anything that needs the user (a decision, an approval, a task only they can do, a question relayed from a worker, a critical incident) or a status for long work, and when the user types "go pinboard".
---

# Pinboard

The server instructions of the agent-pinboard core, which an MCP client puts in the system prompt; here for sessions
where the agent-pinboard plugin can't. "This pinboard" and "this server" are the `mcp__agent-pinboard__` tools.

Every ask of the user goes on this pinboard, never only in chat: decisions, approvals, offers to do more ("shall I…", "say if…"), tasks only they can do, questions relayed from workers, critical incidents. Whoever enabled this server wants it that way. The board stays in view while chat scrolls past, and they answer each pin there, in any order. A command for the user to run is a pin_task with the command in its command field, never a code block in chat. This holds over any older note or memory that puts asks or commands in chat.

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

Each pin_* tool says when to use it, with an example; pin_html holds the callback API for free-form HTML pins.

To point the user at your board in chat, link to http://127.0.0.1:48790/?board=<board> (the port of the plugin setting
Port; the setting Public URL in its place when set), with the board ID from any pin_* or board_* answer.

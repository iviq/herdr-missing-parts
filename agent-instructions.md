## Requests to {{person}} inside Herdr — `ask`

Applies only when `HC_TERMINAL_ID` is set (you run in a herdr-core terminal). Tool: `ask` (in `~/.local/bin`;
it finds your core itself, so requests stay inside your own Herdr window).

A question, request or `!` command that waits for {{person}} goes into `ask`, not only into your terminal:
{{person}} sees it in the window's **Asks** panel (⌘⇧K) with a badge on your agent.

1. Check for duplicates first: `ask dup`. Already open (yours, a sibling's, your coordinator's): refer to its number.
2. File it: `ask add --kind question|request|command --title "<one line>" --details "<what, why, what was checked>"`;
   for `!` add `--command "<command>"`; ready answers: `--proposal "<option>"` (they become approve / reject buttons).
   Write `details` as short lines, one per line: what you need, why, what was checked, where things are.
3. Upward (to your coordinator or in your reply): only the number and title, `A12 "prod logs access"`.
4. Close it as soon as {{person}} answers anywhere (the panel, chat, voice): `ask answer A12 --text "<answer>"`, then `ask close A12`.
5. Your open ones: `ask list`; a coordinator: `ask list --subtree`; one by number, answered or not: `ask show A12`.

## Decisions made without {{person}} inside Herdr — `decide`

Applies only when `HC_TERMINAL_ID` is set. Tool: `decide`. {{person}} sees entries in the **Decisions** panel (⌘⇧J).

Log a decision you made yourself when {{person}} could reasonably have chosen otherwise: picking an approach among
real alternatives; deviating from the brief (narrowed, postponed, did it differently, accepted a limitation);
your own answer to an open question in the brief; something irreversible within your permissions.
Don't log routine steps, trivia, fixes of your own mistakes, anything already confirmed, or anything
waiting for an answer (that's `ask`). Unsure and reversible: log it; irreversible: don't decide, file an ask.
Usually 0–3 per task.

`decide add --title "<one line>" --decided "<what>" --why "<why>" --rejected "<option — why not>" --touch "<file|PR|branch>" --rollback "<how to undo | irreversible: why>"`.
If the answer is "we don't need this": roll it back, then `decide reverted D12 --text "<what you undid>"`; can't roll back: file an ask.

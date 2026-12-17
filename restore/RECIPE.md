# Restore

Your agents come back after a reboot. Terminals live in herdr-core and survive a closed window, not a
restart of the Mac. This block saves the window's agents every 5 minutes and, when the core comes back
empty, offers to bring every agent back: in its own space and tab, in its own folder (the worktree it moved
into, not the repository root), with its own Claude session and permission mode.

![Restore](preview.png)

## Adding it (for the app's agent)

Copy `mods/restore` and put a block `{ "mod": "restore", "props": { "bar": true } }` (250px) at the right end
of the person's status row. It needs `python3` and `hc` on the PATH. Tell the person: snapshots go to
`~/.local/state/herdr-missing-parts/<core>/`, with `latest.md` holding the `cd` and `claude --resume` commands
to run by hand if Herdr itself will not start.

## What you see

- Normally: right-aligned 11.8px text in `muted`, a 6px green dot (`ansi2`, else `done`), "snapshot 3m ago · 4 agents".
  Tooltip: when it last saved and last checked.
- After a reboot (the core has no agents, the snapshot has some; not in the window's first 30 s, when a
  launcher may be restoring already): an `accent` button "↻ restore 4 agents"
  and "saved 2h ago", plus a toast "Restore 4 agents?" that restores when clicked.
- While restoring: "restoring 4 agents…"; then a toast "Restored 4 agents", or what failed and why.
- When saving fails or stops: the dot and text turn `blocked`, "snapshot 25m ago · failing", the error in
  the tooltip.
- `props.bar`: draws the stock bar's chrome fill and top border, so it sits in `workspace-status`'s row.

## How it behaves

- 5 s after the window starts, then every 5 minutes: `restore.py snapshot` lists the core's Claude and Codex
  terminals (`hc ls`, `hc get`) with space, tab, folder, branch, Claude session UUID and the flags they ran with.
- The session UUID comes from Claude's own `~/.claude/sessions/<pid>.json`; after `/clear` that file keeps the
  old id, so it takes the newest transcript with the same session name in that project when no live process
  holds it. Then a `claude_session` label, then `--resume` / `--session-id` in the argv.
- An empty core never overwrites the snapshot: right after a reboot is exactly when it is needed. The last
  96 snapshots are kept in `history/`.
- Restore (button, toast or the palette's "Restore agents from the last snapshot") runs `restore.py apply`:
  one space per saved space, in saved order, a lead (`root_session`, `lead_prefix` in the config) first; each
  tab gets `--folder` = the agent's working folder and runs `claude <its flags> --resume <uuid>`. Kept flags:
  `--permission-mode`, `--model`, `--effort`, `--agent`, `--add-dir`, `--dangerously-skip-permissions`.
  Codex agents start fresh in their folder (no session to resume).
- With agents already running it restores nothing and says so; `restore.py apply --force` adds the missing
  ones next to them.
- A tab the core itself brought back as a bare shell is reused, not doubled. Sessions already running are
  skipped; a missing folder is reported, not guessed.
- With bin/ask installed and a hierarchy configured, it rebuilds the `parent` labels the Asks tree needs.
- Commands: `restore.restore`, `restore.snapshot` (palette and keys.json).

## Built from

`mods/restore/main.js`, `product.js`, `restore.py` (`snapshot` / `plan` / `apply`); herdr `exec`, `agents`,
`notify`, `nextCommand`, `appHome`, `theme`, `props`, `checking`. Window commands `space.new`, `tab.new`
through `herdr-app do` with the window's `HERDR_APP_HOME`.

## Done when

- The bar reads "snapshot 0m ago · N agents" a few seconds after the window starts.
- `python3 mods/restore/restore.py plan --core <core>` lists every agent with its folder and `--resume`.
- Close every agent tab: within 5 minutes (or after "Save a snapshot of the agents now") the button appears;
  clicking it brings each agent back in its folder, with its conversation.

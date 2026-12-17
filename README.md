# herdr-missing-parts

What a fleet of coding agents in the [Herdr](https://herdr.dev) desktop app was missing for me: a place
where agents ask you things and log what they decided alone, a way to review an agent's reply like a pull
request, an agents sidebar that keeps its order, and a way to get every agent back after a reboot.

| Folder | Gallery type | What it adds |
|---|---|---|
| [`fleet/`](fleet/) | layout | Herdr's `main` with agents grouped by feature in a fixed order, Asks / Decisions / Annotate buttons, Restore in the bottom bar |
| [`asks/`](asks/) | mod | **Asks** panel (agents' questions to you, with answers ready, ⌘⇧K) and **Decisions** panel (choices made without you, ⌘⇧J) |
| [`annotate/`](annotate/) | mod | **Annotate** panel: comment on an agent's reply or a document it wrote, send it back (⌘⇧O, ⌘⌃O) |
| [`restore/`](restore/) | mod | Saves your agents every 5 minutes; after a reboot, one click brings each back in its folder and conversation |

Each folder is laid out like `~/.config/herdr-app` with a `README.md` (what it is), a `RECIPE.md` (how an
agent adds it) and a `preview.png`, as herdr.dev's gallery expects.

![Fleet](fleet/preview.png)

## What it looks like

**Fleet sidebar**: one space per feature you work on, not per repo or per agent status. A feature's lead
sits on top, its workers under it, even when they work in different repos. Colors and marks say who works,
who needs you, who is done; with Asks & Decisions installed, every agent shows its open asks and decisions.

<img src="docs/fleet-sidebar.png" width="268" alt="Sidebar: spaces named after features, agents grouped under them with states and badges">

**Asks**: what agents need from you. The agent proposes the answers itself, so most asks take one click, and
the click types the answer into that agent's terminal. Here a feature lead sees its whole feature.

<img src="docs/asks-panel.png" width="408" alt="Asks panel with two open asks and their proposed answers">

**Decisions**: the calls agents made without asking you, each with why, what they rejected and how to undo it.
You keep your hand on the pulse without reading every terminal, and undo what you would have decided otherwise.

With Fleet, the counts sit on every agent, and your main agent (the `root_session` in the config) sees every
ask and decision in the window, a feature lead sees its feature.

<img src="docs/decisions-panel.png" width="408" alt="Decisions panel with two decisions">

**Annotate**: review an agent's replies and the documents it writes, like a pull request. Select a passage,
comment on it, mark it "looks good" or ask to delete it; every comment goes to the agent as one message, each
with its quote and line. No more copying text into the agent's prompt.

<img src="docs/annotate-document.png" width="408" alt="Annotate panel: a plan the agent wrote, with highlighted passages, an open comment form and three saved comments">

Pick what to review: the agent's last reply (⌘⇧O), an earlier one, or any file in its folder (⌘⌃O).

<img src="docs/annotate-files.png" width="408" alt="Annotate file picker: replies, files with annotations and the agent's folder tree">

**Restore**: terminals live in herdr-core and survive a closed window, not a reboot. The bottom bar saves
your agents every 5 minutes; when the core comes back empty it offers to restore them, each in its own space
and tab, in its own folder (the worktree, not the repository root), with `claude --resume` and the permission
mode it ran with. Nothing to schedule: the window does it.

<img src="docs/restore-prompt.png" width="341" alt="Toast: Restore 5 agents? Saved 2h ago, not running now"><br>
<img src="docs/restore-button.png" width="408" alt="Bottom bar: restore 5 agents, saved 2h ago"><br>
<img src="docs/restore-fresh.png" width="408" alt="Bottom bar: snapshot 0m ago · 1 agent">

## Install

Tell your agent in Herdr:

```
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/iviq/herdr-missing-parts/tree/main/fleet
```

Or run it yourself:

```sh
git clone https://github.com/iviq/herdr-missing-parts
sh herdr-missing-parts/install.sh --dry-run      # what would change
sh herdr-missing-parts/install.sh --activate     # install into ~/.config/herdr-app, switch to layout fleet
```

`install.sh`:

1. Copies the repo to `~/.local/share/herdr-missing-parts` and links `ask` and `decide` into `~/.local/bin`.
2. Writes `~/.config/herdr-missing-parts/config.json`: `person` (the name on your answers; default: your first
   name) and, optionally, `root_session` and `lead_prefix` (see Hierarchy).
3. Per window: copies the four mods, writes `herdr-missing-parts.json`, builds layout `fleet` from your
   Herdr's shipped `main`, binds ⌘⇧K ⌘⇧J ⌘⇧O ⌘⌃O (never over a key you use), runs `herdr-app check`.
   Every overwritten file is kept in `<window>/.product-backups/<time>/`. A second run changes nothing.

Options: `CORE…` or `--home DIR` pick windows (`default` is `~/.config/herdr-app`, `X` is
`~/.config/herdr-app-X`); `--wire <layout>` adds the panels and the restore block to a layout of yours instead of
using `fleet`; `--person`, `--root-session`, `--lead-prefix` set the config; `--uninstall` removes the copy and
the links (your records stay).

## Teach your agents

Agents learn about `ask` and `decide` from [`agent-instructions.md`](agent-instructions.md). Add it to the
instructions your agents read:

```sh
sh herdr-missing-parts/install.sh --instructions ~/.claude/CLAUDE.md   # or your AGENTS.md
```

It goes between `<!-- herdr-missing-parts:begin -->` and `:end -->` markers; a second run replaces the block,
`--uninstall --instructions FILE` removes it, and the file's previous copy is kept next to it.

## Hierarchy (optional)

If you run coordinators that start their own worker agents, label each agent's terminal with its session name
and its parent (`hc label <terminal> session="<name>" parent="<coordinator>"`) and set in `config.json`:

```json
{ "person": "Ana", "root_session": "manager", "lead_prefix": "pm " }
```

The root session's panel then shows every ask in the core, a coordinator (`pm …`) sees its subtree, and
`ask dup` finds duplicates across the feature. Without it every agent sees only its own records.

## Where things live

- Asks and decisions: `~/.local/share/herdr-asks/<core>/`, one JSON file each, separate for every Herdr core.
- The CLI: `~/.local/share/herdr-missing-parts/bin` (`ask`, `decide`, `herdr_records.py`, `agent-input`).
- Settings: `~/.config/herdr-missing-parts/config.json` (machine) and `herdr-missing-parts.json` (window).
- Snapshots: `~/.local/state/herdr-missing-parts/<core>/` (`latest.json`, `latest.md` with the commands to
  resume by hand, `history/`).

## Needs

- Herdr desktop app 0.1.21 or newer (herdr-app with herdr-core), macOS or Linux.
- Python 3.9+ (stdlib only). Agents: Claude Code (Annotate reads its session logs; Asks works with any agent
  that can run a command).
- Restore needs `hc` (herdr-core's CLI) and `herdr-app` on the PATH; it resumes Claude Code sessions, Codex
  agents come back as a fresh `codex` in their folder.

## Tests

`python3 bin/test_ask.py && python3 bin/test_decide.py`

## License

[MIT](LICENSE)

# Fleet

A window for running many coding agents at once, grouped by the feature they work on rather than by repo
or by status. Each feature gets a space; its lead sits on top and its workers under it, even when they work
in different repos. It is Herdr's own `main` layout with three things changed: the Agents sidebar keeps every
agent in a fixed place (grouped by space, leads first, sub-agents under their parent) with richer states; the
tab bar gets **Asks**, **Decisions** and **Annotate** buttons next to Files and Changes; and the bottom bar
saves your agents and brings them back after a reboot (`restore/`).

It works with Asks & Decisions (`asks/`): every agent row shows its open asks and decisions, and your main
agent or a feature lead sees the asks and decisions of everyone under it.

![Fleet](preview.png)

## Adding it (for the app's agent)

Don't copy the folders: `layouts/fleet.json` here is one build against Herdr 0.1.21's `main`, and the Asks and
Annotate panels need the repo's CLIs. Run the installer; it rebuilds the layout from the person's own shipped
`main`, so it fits their Herdr version:

```sh
git clone https://github.com/iviq/herdr-missing-parts && sh herdr-missing-parts/install.sh --activate
```

Tell the person first what it does (details in `asks/RECIPE.md`): copies the repo to
`~/.local/share/herdr-missing-parts`, links `ask` and `decide` into `~/.local/bin`, adds four mods and layout
`fleet`, switches to it (`ctrl-shift-l` switches back), binds ⌘⇧K ⌘⇧J ⌘⇧O ⌘⌃O where free, keeps backups.
The mods run programs (`hc`, `ps`, `python3`, the CLIs) and read agents' Claude session logs.
To keep the person's own layout and only add the panels: `install.sh --wire <their layout>`.

## What you see

- **Sidebar** (shipped `main` geometry): Spaces on top, then **Agents** from the `fleet` mod. A header with
  a sort switch: **Grouped by space** (default) or **Priority** (sections Needs you, Working, Done, Idle).
  Rows: program icon, session name, badges for the agent's open asks (accent) and decisions (muted), time since
  its last turn, a state mark. Sub-agents hang under their parent with tree lines.
- **States** (ported from herdr-radar): working, blocked (held until the agent works again), done
  (green, held until you focus its pane: `ansi2`, since stock themes make `done` blue), idle fresh / warm (amber after 50 min) / stale (the row fades after 60 min);
  a finished turn with a background shell job still counts as working. Vendor hues per program.
- **Tab bar**: the shipped tab strip, then Files, Changes, **Asks**, **Decisions**, **Annotate**; each opens
  its panel in the right-hand `panel` stack.
- **Bottom bar**: shipped `workspace-status` on the left, `restore` (250px) on the right.

## How it behaves

- **Fixed order**: the space holding the front tab first, then `order.json`'s `spaces`, then Herdr's order;
  inside a space, tabs named in `leads` first, then tab position, then terminal number. Nothing reorders by
  time or status, so an agent stays where it appeared. `mods/fleet/order.json`:
  `{ "spaces": ["checkout-redesign"], "leads": ["manager", "pm "], "front": "manager" }` (a trailing space
  makes a prefix; `front` defaults to the first exact name in `leads`). Seeded empty, never overwritten.
- A click on a row focuses that agent; a click on its asks or decisions badge also opens that panel.
- `identity.json` in the window folder (`{ "badge": "W", "title": "Work" }`) sets the Dock badge and
  window title, to tell several Herdr windows apart.
- Codex panes join the list with a state read off their title (Codex reports none to Herdr).

## Built from

- `layouts/fleet.json`: shipped `main` with node `agents` → `{ mod: "fleet" }`; node `tabs` → a row of
  `tab-strip` (the shipped content, `window_drag`) and blocks `asks-button`, `decisions-button`,
  `annotate-button`; blocks `asks`, `decisions`, `annotate` added to the `panel-body` stack; `work-bottom` →
  row `status` of `workspace-status` and `restore` (`props.bar`). `cloned_from: main`.
- Mods: `fleet` (sidebar), `asks`, `annotate`, `restore` (see their recipes).
- `fleet` uses herdr `agents`, `terminals`, `panes`, `spaces`, `setAgentOrder`, `setBadge`, `setWindowTitle`,
  `shared` (`fleet.sort`, `asks.counts`, `asks.order`), `exec` (`ps` for background jobs), `hc` (pins).

## Watch out

- `layouts/main` changes between Herdr versions: rebuild with the installer after an update, don't edit the copy.
- Sub-agents and session names come from terminal labels (`session`, `parent`, `claude_session`): label agents
  when you start them, or rows fall back to tab names.

## Done when

- `herdr-app status` shows layout `fleet` with no errors, and every mod passes `herdr-app check`.
- Two agents in two spaces keep their rows when their states change.
- An `ask add` from an agent puts a badge on its row and on the Asks button.

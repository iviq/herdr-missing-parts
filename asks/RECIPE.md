# Asks & Decisions

Two panels for the person running a fleet of Claude Code agents. **Asks** holds what agents need from you
(questions, requests, `!` commands to run); the agent proposes the answers itself, so most asks take one
click, and the answer is typed into that agent's terminal. **Decisions** holds the calls agents made without
asking you, each with why, what they rejected and how to undo it: you keep your hand on the pulse without
reading every terminal. Agents file both with two small CLIs, `ask` and `decide`. Badges on the tab-bar
buttons count what is open.

With Fleet (`fleet/`), every agent row shows its open asks and decisions, and your main agent (the
`root_session` in the config) sees all of them in one place, a feature lead sees its feature.

![Asks & Decisions](preview.png)

## Adding it (for the app's agent)

Copying `mods/asks` is not enough: agents need the `ask` and `decide` commands, and the panels need
`agent-input`. Run the repo's installer instead (it also adds this mod, its buttons and keys):

```sh
git clone https://github.com/iviq/herdr-missing-parts && sh herdr-missing-parts/install.sh --activate
```

Tell the person first what it does:

- copies the repo to `~/.local/share/herdr-missing-parts` and links `ask` and `decide` into `~/.local/bin`;
- writes `~/.config/herdr-missing-parts/config.json` (`person`: the name agents see on your answers);
- adds the mods and layout `fleet` to the window (`--wire <layout>` adds the panels to the person's own
  layout instead), binds ⌘⇧K and ⌘⇧J where free, keeps every overwritten file in `.product-backups/`;
- the mod runs programs: `ask`, `decide`, `hc` (to type answers into agent terminals), `agent-input`;
- with `--instructions ~/.claude/CLAUDE.md`, adds `agent-instructions.md` (how agents use `ask` and
  `decide`) to that file between markers. Ask the person before passing it.

Needs Python 3.9+. Records stay on this machine, one folder per Herdr core: `~/.local/share/herdr-asks/<core>/`.

## What you see

- **Buttons** in the tab bar, next to Files and Changes: "Asks" (100px) and "Decisions" (128px), the same
  height, radius and type as the shipped buttons (props `{ button: true, style: "sheet" }`). A count pill
  (accent for asks, muted for decisions) shows open records for the whole core. Tooltip: what it is and its key.
- **Panel** (the shared `panel` stack, beside Files and Changes): header "Asks" / "Decisions", the agent it
  is scoped to in `dim`, then **view all** and **show closed**. Rows: id in `dim` (A12, D7), one-line title,
  age. A row opens to its details, proposals as buttons, and actions.
- Empty states say what is missing: no agent in the tab, nothing open, or "ask not found: run install.sh".

## How it behaves

- **Scope follows the focused tab**: the panel shows the asks of the Claude agent in that tab. **view all**
  shows the whole core grouped by space, in the Agents sidebar's order when the `fleet` mod publishes it.
- **Ask actions**: a proposal button ("go with: …"), **explain in chat**, **already done**, **we don't need
  this**. **Decision actions**: **explain in chat**, **reject**. Each one types a message into the agent's
  terminal ("Ana: A12 — go with: …" plus how to look the record up) and records the answer.
- **Before typing**, `agent-input` reads the agent's input box: a draft the person typed blocks sending
  (offered: **send anyway**, **paste without Enter**); Claude's grey suggestion does not count as a draft.
- **Keys**: `asks.toggle` (⌘⇧K) and `asks.toggle-decisions` (⌘⇧J) show or hide the panel; both are in the
  command palette. The panel is remembered per space by `sheet-tabs`.
- **Hierarchy (optional)**: with `root_session` in the config, that session's panel shows the whole core;
  with `lead_prefix` (e.g. `"pm "`), a coordinator sees its subtree, built from each terminal's `parent`
  label. Without them every agent sees only its own records.
- It polls the records folder (watch plus a 20 s fallback) and core labels; nothing moves on its own.

## Built from

- `mods/asks/main.js`: one view, three roles by props: `{ button: true }` (tab-bar button),
  `{ kind: "decisions" }`, default (asks panel). `product.js` reads `herdr-missing-parts.json` (window) and
  `config.json` (machine). `asks.svg`, `decisions.svg`, `send.svg` are its icons.
- herdr functions: `exec`, `hc`, `terminals`, `focused`, `spaces`, `run` (`layout.select`, `layout.show`,
  `layout.hide`), `shared`/`setShared` (`asks.counts`, `decisions.counts`, `asks.order`, `workspace.panels`),
  `watchFolder`, `keys`, `readTextFile`.
- Programs: `ask list|show|answer|close --json`, `decide …`, `agent-input <terminal>`, `hc send`.
- Layout nodes: blocks `asks`, `decisions` inside the `panel-body` stack; `asks-button`, `decisions-button`
  in the tab row.

## Watch out

- A terminal's agent is found by its `session` label, else the tab name; set `--name` and label
  `session=…` when you start agents, or all asks of a tab land on one name.
- After a reboot the core brings old tabs back as shells with their labels: only Claude terminals count.
- Numbers go round 1..999; the record holding the next number goes to the archive.

## Done when

- `ask add --kind question --title test` in an agent terminal shows a row and a "1" badge within seconds.
- A proposal click types the answer into that terminal, and `ask show A<n>` shows it answered.
- With text typed in the agent's input box, the panel refuses to send and offers **paste without Enter**.
- `herdr-app check mods/asks` passes.

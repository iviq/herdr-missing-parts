# Annotate

Review what an agent wrote the way you review a pull request: its replies, and the documents it writes
(plans, specs, READMEs). The Annotate panel shows the agent's last reply (or any earlier one, or a file from
its folder); select text, comment on it, mark it "looks good" or ask to delete it, collect several, and
**Send** them to the agent as one message, each quote with its line. No more copying text into the agent's
prompt to answer it.

![Annotate](preview.png)

## Adding it (for the app's agent)

The mod's own folder holds everything except `agent-input` (checks the agent's input box before typing).
Easiest: run the repo's installer (`sh herdr-missing-parts/install.sh --activate`, see the Asks recipe for what
it does). By hand: copy `mods/annotate`, merge `keys.json`, add the blocks below to the person's layout, and
put `agent-input` from the repo's `bin/` in `~/.local/share/herdr-missing-parts/bin/`.

Tell the person first: it runs programs (`hc get`, `python3 replies.py` to read the agent's Claude session
log under `~/.claude/projects`, `agent-input`, `hc send`) and reads files in the agent's folder.

## What you see

- **Button** "Annotate" (110px) in the tab bar, styled like Files and Changes.
- **Panel** in the shared `panel` stack: header "Annotate", then `<agent> · last reply · <date>` with a menu
  chevron, and **reload**. The body is the reply rendered as markdown (a file as code with line numbers).
- Selecting text opens a composer under it ("Comment on the selection (⌘↩ saves)"); saved comments show as
  highlights and a list with a trash icon each. A "General comment (optional)" box and **Send** sit at the bottom.
- **Menu** with two tabs: **Replies** (the agent's last 30 replies, newest first) and **Files** (a path field,
  **open**, **browse…**, and the agent's folder as a tree).

## How it behaves

- **⌘⇧O** (`annotate.toggle`, also the button): opens the panel on the agent's newest reply; pressed again,
  closes it. A comment in progress keeps its reply on screen.
- **⌘⌃O** (`annotate.files`): opens the panel on the Files tab; pressed again, closes it.
  `annotate.menu` opens the Replies tab; `annotate.open-clipboard` opens the path on the clipboard.
- The panel follows the focused tab's agent and polls its replies every few seconds; a newer reply shows a
  dot unless a draft or a pinned reply holds the view. Drafts are kept per agent until sent.
- **Send** types one message into the agent's terminal: every quote with its `file:line` or reply line, your
  comment under it, then the general comment. If the agent's input box holds a draft, it offers **send anyway**
  or **paste without Enter** instead.

## Built from

- `mods/annotate/main.js` (button and panel by props `{ button: true }`), `replies.py` (reads the newest
  replies of the agent's Claude session, by the agent's pid), `product.js` (finds `agent-input`), icons
  `annotate.svg`, `comment.svg`, `check.svg`, `trash.svg`.
- herdr functions: `exec`, `hc`, `focused`, `terminals`, `run` (`layout.select/show/hide`), `shared`
  (`annotate.pending`, `workspace.panels`), `pickFiles`, `readTextFile`, `keys`; gpui-base `TextView`,
  `Textarea`, `Input`, virtual list for code.
- Layout nodes: block `annotate` inside `panel-body`; `annotate-button` in the tab row.

## Watch out

- A hidden block gets no commands: the button passes the command through shared `annotate.pending`, and the
  panel picks it up when it shows (within 5 s).
- Claude Code only: replies come from its session log.

## Done when

- ⌘⇧O with an agent tab focused shows that agent's last reply; ⌘⇧O again closes the panel.
- ⌘⌃O shows the Files tab even if Replies was open last.
- Selecting text, commenting and **Send** puts one message with the quote into the agent's input.

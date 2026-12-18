# Annotate

Review an agent's replies and the documents it writes, like a pull request.

![Annotate](preview.png)

Open the agent's last reply, an earlier one, or any file in its folder. Select text, comment on it, mark it
"looks good" or ask to delete it, collect several, and **Send** them to the agent as one message, each quote
with its line. No more copying text into the agent's prompt to answer it.

![Annotate demo: select passages of an agent's reply, comment or mark them looks good, and send them as one message](../docs/annotate.gif)

- ⌘⇧O: the agent's last reply; ⌘⌃O: pick a reply or a file
- Comment, looks good or delete on any selection
- All comments go to the agent as one message
- Comments are kept per file until you send them

## Install

Tell your agent in Herdr:

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/iviq/herdr-missing-parts/tree/main/annotate
```

Or run the installer yourself (it adds the whole set: Fleet, Asks & Decisions, Annotate, Restore):

```sh
git clone https://github.com/iviq/herdr-missing-parts
sh herdr-missing-parts/install.sh --activate
```

How it is built and how an agent adds it by hand: [RECIPE.md](RECIPE.md). The whole set, install options and requirements: [herdr-missing-parts](https://github.com/iviq/herdr-missing-parts).

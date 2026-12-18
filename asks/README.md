# Asks & Decisions

Agents ask with the answers ready, and log what they decided without you.

![Asks & Decisions](preview.png)

**Asks** holds what agents need from you: questions, requests, commands to run. The agent proposes the
answers, so most asks take one click, and your answer is typed into its terminal. **Decisions** holds the calls
agents made without asking you, with why, what they rejected and how to undo it: your hand on the pulse
without reading every terminal. Agents file both with two small CLIs, `ask` and `decide`.

![Asks & Decisions demo: one click on a proposed answer reaches the agent, then the Decisions panel](../docs/asks.gif)

- Asks panel (⌘⇧K) with one-click answers the agent proposed
- Decisions panel (⌘⇧J): calls made without you, with rollback
- Badges with open counts on the tab-bar buttons
- With Fleet: counts on every agent, your main agent sees all of them

## Install

Tell your agent in Herdr:

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/iviq/herdr-missing-parts/tree/main/asks
```

Or run the installer yourself (it adds the whole set: Fleet, Asks & Decisions, Annotate, Restore):

```sh
git clone https://github.com/iviq/herdr-missing-parts
sh herdr-missing-parts/install.sh --activate
```

How it is built and how an agent adds it by hand: [RECIPE.md](RECIPE.md). The whole set, install options and requirements: [herdr-missing-parts](https://github.com/iviq/herdr-missing-parts).

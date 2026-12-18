# Fleet

A Herdr layout for running many coding agents at once, grouped by the feature they work on.

![Fleet](preview.png)

Each feature gets a space: its lead on top, its workers under it, even when they work in different repos.
It is Herdr's own `main` layout with three changes: an Agents sidebar that keeps every agent in a fixed place,
**Asks**, **Decisions** and **Annotate** buttons in the tab bar, and a bottom bar that brings your agents back
after a reboot.

![Fleet demo: two feature spaces start, their agents work, ask and decide; the sidebar shows each agent's state and its open asks and decisions](../docs/fleet.gif)

- Agents grouped by feature, not by repo or status, in the order you set
- Working, needs you, done (green until you look), idle, background jobs at a glance
- Open asks and decisions counted on every agent row
- Asks & Decisions, Annotate and Restore panels built in

## Install

Tell your agent in Herdr:

```
Read ~/.config/herdr-app/AGENTS.md, then add this layout: https://github.com/iviq/herdr-missing-parts/tree/main/fleet
```

Or run the installer yourself (it adds the whole set: Fleet, Asks & Decisions, Annotate, Restore):

```sh
git clone https://github.com/iviq/herdr-missing-parts
sh herdr-missing-parts/install.sh --activate
```

How it is built and how an agent adds it by hand: [RECIPE.md](RECIPE.md). The whole set, install options and requirements: [herdr-missing-parts](https://github.com/iviq/herdr-missing-parts).

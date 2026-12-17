# Restore

Your agents come back after a reboot, each in its own folder and conversation.

![Restore](preview.png)

Terminals live in herdr-core and survive a closed window, not a restart of the Mac. This bottom-bar block
saves the window's agents every 5 minutes. When the core comes back empty it offers to restore them: each in
its own space and tab, in its own folder (the worktree, not the repository root), with `claude --resume` and
the permission mode and model it ran with. Nothing to schedule: the window does it.

- "snapshot 3m ago · N agents" in the bottom bar
- After a reboot: a "restore N agents" button and a toast
- Each agent back in its worktree, with its conversation
- `latest.md` with the commands to resume by hand if Herdr will not start

## Install

Tell your agent in Herdr:

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/iviq/herdr-missing-parts/tree/main/restore
```

Or run the installer yourself (it adds the whole set: Fleet, Asks & Decisions, Annotate, Restore):

```sh
git clone https://github.com/iviq/herdr-missing-parts
sh herdr-missing-parts/install.sh --activate
```

How it is built and how an agent adds it by hand: [RECIPE.md](RECIPE.md). The whole set, install options and requirements: [herdr-missing-parts](https://github.com/iviq/herdr-missing-parts).
